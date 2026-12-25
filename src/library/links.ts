import { link, mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, parse, relative, sep } from 'node:path';

import { exists, getErrorCode, isSamePath } from '../files.ts';
import type { Decision, State } from '../state.ts';
import type { Moves } from './decisions.ts';
import { isDeleted, isVideoName, LIBRARY_DIR_NAME, type Skipped, type SkipReason, type VideoFile } from './files.ts';
import type { Unit } from './match.ts';
import type { ParsedVideo } from './parse.ts';

export const LIBRARY_FOLDERS = { movies: 'Movies', shows: 'Shows', other: 'Other' } as const;

const SUBTITLE_EXTENSIONS = new Set(['.srt', '.ass', '.ssa', '.vtt']);
const LOCK_EXTENSION = '.nfo';
const LOCK_SOURCES = {
  movie: '<movie><lockdata>true</lockdata></movie>',
  series: '<tvshow><lockdata>true</lockdata></tvshow>',
} as const;
const README_NAME = 'README.txt';
/** Fills each library: Jellyfin keeps deleted films of an empty one. */
const README_PATHS = [README_NAME, ...Object.values(LIBRARY_FOLDERS).map((folder) => join(folder, README_NAME))];
const README_TEXT = [
  'Эту папку создала программа Home Theater. Файлы в ней - ссылки на ваши видео, места они не занимают.',
  'Если удалить исходный файл, фильм исчезнет из библиотеки.',
  '',
  'This folder was created by Home Theater. Its files are links to your videos and take no space.',
  'If you delete an original file, the film disappears from the library.',
  '',
].join('\r\n');
const QUALITY = /(?<!\d)(2160|1080|720|576|480)[pi]?(?!\d)/i;
const TMDB_FOLDER = /\[tmdbid-[^\]]+\]$/;

type Placement = 'unchanged' | 'placed' | 'missing' | 'exists';
export type LinkResult = { changed: number; skipped: Skipped[] };

/** Plans the links. Adds NFO files to stop Jellyfin's own search. */
export async function planLinks(
  units: Unit[],
  { decisions, links }: Pick<State, 'decisions' | 'links'>,
): Promise<Map<string, string>> {
  const planned = new Map<string, string>(README_PATHS.map((path) => [path, README_TEXT]));
  const taken = new Set<string>();
  const subtitles = new Map<string, string[] | null>();
  const pathBySource = new Map(Object.entries(links).map(([path, source]) => [source, path]));

  for (const unit of units) {
    const decision = decisions[unit.key];
    const targets = getTargets(unit, decision, pathBySource, taken);
    if (decision?.status === 'filled') {
      planned.set(getLockPath(unit, targets[0]!), LOCK_SOURCES[unit.kind]);
    }

    for (const [index, { file }] of unit.videos.entries()) {
      const target = targets[index]!;
      planned.set(`${target}${getExtension(file)}`, file.path);

      const directory = dirname(file.path);
      if (!subtitles.has(directory)) {
        subtitles.set(directory, await listSubtitles(directory));
      }
      const stem = parse(file.fileName).name;
      for (const name of subtitles.get(directory) ?? []) {
        if (name.startsWith(`${stem}.`)) {
          planned.set(`${target}${name.slice(stem.length)}`, join(directory, name));
        }
      }
    }
  }

  for (const [path, source] of Object.entries(links)) {
    if (!isText(source) && isSubtitle(source) && subtitles.get(dirname(source)) === null && !planned.has(path)) {
      planned.set(path, source);
    }
  }

  return planned;
}

