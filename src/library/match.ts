import { dirname } from 'node:path';

import { callJellyfin, type Session } from '../jellyfin/client.ts';
import type { Candidate, Decision, TitleMatch } from '../state.ts';
import type { ParsedVideo } from './parse.ts';

const EMPTY_ID = '00000000-0000-0000-0000-000000000000';
const METADATA_PROVIDER = 'TheMovieDb';
const ORIGINAL_LANGUAGE = 'en';
export const MAX_CANDIDATES = 5;
const MIN_SIMILARITY_WITH_YEAR = 0.85;
const MIN_SIMILARITY_WITHOUT_YEAR = 0.95;
const MIN_LEAD = 0.1;
const MIN_TITLE_LENGTH_WITHOUT_YEAR = 4;
const MIN_WORDS = 2;
const QUOTED_TITLE = /[«"“]([^«»"“”]+)[»"”]/;

type SearchResult = {
  Name: string | null;
  ProductionYear?: number | null;
  ProviderIds: Record<string, string> | null;
  ImageUrl?: string | null;
  Overview?: string | null;
  SearchProviderName: string | null;
};

type ScoredCandidate = Candidate & { similarity: number };

export type Unit = {
  key: string;
  kind: 'movie' | 'series';
  title: string;
  year: number | null;
  folderTitle: string | null;
  videos: ParsedVideo[];
};

/** Groups parsed videos into units with one title each: a movie file or a whole series. */
export function groupUnits(videos: ParsedVideo[]): Unit[] {
  const units = new Map<string, Unit>();

  for (const video of videos) {
    const isMovie = video.kind === 'movie';
    const key = isMovie
      ? `movie:${video.file.relativePath}`
      : `series:${dirname(video.file.relativePath)}:${video.title.toLowerCase()}`;
    const unit = units.get(key);

    if (unit) {
      unit.videos.push(video);
    } else {
      units.set(key, {
        key,
        kind: isMovie ? 'movie' : 'series',
        title: video.title,
        year: video.year,
        folderTitle: video.folderTitle,
        videos: [video],
      });
    }
  }

  return [...units.values()];
}

/**
 * Searches TMDb for a unit and decides whether the best result can be accepted without the user.
 * A folder name without a year only suggests candidates: folders are often called "Clips" or "New".
 */
export async function matchUnit(session: Session, unit: Unit, language: string): Promise<Decision> {
  const seen = new Map<string, ScoredCandidate>();
  const quoted = QUOTED_TITLE.exec(unit.title)?.[1]?.trim() ?? null;
  const titles = [unit.title, quoted, unit.folderTitle, toCyrillic(unit.title)].filter(
    (title, index, all): title is string => title !== null && all.indexOf(title) === index,
  );

  for (const title of titles) {
    const candidates = await searchCandidates(session, unit.kind, title, unit.year, language);
    const isReliable = title !== unit.folderTitle || title === unit.title || unit.year !== null;
    const match = isReliable ? pickMatch(candidates, title, unit) : null;
    if (match) {
      return { status: 'matched', match: toTitleMatch(match), isManual: false };
    }

    for (const candidate of candidates) {
      const known = seen.get(candidate.tmdbId);
      if (!known || known.similarity < candidate.similarity) {
        seen.set(candidate.tmdbId, candidate);
      }
    }
  }

  const candidates = [...seen.values()]
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, MAX_CANDIDATES)
    .map(toTitleMatch);

  return { status: 'unmatched', candidates, isManual: false };
}

/** Finds TMDb titles by name in the user's language and in English. */
export async function searchCandidates(
  session: Session,
  kind: Unit['kind'],
  title: string,
  year: number | null,
  language: string,
): Promise<ScoredCandidate[]> {
  const languages = language === ORIGINAL_LANGUAGE ? [language] : [language, ORIGINAL_LANGUAGE];
  const responses = await Promise.all(
    languages.map((metadataLanguage) =>
      callJellyfin<SearchResult[]>(
        session,
        'POST',
        `/Items/RemoteSearch/${kind === 'movie' ? 'Movie' : 'Series'}`,
        {
          SearchInfo: { Name: title, Year: year, MetadataLanguage: metadataLanguage },
          ItemId: EMPTY_ID,
          SearchProviderName: METADATA_PROVIDER,
        },
      ),
    ),
  );

  const candidates = new Map<string, ScoredCandidate>();
  for (const result of responses.flat()) {
    const tmdbId = result.ProviderIds?.Tmdb;
    if (!tmdbId || !result.Name) {
      continue;
    }

    const similarity = getSimilarity(title, result.Name);
    const known = candidates.get(tmdbId);
    if (known) {
      known.similarity = Math.max(known.similarity, similarity);
    } else {
      candidates.set(tmdbId, {
        tmdbId,
        name: result.Name,
        year: result.ProductionYear ?? null,
        imageUrl: result.ImageUrl ?? null,
        overview: result.Overview ?? '',
        similarity,
      });
    }
  }

  return [...candidates.values()].sort((a, b) => b.similarity - a.similarity);
}

