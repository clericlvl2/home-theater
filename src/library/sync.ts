import { link, mkdir, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, parse, sep } from 'node:path';

import { isFilmDatabaseAvailable } from '../checks.ts';
import { callJellyfin, type Session } from '../jellyfin/client.ts';
import { LIBRARY_FOLDERS } from '../jellyfin/setup.ts';
import { RUNTIME } from '../runtime/manifest.ts';
import { type Decision, saveState, type State } from '../state.ts';
import { LIBRARY_DIR_NAME, listVideoFiles, type VideoFile } from './files.ts';
import { groupUnits, matchUnit, type Unit } from './match.ts';
import { parseVideos } from './parse.ts';

const STABLE_AFTER_MS = 2 * 60 * 1000;
const PROBE_TIMEOUT_MS = 20_000;
const MAX_PARALLEL = 4;
const SUBTITLE_EXTENSIONS = new Set(['.srt', '.ass', '.ssa', '.vtt']);
const LOCK_SOURCES = {
  movie: '<movie><lockdata>true</lockdata></movie>',
  series: '<tvshow><lockdata>true</lockdata></tvshow>',
} as const;
const QUALITY = /(?<!\d)(2160|1080|720|576|480)[pi]?(?!\d)/i;

export type SyncResult = { units: Unit[]; isDatabaseAvailable: boolean };

/** Brings the library in line with the folder: matches new files, adds links and removes stale ones. */
export async function syncLibrary(state: State, folder: string, session: Session): Promise<SyncResult> {
  const files = await selectReadyFiles(state, folder, await listVideoFiles(folder));
  const units = groupUnits(parseVideos(files));
  const isDatabaseAvailable = await matchNewUnits(state, units, session);

  if (state.isDirectFolder) {
    await saveState(state);

    return { units, isDatabaseAvailable };
  }

  const planned = await planLinks(units, state.decisions);
  const { added, removed } = await applyLinks(state, folder, planned);
  await saveState(state);

  if (added + removed > 0) {
    await callJellyfin(session, 'POST', '/Library/Refresh');
  }

  return { units, isDatabaseAvailable };
}

/**
 * Matches the units without a decision and tells whether the film database answers.
 * An empty result is saved only when the database works; otherwise the next sync tries again.
 */
async function matchNewUnits(state: State, units: Unit[], session: Session): Promise<boolean> {
  const newUnits = units.filter((unit) => !state.decisions[unit.key]);
  if (newUnits.length === 0) {
    return true;
  }
  if (!(await isFilmDatabaseAvailable())) {
    return false;
  }

  const empty: [string, Decision][] = [];
  let hasFailure = false;
  await runParallel(newUnits, async (unit) => {
    try {
      const decision = await matchUnit(session, unit, state.language);
      if (decision.status === 'unmatched' && decision.candidates.length === 0) {
        empty.push([unit.key, decision]);
      } else {
        state.decisions[unit.key] = decision;
      }
    } catch (error) {
      console.error(error);
      hasFailure = true;
    }
  });

  const isAvailable = await isFilmDatabaseAvailable();
  if (isAvailable) {
    Object.assign(state.decisions, Object.fromEntries(empty));
  }

  return isAvailable && !hasFailure;
}

/**
 * Maps library paths, relative to the library folder, to the files they link to.
 * A unit filled in by the user also gets an NFO file: without it Jellyfin searches for the title itself.
 */
export async function planLinks(units: Unit[], decisions: Record<string, Decision>): Promise<Map<string, string>> {
  const planned = new Map<string, string>();
  const taken = new Set<string>();
  const subtitles = new Map<string, string[]>();

  for (const unit of units) {
    const decision = decisions[unit.key];
    if (decision?.status === 'filled') {
      planned.set(getLockPath(unit), LOCK_SOURCES[unit.kind]);
    }

    for (const video of unit.videos) {
      const base = getLibraryBase(unit, video.season, video.episode, decision) ?? getOtherBase(video.file);
      const extension = extname(video.file.fileName).toLowerCase();
      const target = getFreeBase(taken, base, extension, video.file.fileName);
      taken.add(`${target}${extension}`.toLowerCase());
      planned.set(`${target}${extension}`, video.file.path);

      const directory = dirname(video.file.path);
      if (!subtitles.has(directory)) {
        subtitles.set(directory, await listSubtitles(directory));
      }
      const stem = parse(video.file.fileName).name;
      for (const name of subtitles.get(directory)!) {
        if (name.startsWith(`${stem}.`)) {
          planned.set(`${target}${name.slice(stem.length)}`, join(directory, name));
        }
      }
    }
  }

  return planned;
}

/** Deletes every link created in the library; the source files stay. */
export async function removeAllLinks(state: State, folder: string): Promise<void> {
  const library = join(folder, LIBRARY_DIR_NAME);
  for (const path of Object.keys(state.links)) {
    await rm(join(library, path), { force: true });
    await removeEmptyParents(library, dirname(path));
  }
  state.links = {};
}