/** Places links one by one: a failed one does not stop the rest. */
export async function applyLinks(state: State, folder: string, planned: Map<string, string>): Promise<LinkResult> {
  const { links } = state;
  const library = join(folder, LIBRARY_DIR_NAME);
  const skipped: Skipped[] = [];
  const failedSources = new Set<string>();
  let changed = 0;

  const skip = (path: string, source: string, reason: SkipReason): void => {
    if (!isText(source)) {
      failedSources.add(source);
      skipped.push({ path: source, reason });
    } else if (!README_PATHS.includes(path)) {
      skipped.push({ path: join(library, path), reason });
    }
  };

  const trackedByLowerCase = new Map(Object.keys(links).map((path) => [path.toLowerCase(), path]));
  for (const [path, source] of planned) {
    try {
      const other = trackedByLowerCase.get(path.toLowerCase());
      if (other && other !== path && !planned.has(other) && (await removeLink(library, other))) {
        delete links[other];
      }

      const placement = await place(source, join(library, path), links[path]);
      if (placement === 'exists') {
        skip(path, source, 'exists');
      } else if (placement === 'missing') {
        failedSources.add(source);
      } else {
        links[path] = source;
        changed += placement === 'placed' ? 1 : 0;
      }
    } catch {
      skip(path, source, 'link');
    }
  }

  for (const [path, source] of Object.entries(links)) {
    if (!planned.has(path) && !failedSources.has(source)) {
      await dropLink(state, library, path);
      changed += 1;
    }
  }

  return { changed, skipped };
}

/** Lists the tracked videos that the plan puts in another place. */
export function listMovedVideos(links: Record<string, string>, planned: Map<string, string>): [string, string][] {
  const plannedSources = new Set(planned.values());

  return Object.entries(links).filter(
    ([path, source]) => isVideoName(source) && planned.get(path) !== source && plannedSources.has(source),
  );
}

export async function removeAllLinks(state: State, folder: string): Promise<void> {
  const library = join(folder, LIBRARY_DIR_NAME);
  for (const path of Object.keys(state.links)) {
    await dropLink(state, library, path);
  }
}

/** Tries again to remove the links that could not be removed before. */
export async function removeStaleLinks(state: State, folder: string): Promise<void> {
  const library = join(folder, LIBRARY_DIR_NAME);
  const remaining: string[] = [];
  for (const stalePath of state.staleLinks) {
    const [root = '', path] = splitLibraryPath(stalePath);
    const isUsedAgain = path !== undefined && isSamePath(root, library) && state.links[path] !== undefined;
    if (path !== undefined && !isUsedAgain && !(await removeLink(root, path))) {
      remaining.push(stalePath);
    }
  }
  state.staleLinks = remaining;
}

/** Takes over own files that the state lost. Other files are left. */
export async function adoptLinks(state: State, folder: string, files: VideoFile[]): Promise<void> {
  const library = join(folder, LIBRARY_DIR_NAME);
  const linked = new Map<string, string>();
  for (const name of Object.values(LIBRARY_FOLDERS)) {
    for (const path of await listFiles(join(library, name))) {
      const key = relative(library, path);
      if (state.links[key] !== undefined) {
        continue;
      }

      const lock = extname(path) === LOCK_EXTENSION ? await readText(path) : null;
      if (lock !== null && isText(lock)) {
        state.links[key] = lock;
        continue;
      }
      const info = await stat(path, { bigint: true }).catch(() => null);
      if (info && info.nlink > 1n) {
        linked.set(key, `${info.dev}:${info.ino}`);
      }
    }
  }
  if (linked.size === 0) {
    return;
  }

  const sources = new Map<string, string>();
  const directories = [...new Set(files.map(({ path }) => dirname(path)))];
  const subtitles = await Promise.all(
    directories.map(async (directory) => (await listSubtitles(directory) ?? []).map((name) => join(directory, name))),
  );
  for (const path of [...files.map((file) => file.path), ...subtitles.flat()]) {
    const id = await getFileId(path);
    if (id) {
      sources.set(id, path);
    }
  }

  for (const [key, id] of linked) {
    const source = sources.get(id);
    if (source) {
      state.links[key] = source;
    }
  }
}

/** Recognizes moved videos: their links still lead to the same files. */
export async function followMovedVideos(state: State, folder: string, files: VideoFile[]): Promise<Moves> {
  const library = join(folder, LIBRARY_DIR_NAME);
  const scanned = new Set(files.map(({ path }) => path));
  const lost = Object.entries(state.links).filter(([, source]) => isVideoName(source) && !scanned.has(source));
  const moves: Moves = new Map();
  if (lost.length === 0) {
    return moves;
  }

  const tracked = new Set(Object.values(state.links));
  const newPaths = new Map<string, string>();
  for (const { path } of files.filter((file) => !tracked.has(file.path))) {
    const id = await getFileId(path);
    if (id) {
      newPaths.set(id, path);
    }
  }

  for (const [path, source] of lost) {
    const newPath = newPaths.get((await getFileId(join(library, path))) ?? '');
    if (newPath && (isSamePath(source, newPath) || (await isDeleted(folder, source)))) {
      state.links[path] = newPath;
      moves.set(relative(folder, source), relative(folder, newPath));
    }
  }

  return moves;
}