/** Lists a title and its shorter forms: the quoted part, then the title without its last words. */
export function getShorterTitles(title: string): string[] {
  const quoted = QUOTED_TITLE.exec(title)?.[1]?.trim();
  const words = title.split(/\s+/).filter(Boolean);
  const minWords = Math.max(MIN_WORDS, Math.ceil(words.length / 2));
  const shorter: string[] = [];

  for (let count = words.length - 1; count >= minWords; count -= 1) {
    shorter.push(words.slice(0, count).join(' '));
  }

  return [...new Set([title.trim(), ...(quoted ? [quoted] : []), ...shorter])];
}

/**
 * Returns the candidate that is safe to accept without the user.
 * Series names rarely carry a year, so among equal names the first one in TMDb's order wins.
 */
function pickMatch(candidates: ScoredCandidate[], title: string, { kind, year }: Unit): ScoredCandidate | null {
  if (year === null) {
    const exact = candidates.filter(
      (candidate) => candidate.year !== null && candidate.similarity >= MIN_SIMILARITY_WITHOUT_YEAR,
    );
    const isLongEnough = normalizeTitle(title).length >= MIN_TITLE_LENGTH_WITHOUT_YEAR;
    const isClear = exact.length === 1 || (exact.length > 1 && kind === 'series');

    return isLongEnough && isClear ? exact[0]! : null;
  }

  const sameYear = candidates.filter((candidate) => candidate.year === year);
  const nearYear = candidates.filter(
    (candidate) => candidate.year !== null && Math.abs(candidate.year - year) <= 1,
  );

  for (const group of [sameYear, nearYear]) {
    const [best, second] = group;
    if (best && best.similarity >= MIN_SIMILARITY_WITH_YEAR && best.similarity - (second?.similarity ?? 0) >= MIN_LEAD) {
      return best;
    }
  }

  return candidates.length === 1 && sameYear.length === 1 ? sameYear[0]! : null;
}

/** Drops the search data that the state does not need. */
export function toTitleMatch({ tmdbId, name, year, imageUrl }: Candidate): TitleMatch {
  return { tmdbId, name, year, imageUrl };
}

function normalizeTitle(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function getSimilarity(left: string, right: string): number {
  const a = normalizeTitle(left);
  const b = normalizeTitle(right);

  return Math.max(compareText(a, b), compareText(toLatin(a), toLatin(b)));
}

function compareText(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);

  return longest === 0 ? 0 : 1 - getEditDistance(a, b) / longest;
}

function toLatin(text: string): string {
  return CYRILLIC_BY_LATIN.reduce((result, [latin, cyrillic]) => result.replaceAll(cyrillic, latin), text);
}

function getEditDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);

  for (let row = 1; row <= a.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= b.length; column += 1) {
      const replacement = previous[column - 1]! + (a[row - 1] === b[column - 1] ? 0 : 1);
      current.push(Math.min(previous[column]! + 1, current[column - 1]! + 1, replacement));
    }
    previous = current;
  }

  return previous[b.length]!;
}

const CYRILLIC_BY_LATIN: [string, string][] = [
  ['shch', 'щ'], ['yo', 'ё'], ['zh', 'ж'], ['ts', 'ц'], ['ch', 'ч'], ['sh', 'ш'],
  ['yu', 'ю'], ['ya', 'я'], ['a', 'а'], ['b', 'б'], ['v', 'в'], ['w', 'в'], ['g', 'г'], ['d', 'д'],
  ['e', 'е'], ['z', 'з'], ['i', 'и'], ['j', 'й'], ['k', 'к'], ['l', 'л'], ['m', 'м'], ['n', 'н'],
  ['o', 'о'], ['p', 'п'], ['r', 'р'], ['s', 'с'], ['t', 'т'], ['u', 'у'], ['f', 'ф'], ['h', 'х'], ['e', 'э'],
  ['c', 'ц'], ['y', 'ы'], ["'", 'ь'],
];

/** Converts a transliterated title to Cyrillic, or returns null when it has other letters. */
function toCyrillic(title: string): string | null {
  if (!/^[a-z\d\s'.,!?-]+$/i.test(title) || !/[a-z]/i.test(title)) {
    return null;
  }

  return CYRILLIC_BY_LATIN.reduce(
    (text, [latin, cyrillic]) => text.replaceAll(latin, cyrillic),
    title.toLowerCase().replaceAll('kh', 'h'),
  );
}
