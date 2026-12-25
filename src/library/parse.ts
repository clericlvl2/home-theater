import { dirname, extname } from 'node:path';

import type { VideoFile } from './files.ts';

const FIRST_FILM_YEAR = 1900;
const DEFAULT_SEASON = 1;
const MIN_EPISODES_WITHOUT_SEASON = 2;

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

type EpisodeMark = { index: number; season: number | null; episode: number };

export type ParsedVideo = {
  file: VideoFile;
  kind: 'movie' | 'episode';
  title: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  folderTitle: string | null;
};

type ParsedName = { title: string; year: number | null; mark: EpisodeMark | null };

/** Reads the title, year and episode numbers from the names of a folder's video files. */
export function parseVideos(files: VideoFile[]): ParsedVideo[] {
  const drafts = files.map((file) => ({ file, name: parseName(stripExtension(file.fileName), true) }));
  const videosPerFolder = countBy(files, (file) => dirname(file.path));
  const episodesPerSeries = countBy(
    drafts.filter(({ name }) => name.mark !== null && name.mark.season === null),
    ({ file, name }) => seriesKey(file, name.title),
  );

  return drafts.map(({ file, name }) => {
    const isAlone = file.folderName !== null && videosPerFolder.get(dirname(file.path)) === 1;
    const folder = isAlone && file.folderName !== null ? parseName(file.folderName, true) : null;
    const hasSeason = name.mark !== null && name.mark.season !== null;
    const hasSiblings =
      (episodesPerSeries.get(seriesKey(file, name.title)) ?? 0) >= MIN_EPISODES_WITHOUT_SEASON;

    if (name.mark !== null && (hasSeason || hasSiblings)) {
      return {
        file,
        kind: 'episode',
        title: name.title,
        year: name.year,
        season: name.mark.season ?? DEFAULT_SEASON,
        episode: name.mark.episode,
        folderTitle: folder?.title ?? null,
      };
    }

    const movie = name.mark === null ? name : parseName(stripExtension(file.fileName), false);

    return {
      file,
      kind: 'movie',
      title: movie.title,
      year: movie.year ?? folder?.year ?? null,
      season: null,
      episode: null,
      folderTitle: folder?.title ?? null,
    };
  });
}

function parseName(rawName: string, withEpisodes: boolean): ParsedName {
  const text = cleanName(rawName);
  const mark = withEpisodes ? findEpisode(text) : null;
  const tagIndex = findTagIndex(text);
  const year = findYear(text, tagIndex);
  const end = Math.min(tagIndex, year?.index ?? text.length, mark?.index ?? text.length);

  return { title: cleanTitle(text.slice(0, end)) || cleanTitle(text) || text, year: year?.value ?? null, mark };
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

function findEpisode(text: string): EpisodeMark | null {
  for (const pattern of SEASON_EPISODE) {
    const match = pattern.exec(text);
    if (match) {
      return { index: match.index, season: Number(match[1]), episode: Number(match[2]) };
    }
  }

  for (const pattern of EPISODE_ONLY) {
    const match = pattern.exec(text);
    if (match) {
      return { index: match.index, season: null, episode: Number(match[1]) };
    }
  }

  return null;
}

function stripExtension(fileName: string): string {
  return fileName.slice(0, fileName.length - extname(fileName).length);
}

function seriesKey(file: VideoFile, title: string): string {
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