export function isText(source: string): boolean {
  return source === README_TEXT || Object.values<string>(LOCK_SOURCES).includes(source);
}

async function place(source: string, target: string, tracked: string | undefined): Promise<Placement> {
  if (isText(source)) {
    return placeText(source, target, tracked);
  }

  const [sourceId, targetId] = await Promise.all([getFileId(source), getFileId(target)]);
  if (sourceId === null) {
    return tracked === source ? 'unchanged' : 'missing';
  }
  if (sourceId === targetId) {
    return 'unchanged';
  }
  if (targetId !== null) {
    if (tracked === undefined) {
      return 'exists';
    }
    await rm(target, { force: true });
  }

  await mkdir(dirname(target), { recursive: true });
  await link(source, target);

  return 'placed';
}

async function placeText(text: string, target: string, tracked: string | undefined): Promise<Placement> {
  const current = await readText(target);
  if (current === text || (current !== null && tracked === text)) {
    return 'unchanged';
  }
  if (tracked === undefined && (current !== null || (await exists(target)))) {
    return 'exists';
  }

  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text);

  return 'placed';
}

/** Removes a link. If that fails, leaves it for the next syncs. */
async function dropLink(state: State, library: string, path: string): Promise<void> {
  delete state.links[path];
  if (!(await removeLink(library, path))) {
    state.staleLinks.push(join(library, path));
  }
}

/** Removes a link. Fails if its drive is absent, to try again later. */
async function removeLink(library: string, path: string): Promise<boolean> {
  try {
    await readdir(dirname(library));
    await rm(join(library, path), { force: true });
    await removeEmptyParents(library, dirname(path));

    return true;
  } catch {
    return false;
  }
}

async function removeEmptyParents(library: string, directory: string): Promise<void> {
  let current = directory;
  while (dirname(current) !== '.' && basename(current) !== '') {
    const isRemoved = await rmdir(join(library, current)).then(
      () => true,
      () => false,
    );
    if (!isRemoved) {
      return;
    }
    current = dirname(current);
  }
}

function splitLibraryPath(path: string): string[] {
  const mark = `${sep}${LIBRARY_DIR_NAME}${sep}`;
  const index = path.lastIndexOf(mark);

  return index < 0 ? [] : [path.slice(0, index + mark.length - 1), path.slice(index + mark.length)];
}

/** Returns the paths of a unit in the library, without extensions. */
function getTargets(
  unit: Unit,
  decision: Decision | undefined,
  pathBySource: Map<string, string>,
  taken: Set<string>,
): string[] {
  const { videos } = unit;
  const name = decision?.status === 'filled' ? getFilledName(unit, pathBySource) : null;
  const isInParts = videos[0]!.part !== null && videos.length > 1;
  const isKnownInOther = videos.some(({ file }) => pathBySource.get(file.path) === `${getOtherBase(file)}${getExtension(file)}`);

  if (isInParts && !(decision?.status !== 'matched' && name === null && isKnownInOther)) {
    const base = getLibraryBase(unit, videos[0]!, decision, name) ?? getPartsBase(videos[0]!);

    return takeFreeBase(taken, base, videos[0]!.file.fileName, (variant) =>
      videos.map(({ file }, index) => ({ target: `${variant}-part${index + 1}`, extension: getExtension(file) })),
    );
  }

  return videos.flatMap((video) => {
    const base = getLibraryBase(unit, video, decision, name) ?? getOtherBase(video.file);

    return takeFreeBase(taken, base, video.file.fileName, (variant) => [
      { target: variant, extension: getExtension(video.file) },
    ]);
  });
}

