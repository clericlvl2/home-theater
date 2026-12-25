import { dirname, extname } from 'node:path';

import { hasChoice, hasDifferentChoices, hasUserChoice, type KnownVideos } from './decisions.ts';
import type { VideoFile } from './files.ts';
import { getFilmKey, getSeriesKey } from './keys.ts';

const FIRST_FILM_YEAR = 1900;
const DEFAULT_SEASON = 1;
const MIN_EPISODES_WITHOUT_SEASON = 2;
const NOTHING_KNOWN: KnownVideos = { decisions: {}, edits: {} };

const SITE_PREFIX = /^\s*(?:www\.)?[\w-]+\.(?:org|com|net|ru|to|info|io|me|tv|cc)\s+-+\s+/i;
const LEADING_TAGS = /^\s*(?:\[[^\]]*\]\s*)+/;
const TECH_TAG =
  /(?<![\p{L}\p{N}])(?:2160[pi]?|1080[pi]?|720[pi]?|576[pi]?|480[pi]?|4k|uhd|bd-?rip|br-?rip|blu-?ray|bdremux|remux|web-?dl(?:rip)?|web-?rip|hdtv(?:rip)?|hd-?rip|dvd-?rip|dvd[59]?|dvdscr|sat-?rip|tv-?rip|xvid|divx|[xh] ?26[45]|hevc|avc|av1|hdr(?:10)?|vostfr|open matte)(?![\p{L}\p{N}])/iu;
const WEB_TAG = /(?<![\p{L}\p{N}])WEB(?![\p{L}\p{N}])/u;
const YEAR = /(?<!\d)(?:19|20)\d{2}(?!\d)/g;
const SEASON_EPISODE = [
  /(?<![\p{L}\p{N}])S(\d{1,2}) ?E(\d{1,3})(?!\d)/iu,
  /(?<![\p{L}\p{N}])(\d{1,2})x(\d{2,3})(?![\p{L}\p{N}])/iu,
];
const EPISODE_ONLY = [
  /(?<![\p{L}\p{N}])E(?:p(?:isode)?)? ?(\d{1,3})(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])серия ?(\d{1,3})(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(\d{1,3}) ?серия(?![\p{L}\p{N}])/iu,
];
const SEASON_WITH_EPISODE = [
  /(?<![\p{L}\p{N}])сезон ?(\d{1,2})[ ,\-–—]*серия ?(\d{1,3})(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(\d{1,2})(?:-?й)? ?сезон[ ,\-–—]*(\d{1,3})(?:-?я)? ?серия(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])season ?(\d{1,2})[ ,\-–—]*episode ?(\d{1,3})(?![\p{L}\p{N}])/iu,
];
const SEASON_ONLY = [
  /(?<![\p{L}\p{N}])(?:season|сезон) ?(\d{1,2})(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(\d{1,2})(?:-?й)? ?сезон(?![\p{L}\p{N}])/iu,
];
const SEASON_FOLDER = [/^(?:season|сезон) ?(\d{1,2})$/iu, /^(\d{1,2})(?:-?й)? ?сезон$/iu, /^s(\d{1,2})$/iu];
const LEADING_NUMBER = [/^(\d{1,3})(?![\p{L}\p{N}])/u];
const NUMBER_AFTER_DASH = [/(?<=[\p{L}\p{N})!?]) [-–—] (\d{1,3})(?:v\d)?(?![\p{L}\p{N}])/iu];
/** Leaves out DVD5 and DVD9, because they are disc sizes. */
const DISC_NUMBER = /(?<![\p{L}\p{N}])(?:cd|disc|disk|dvd(?! ?[59](?!\d))) ?(\d{1,2})(?![\p{L}\p{N}])/iu;
const PART_NUMBER = /(?<![\p{L}\p{N}])(?:part|pt) ?(\d{1,2})(?![\p{L}\p{N}])/giu;
const MIN_PARTS = 2;
const GENERIC_NAME = /^(?:video|movie|film|\d+)$/i;

type EpisodeMark = { index: number; season: number | null; episode: number };
type ParsedName = { title: string; year: number | null };
type Episode = ParsedName & { season: number; episode: number; needsSiblings: boolean };
type Part = { title: string; year: number | null; number: number };

export type ParsedVideo = {
  file: VideoFile;
  kind: 'movie' | 'episode';
  title: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  folderTitle: string | null;
  /** The title that v0.1.0 used in the key of a series. */
  oldTitle: string;
  part: { number: number; firstPath: string } | null;
};