async function applyLinks(
  state: State,
  folder: string,
  planned: Map<string, string>,
): Promise<{ added: number; removed: number }> {
  const library = join(folder, LIBRARY_DIR_NAME);
  const isFolderEmpty = planned.size === 0 && Object.keys(state.links).length > 0;
  if (isFolderEmpty && !(await hasEntriesBesidesLibrary(folder))) {
    return { added: 0, removed: 0 };
  }

  let added = 0;
  let removed = 0;

  for (const [path, source] of Object.entries(state.links)) {
    if (planned.get(path) !== source) {
      await rm(join(library, path), { force: true });
      await removeEmptyParents(library, dirname(path));
      delete state.links[path];
      removed += 1;
    }
  }

  for (const [path, source] of planned) {
    const target = join(library, path);
    const isPlaced = await isInPlace(source, target);
    if (state.links[path] === source && isPlaced) {
      continue;
    }

    if (!isPlaced) {
      if (state.links[path]) {
        await rm(target, { force: true });
      }
      await mkdir(dirname(target), { recursive: true });
      await (isLock(source) ? writeFile(target, source) : link(source, target));
    }
    state.links[path] = source;
    added += 1;
  }

  return { added, removed };
}

async function selectReadyFiles(state: State, folder: string, files: VideoFile[]): Promise<VideoFile[]> {
  const linked = new Set(Object.values(state.links));
  const ready = new Set<VideoFile>();

  await runParallel(files, async (file) => {
    if (linked.has(file.path)) {
      ready.add(file);
      return;
    }

    const version = `${file.size}:${file.modifiedAt}`;
    if (Date.now() - file.modifiedAt < STABLE_AFTER_MS || state.unreadable[file.relativePath] === version) {
      return;
    }

    if (await isPlayable(file.path)) {
      delete state.unreadable[file.relativePath];
      ready.add(file);
    } else {
      state.unreadable[file.relativePath] = version;
    }
  });

  return files.filter((file) => ready.has(file) && file.path.startsWith(folder));
}

async function isPlayable(path: string): Promise<boolean> {
  const child = Bun.spawn(
    [RUNTIME.ffprobe, '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', path],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: PROBE_TIMEOUT_MS, windowsHide: true },
  );
  const output = await new Response(child.stdout).text();

  return (await child.exited) === 0 && output.trim() !== '';
}

function getLibraryBase(
  unit: Unit,
  season: number | null,
  episode: number | null,
  decision: Decision | undefined,
): string | null {
  if (decision?.status === 'filled') {
    const name = getFilledName(unit);

    return unit.kind === 'movie'
      ? join(LIBRARY_FOLDERS.movies, name, name)
      : join(LIBRARY_FOLDERS.shows, name, ...getEpisodePath(name, season, episode));
  }
  if (decision?.status !== 'matched') {
    return null;
  }

  const { name, year, tmdbId } = decision.match;
  const safeName = toSafeName(name);
  const title = `${safeName}${year === null ? '' : ` (${year})`} [tmdbid-${tmdbId}]`;

  if (unit.kind === 'movie') {
    return join(LIBRARY_FOLDERS.movies, title, title);
  }

  return join(LIBRARY_FOLDERS.shows, title, ...getEpisodePath(safeName, season, episode));
}

function getEpisodePath(name: string, season: number | null, episode: number | null): [string, string] {
  const seasonNumber = String(season ?? 1).padStart(2, '0');
  const episodeNumber = String(episode ?? 0).padStart(2, '0');

  return [`Season ${seasonNumber}`, `${name} S${seasonNumber}E${episodeNumber}`];
}

/** Names a unit filled in by the user; the name does not depend on the title, so edits keep the path. */
function getFilledName({ key, title }: Unit): string {
  return `${toSafeName(title)} ${Bun.hash(key).toString(36).slice(0, 8)}`;
}

function getLockPath(unit: Unit): string {
  const name = getFilledName(unit);

  return unit.kind === 'movie'
    ? join(LIBRARY_FOLDERS.movies, name, `${name}.nfo`)
    : join(LIBRARY_FOLDERS.shows, name, 'tvshow.nfo');
}

function isLock(source: string): boolean {
  return Object.values<string>(LOCK_SOURCES).includes(source);
}

function getOtherBase(file: VideoFile): string {
  const { dir, name } = parse(file.relativePath);

  return join(LIBRARY_FOLDERS.other, ...dir.split(sep).filter(Boolean), name);
}

function getFreeBase(taken: Set<string>, base: string, extension: string, fileName: string): string {
  const quality = QUALITY.exec(fileName)?.[1];
  const variants = [base, ...(quality ? [`${base} - ${quality}p`] : [])];

  for (let number = 2; ; number += 1) {
    const free = variants.find((variant) => !taken.has(`${variant}${extension}`.toLowerCase()));
    if (free) {
      return free;
    }
    variants.push(`${base} - ${number}`);
  }
}

function toSafeName(name: string): string {
  return name
    .replace(/\s*:\s*/g, ' - ')
    .replace(/[<>"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim();
}

async function listSubtitles(directory: string): Promise<string[]> {
  const names = await readdir(directory);

  return names.filter((name) => SUBTITLE_EXTENSIONS.has(extname(name).toLowerCase()));
}

async function hasEntriesBesidesLibrary(folder: string): Promise<boolean> {
  const names = await readdir(folder);

  return names.some((name) => name !== LIBRARY_DIR_NAME);
}

async function isInPlace(source: string, target: string): Promise<boolean> {
  return isLock(source) ? Bun.file(target).exists() : isSameFile(source, target);
}

async function isSameFile(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all(
    [left, right].map((path) => stat(path, { bigint: true }).catch(() => null)),
  );

  return Boolean(a && b && a.ino === b.ino && a.dev === b.dev);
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

async function runParallel<Item>(items: Item[], action: (item: Item) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(MAX_PARALLEL, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        await action(item);
      }
    }),
  );
}