function takeFreeBase(
  taken: Set<string>,
  base: string,
  fileName: string,
  getFiles: (variant: string) => { target: string; extension: string }[],
): string[] {
  const quality = QUALITY.exec(fileName)?.[1];
  const variants = [base, ...(quality ? [`${base} - ${quality}p`] : [])];

  for (let number = 2; ; number += 1) {
    for (const variant of variants) {
      const files = getFiles(variant);
      const paths = files.map(({ target, extension }) => `${target}${extension}`.toLowerCase());
      if (paths.every((path) => !taken.has(path))) {
        paths.forEach((path) => taken.add(path));

        return files.map(({ target }) => target);
      }
    }
    variants.push(`${base} - ${number}`);
  }
}

function getLibraryBase(
  { kind }: Unit,
  { season, episode }: ParsedVideo,
  decision: Decision | undefined,
  filledName: string | null,
): string | null {
  if (filledName !== null) {
    return kind === 'movie'
      ? join(LIBRARY_FOLDERS.movies, filledName, filledName)
      : join(LIBRARY_FOLDERS.shows, filledName, ...getEpisodePath(filledName, season, episode));
  }
  if (decision?.status !== 'matched') {
    return null;
  }

  const { name, year, tmdbId } = decision.match;
  const safeName = toSafeName(name);
  const title = `${safeName}${year === null ? '' : ` (${year})`} [tmdbid-${tmdbId}]`;

  return kind === 'movie'
    ? join(LIBRARY_FOLDERS.movies, title, title)
    : join(LIBRARY_FOLDERS.shows, title, ...getEpisodePath(safeName, season, episode));
}

function getEpisodePath(name: string, season: number | null, episode: number | null): [string, string] {
  const seasonNumber = String(season ?? 1).padStart(2, '0');
  const episodeNumber = String(episode ?? 0).padStart(2, '0');

  return [`Season ${seasonNumber}`, `${name} S${seasonNumber}E${episodeNumber}`];
}

/** Builds a name. Keeps an earlier one: a new path loses the history. */
function getFilledName({ key, kind, title, videos }: Unit, pathBySource: Map<string, string>): string {
  const section = kind === 'movie' ? LIBRARY_FOLDERS.movies : LIBRARY_FOLDERS.shows;
  for (const { file } of videos) {
    const [folder, name] = pathBySource.get(file.path)?.split(sep) ?? [];
    if (folder === section && name && !TMDB_FOLDER.test(name)) {
      return name;
    }
  }

  return `${toSafeName(title)} ${Bun.hash(key).toString(36).slice(0, 8)}`;
}

function getLockPath({ kind }: Unit, target: string): string {
  return kind === 'movie' ? `${target}${LOCK_EXTENSION}` : join(dirname(dirname(target)), `tvshow${LOCK_EXTENSION}`);
}

function getOtherBase({ relativePath }: VideoFile): string {
  const { dir, name } = parse(relativePath);

  return join(LIBRARY_FOLDERS.other, ...dir.split(sep).filter(Boolean), name);
}

function getPartsBase({ file, title, year }: ParsedVideo): string {
  return join(dirname(getOtherBase(file)), toSafeName(year === null ? title : `${title} (${year})`));
}

function getExtension({ fileName }: VideoFile): string {
  return extname(fileName).toLowerCase();
}

function toSafeName(name: string): string {
  return name
    .replace(/\s*:\s*/g, ' - ')
    .replace(/[<>"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim();
}

function isSubtitle(name: string): boolean {
  return SUBTITLE_EXTENSIONS.has(extname(name).toLowerCase());
}

async function listSubtitles(directory: string): Promise<string[] | null> {
  try {
    return (await readdir(directory)).filter(isSubtitle);
  } catch (error) {
    return getErrorCode(error) === 'ENOENT' ? [] : null;
  }
}

async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const paths = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name);

      return entry.isDirectory() ? listFiles(path) : entry.isFile() ? [path] : [];
    }),
  );

  return paths.flat();
}

async function readText(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch(() => null);
}

async function getFileId(path: string): Promise<string | null> {
  const info = await stat(path, { bigint: true }).catch(() => null);

  return info && `${info.dev}:${info.ino}`;
}