/** Parses the names. Videos that already have a match keep their kind. */
export function parseVideos(files: VideoFile[], known: KnownVideos = NOTHING_KNOWN): ParsedVideo[] {
  const drafts = files.map((file) => ({ file, episode: findEpisode(file, known) }));
  const videosPerFolder = countBy(files, (file) => dirname(file.path));
  const siblings = countBy(
    drafts.filter(({ episode }) => episode?.needsSiblings),
    ({ file, episode }) => getGroupKey(file, episode!.title),
  );
  const isEpisode = ({ file, episode }: (typeof drafts)[number]): boolean =>
    episode !== null &&
    !hasUserChoice(known, getFilmKey(file.relativePath)) &&
    (!episode.needsSiblings || siblings.get(getGroupKey(file, episode.title))! >= MIN_EPISODES_WITHOUT_SEASON);
  const parts = findParts(drafts.filter((draft) => !isEpisode(draft)).map(({ file }) => file), known);

  return drafts.map((draft) => {
    const { file, episode } = draft;
    const isAlone = file.folderName !== null && videosPerFolder.get(dirname(file.path)) === 1;
    const folder = isAlone ? parseFolderName(file.folderName!) : null;
    const oldTitle = parseOldName(file).title;

    if (episode && isEpisode(draft)) {
      return {
        file,
        kind: 'episode',
        title: episode.title,
        year: episode.year,
        season: episode.season,
        episode: episode.episode,
        folderTitle: folder?.title ?? null,
        oldTitle,
        part: null,
      };
    }

    const text = cleanName(stripExtension(file.fileName));
    const part = parts.get(file);
    const isNamedByFolder = GENERIC_NAME.test(text) && getFolderSeason(file.folderName) === null;
    const film = part ?? (folder && isNamedByFolder ? folder : parseText(text, text.length));

    return {
      file,
      kind: 'movie',
      title: film.title,
      year: film.year ?? folder?.year ?? null,
      season: null,
      episode: null,
      folderTitle: folder?.title ?? null,
      oldTitle,
      part: part ? { number: part.number, firstPath: part.firstPath } : null,
    };
  });
}

/** Tries the marks from the most reliable one to the least. */
function findEpisode(file: VideoFile, known: KnownVideos): Episode | null {
  const stem = stripExtension(file.fileName);
  const text = cleanName(stem);

  const exact = findMark(SEASON_EPISODE, text);
  if (exact) {
    return toEpisode(parseSeries(file, text, exact.index), exact, false);
  }

  const worded = findWordedMark(text);
  if (worded) {
    return toEpisode(parseSeries(file, text, worded.index), worded, false);
  }

  const mark = findMark(EPISODE_ONLY, text);
  const season = getFolderSeason(file.folderName);
  if (season !== null) {
    const inSeason = mark ?? findMark(LEADING_NUMBER, text);
    const series =
      inSeason && (getSeriesFolder(file) ?? (getTitleBefore(text, inSeason.index) ? parseText(text, inSeason.index) : null));

    return inSeason && series ? toEpisode(series, { ...inSeason, season }, false) : null;
  }

  if (mark) {
    const name = parseText(text, mark.index);
    const year = findYear(text, findTagIndex(text));
    const isFilm = year !== null && year.index > mark.index;

    return isFilm && !hasChoice(known, getSeriesKey(file.relativePath, name.title)) ? null : toEpisode(name, mark, true);
  }

  const dashed = LEADING_TAGS.test(stem.replace(SITE_PREFIX, '')) ? findMark(NUMBER_AFTER_DASH, text) : null;

  return dashed ? toEpisode(parseText(text, dashed.index), dashed, true) : null;
}

/** Finds the parts of films. Files with different matches stay apart. */
function findParts(files: VideoFile[], known: KnownVideos): Map<VideoFile, Part & { firstPath: string }> {
  const groups = new Map<string, { file: VideoFile; part: Part }[]>();
  for (const file of files) {
    const part = findPart(cleanName(stripExtension(file.fileName)));
    if (part) {
      const key = `${getGroupKey(file, part.title)}\n${part.year}`;
      groups.set(key, [...(groups.get(key) ?? []), { file, part }]);
    }
  }

  const parts = new Map<VideoFile, Part & { firstPath: string }>();
  for (const group of groups.values()) {
    const keys = group.map(({ file }) => getFilmKey(file.relativePath));
    const numbers = new Set(group.map(({ part }) => part.number));
    if (group.length < MIN_PARTS || numbers.size < group.length || hasDifferentChoices(known, keys)) {
      continue;
    }

    const first = group.reduce((lowest, item) => (item.part.number < lowest.part.number ? item : lowest));
    for (const { file, part } of group) {
      parts.set(file, { ...part, firstPath: first.file.relativePath });
    }
  }

  return parts;
}

function findPart(text: string): Part | null {
  const tagIndex = findTagIndex(text);
  const year = findYear(text, tagIndex);
  const detailsIndex = Math.min(tagIndex, year?.index ?? text.length);
  const match = DISC_NUMBER.exec(text) ?? [...text.matchAll(PART_NUMBER)].find(({ index }) => index > detailsIndex);
  const title = match ? getTitleBefore(text, Math.min(match.index, detailsIndex)) : '';

  return match && title ? { title, year: year?.value ?? null, number: Number(match[1]) } : null;
}

function toEpisode(name: ParsedName, { season, episode }: EpisodeMark, needsSiblings: boolean): Episode {
  return { title: name.title, year: name.year, season: season ?? DEFAULT_SEASON, episode, needsSiblings };
}

function getFolderSeason(folderName: string | null): number | null {
  const title = folderName === null ? '' : parseFolderName(folderName).title;
  const match = SEASON_FOLDER.map((pattern) => pattern.exec(title)).find(Boolean);

  return match ? Number(match[1]) : null;
}

/** Returns the name of the folder of a series, above season folders. */
function getSeriesFolder({ relativePath, folderName }: VideoFile): ParsedName | null {
  const folders = relativePath.split(/[\\/]/).slice(0, -1);
  const name = getFolderSeason(folderName) === null ? folders.at(-1) : folders.at(-2);

  return name ? parseFolderName(name) : null;
}

/** Takes the title before the mark, or else the name of the folder. */
function parseSeries(file: VideoFile, text: string, markIndex: number): ParsedName {
  const folder = getTitleBefore(text, markIndex) ? null : getSeriesFolder(file);

  return folder ?? parseText(text, markIndex);
}

function parseFolderName(name: string): ParsedName {
  const text = cleanName(name);

  return parseText(text, findMark([...SEASON_EPISODE, ...EPISODE_ONLY], text)?.index ?? text.length);
}

function parseOldName({ fileName }: VideoFile): ParsedName {
  return parseFolderName(stripExtension(fileName));
}

function parseText(text: string, markIndex: number): ParsedName {
  const tagIndex = findTagIndex(text);
  const year = findYear(text, tagIndex);
  const end = Math.min(tagIndex, year?.index ?? text.length, markIndex);

  return { title: cleanTitle(text.slice(0, end)) || cleanTitle(text) || text, year: year?.value ?? null };
}

function getTitleBefore(text: string, index: number): string {
  const title = cleanTitle(text.slice(0, index));

  return /[\p{L}\p{N}]/u.test(title) ? title : '';
}

function cleanName(rawName: string): string {
  return rawName
    .normalize('NFC')
    .replace(SITE_PREFIX, '')
    .replace(LEADING_TAGS, '')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanTitle(value: string): string {
  const beforeBracket = value.replace(/[([{].*$/, '');
  const title = /[\p{L}\p{N}]/u.test(beforeBracket) ? beforeBracket : value.replace(/[()[\]{}]/g, ' ');

  return title
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—,]+|[\s\-–—,]+$/g, '');
}

function findTagIndex(text: string): number {
  const indexes = [TECH_TAG, WEB_TAG]
    .map((pattern) => pattern.exec(text)?.index ?? -1)
    .filter((index) => index > 0);

  return Math.min(text.length, ...indexes);
}

function findYear(text: string, tagIndex: number): { value: number; index: number } | null {
  const lastYear = new Date().getFullYear() + 1;
  const matches = [...text.matchAll(YEAR)]
    .map((match) => ({ value: Number(match[0]), index: match.index }))
    .filter(({ value, index }) => {
      const hasTitleBefore = /[\p{L}\p{N}]/u.test(text.slice(0, index));

      return value >= FIRST_FILM_YEAR && value <= lastYear && index < tagIndex && hasTitleBefore;
    });

  return matches.at(-1) ?? null;
}

/** Finds a season and an episode in words, next to each other or apart. */
function findWordedMark(text: string): EpisodeMark | null {
  const together = findMark(SEASON_WITH_EPISODE, text);
  if (together) {
    return together;
  }

  const season = findMark(SEASON_ONLY, text);
  if (!season) {
    return null;
  }

  const length = SEASON_ONLY.map((pattern) => pattern.exec(text)).find((match) => match?.index === season.index)![0].length;
  const rest = `${text.slice(0, season.index)}${' '.repeat(length)}${text.slice(season.index + length)}`;
  const episode = findMark(EPISODE_ONLY, rest);

  return episode && { index: Math.min(season.index, episode.index), season: season.episode, episode: episode.episode };
}

function findMark(patterns: RegExp[], text: string): EpisodeMark | null {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) {
      return match[2] === undefined
        ? { index: match.index, season: null, episode: Number(match[1]) }
        : { index: match.index, season: Number(match[1]), episode: Number(match[2]) };
    }
  }

  return null;
}

function stripExtension(fileName: string): string {
  return fileName.slice(0, fileName.length - extname(fileName).length);
}

function getGroupKey(file: VideoFile, title: string): string {
  return `${dirname(file.path)}\n${title.toLowerCase()}`;
}

function countBy<Item>(items: Item[], getKey: (item: Item) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = getKey(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return counts;
}
