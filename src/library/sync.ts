import { join, relative, sep } from 'node:path';

import { isFilmDatabaseAvailable } from '../checks.ts';
import { exists, runParallel } from '../files.ts';
import { callJellyfin, type Session } from '../jellyfin/client.ts';
import { keepHistory, writeHistory } from '../jellyfin/history.ts';
import { logError } from '../log.ts';
import { RUNTIME } from '../runtime/manifest.ts';
import { type Decision, getNumberSetting, PATHS, type State } from '../state.ts';
import { saveState } from '../store.ts';
import { forgetFailedSearches, moveFilmEntries, moveSeriesEntries, type Moves, upgradeDecisions } from './decisions.ts';
import {
  describeFile,
  type FileScan,
  isDeleted,
  isVideoName,
  LIBRARY_DIR_NAME,
  listVideoFiles,
  type Skipped,
  sortFiles,
  type VideoFile,
} from './files.ts';
import { adoptLinks, applyLinks, followMovedVideos, isText, listMovedVideos, planLinks, removeStaleLinks } from './links.ts';
import { groupUnits, matchUnit, type Unit } from './match.ts';
import { parseVideos } from './parse.ts';

const STABLE_AFTER_MS = getNumberSetting('HOME_THEATER_STABLE_MS', 2 * 60 * 1000);
const PROBE_TIMEOUT_MS = 20_000;
const PROBE_RETRY_MINUTES = [5, 10, 20, 60];
const MINUTE_MS = 60_000;
const MATCHES_PER_SAVE = 20;

export type SyncStage = 'checking' | 'matching';
export type SyncOptions = {
  signal: AbortSignal;
  /** Videos of the previous sync, which may be unreadable now. */
  knownPaths: string[];
  /** Asks for a scan without changes: a stop may interrupt the last one. */
  mustRefresh: boolean;
  report: (stage: SyncStage, percent: number) => void;
};
export type SyncResult = {
  units: Unit[];
  isEmpty: boolean;
  isDatabaseAvailable: boolean;
  skipped: Skipped[];
  scanMs: number;
};

type ProbeResult = 'playable' | 'unreadable' | 'timeout';

/** Size and date of new files in the previous scan. */
const unstableVersions = new Map<string, string>();
const timedOutProbes = new Map<string, { attempts: number; nextAt: number }>();

export async function syncLibrary(
  state: State,
  folder: string,
  session: Session,
  { signal, knownPaths, mustRefresh, report }: SyncOptions,
): Promise<SyncResult> {
  const startedAt = Date.now();
  const scan = await listVideoFiles(folder, signal);
  let moves: Moves = new Map();
  let oldUnits: Unit[] = [];
  if (!state.isDirectFolder) {
    await adoptLinks(state, folder, scan.files);
    const linkedPaths = listLinkedVideos(state);
    moves = await followMovedVideos(state, folder, scan.files);
    oldUnits = moves.size > 0 ? readUnits(state, linkedPaths.map((path) => describeFile(folder, path, 0, 0))) : [];
    moveFilmEntries(state, moves);
  }
  const heldFiles = await findHeldFiles(state, folder, scan, knownPaths);
  const scanMs = Date.now() - startedAt;

  const isDetached = await isDriveDetached(state, folder, scan);
  const { ready, skipped } = await selectReadyFiles(state, scan.files, knownPaths, signal, (percent) =>
    report('checking', percent),
  );
  const videos = [...ready, ...heldFiles];
  const unreadFiles = listUnreadFiles(state, folder, [...scan.skipped, ...skipped], videos);
  const units = readUnits(state, [...videos, ...unreadFiles], new Set(unreadFiles));
  const toResult = (isDatabaseAvailable: boolean, failed: Skipped[] = []): SyncResult => ({
    units,
    isEmpty: isDetached || units.length === 0,
    isDatabaseAvailable,
    skipped: [...scan.skipped, ...skipped, ...failed].map(({ path, reason }) => ({ path: relative(folder, path), reason })),
    scanMs,
  });
  if (isDetached) {
    return toResult(true);
  }

  const heldPaths = scan.skipped.map(({ path }) => relative(folder, path));
  moveSeriesEntries(state, moves, oldUnits, units);
  upgradeDecisions(state, units, new Date(), (key) => heldPaths.some((path) => isKeyInside(key, path)));
  forgetFailedSearches(state);
  const isDatabaseAvailable = await matchNewUnits(state, units, session, signal, (percent) => report('matching', percent));

  await writeHistory(session, state, folder, units).catch(logError);

  if (state.isDirectFolder) {
    await removeStaleLinks(state, folder);
    await saveState(state, PATHS.state);

    return toResult(isDatabaseAvailable);
  }

  const planned = await planLinks(units, state);
  await keepHistory(session, state, folder, listMovedVideos(state.links, planned));
  await saveState(state, PATHS.state);
  const { changed, skipped: failed } = await applyLinks(state, folder, planned);
  await removeStaleLinks(state, folder);
  await saveState(state, PATHS.state);

  if (changed > 0 || mustRefresh) {
    await callJellyfin(session, 'POST', '/Library/Refresh');
  }

  return toResult(isDatabaseAvailable, failed);
}

/** Matches new videos. Saves an empty result only if TMDb answers. */
async function matchNewUnits(
  state: State,
  units: Unit[],
  session: Session,
  signal: AbortSignal,
  report: (percent: number) => void,
): Promise<boolean> {
  const newUnits = units.filter((unit) => !state.decisions[unit.key]);
  if (newUnits.length === 0) {
    return true;
  }
  if (!(await isFilmDatabaseAvailable())) {
    return false;
  }

  const empty: [string, Decision][] = [];
  let hasFailure = false;
  let done = 0;
  report(0);
  await runParallel(newUnits, signal, async (unit) => {
    try {
      const decision = await matchUnit(session, unit, state.language);
      if (decision.status === 'unmatched' && decision.candidates.length === 0) {
        empty.push([unit.key, decision]);
      } else {
        state.decisions[unit.key] = decision;
      }
    } catch (error) {
      logError(error);
      hasFailure = true;
    }

    done += 1;
    report(toPercent(done, newUnits.length));
    if (done % MATCHES_PER_SAVE === 0) {
      await saveState(state, PATHS.state);
    }
  });

  const isAvailable = await isFilmDatabaseAvailable();
  if (isAvailable) {
    Object.assign(state.decisions, Object.fromEntries(empty));
  }

  return isAvailable && !hasFailure;
}

function listLinkedVideos({ links }: Pick<State, 'links'>): string[] {
  return Object.values(links).filter((source) => !isText(source) && isVideoName(source));
}

/** Groups the files. Unread ones only show the names of their siblings. */
function readUnits(state: State, files: VideoFile[], unreadFiles: Set<VideoFile> = new Set()): Unit[] {
  return groupUnits(parseVideos(sortFiles(files), state).filter(({ file }) => !unreadFiles.has(file)));
}

/** Lists unread files, without which an episode would look like a film. */
function listUnreadFiles(
  { isDirectFolder }: State,
  folder: string,
  skipped: Skipped[],
  videos: VideoFile[],
): VideoFile[] {
  const read = new Set(videos.map(({ path }) => path));

  return skipped
    .filter(({ reason }) => reason === 'access' || (reason === 'unreadable' && isDirectFolder))
    .filter(({ path }) => isVideoName(path) && !read.has(path))
    .map(({ path }) => describeFile(folder, path, 0, 0));
}

/** Finds known videos that the scan missed, but that are not deleted. */
async function findHeldFiles(
  { links }: State,
  folder: string,
  { files }: FileScan,
  knownPaths: string[],
): Promise<VideoFile[]> {
  const scanned = new Set(files.map(({ path }) => path));
  const known = new Set([...listLinkedVideos({ links }), ...knownPaths]);
  const held: VideoFile[] = [];
  for (const path of known) {
    if (!scanned.has(path) && !(await isDeleted(folder, path))) {
      held.push(describeFile(folder, path, 0, 0));
    }
  }

  return held;
}

/** Recognizes an empty mount point, which looks like deleted videos. */
async function isDriveDetached({ links }: State, folder: string, { files }: FileScan): Promise<boolean> {
  const paths = Object.keys(links);
  if (files.length > 0 || paths.length === 0) {
    return false;
  }
  for (const path of paths) {
    if (await exists(join(folder, LIBRARY_DIR_NAME, path))) {
      return false;
    }
  }

  return true;
}

function isKeyInside(key: string, path: string): boolean {
  const location = key.slice(key.indexOf(':') + 1);

  return location === path || location.startsWith(`${path}${sep}`) || location.startsWith(`${path}:`);
}

async function selectReadyFiles(
  state: State,
  files: VideoFile[],
  knownPaths: string[],
  signal: AbortSignal,
  report: (percent: number) => void,
): Promise<{ ready: VideoFile[]; skipped: Skipped[] }> {
  const known = new Set([...Object.values(state.links), ...knownPaths]);
  const ready = files.filter(({ path }) => known.has(path));
  const newFiles = files.filter(({ path }) => !known.has(path));
  const skipped: Skipped[] = [];
  let done = 0;

  await runParallel(newFiles, signal, async (file) => {
    const { path, relativePath, size, modifiedAt } = file;
    const version = `${size}:${modifiedAt}`;
    const isStable = isStableFile(file, unstableVersions.get(path));
    unstableVersions.set(path, version);
    if (!isStable) {
      skipped.push({ path, reason: 'waiting' });
    } else if (state.unreadable[relativePath] === version) {
      skipped.push({ path, reason: 'unreadable' });
    } else {
      const result = await probe(path);
      if (result === 'playable') {
        ready.push(file);
      } else {
        skipped.push({ path, reason: 'unreadable' });
      }
      if (result === 'unreadable') {
        state.unreadable[relativePath] = version;
      } else {
        delete state.unreadable[relativePath];
      }
    }

    done += 1;
    report(toPercent(done, newFiles.length));
  });

  return { ready, skipped };
}

/** Trusts the date, unless the clock of the file is ahead. */
function isStableFile({ size, modifiedAt }: VideoFile, previousVersion: string | undefined): boolean {
  const age = Date.now() - modifiedAt;

  return age < 0 ? previousVersion === `${size}:${modifiedAt}` : age >= STABLE_AFTER_MS;
}

/** Checks a video. After a timeout, waits longer before each new try. */
async function probe(path: string): Promise<ProbeResult> {
  const previous = timedOutProbes.get(path);
  if (previous && Date.now() < previous.nextAt) {
    return 'timeout';
  }

  const result = await runProbe(path);
  if (result === 'timeout') {
    const attempts = (previous?.attempts ?? 0) + 1;
    const minutes = PROBE_RETRY_MINUTES[Math.min(attempts, PROBE_RETRY_MINUTES.length) - 1]!;
    timedOutProbes.set(path, { attempts, nextAt: Date.now() + minutes * MINUTE_MS });
  } else {
    timedOutProbes.delete(path);
  }

  return result;
}

async function runProbe(path: string): Promise<ProbeResult> {
  const child = Bun.spawn(
    [RUNTIME.ffprobe, '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', path],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: PROBE_TIMEOUT_MS, windowsHide: true },
  );
  const startedAt = Date.now();
  const output = await new Response(child.stdout).text();
  const code = await child.exited;
  if (code === 0 && output.trim() !== '') {
    return 'playable';
  }

  return Date.now() - startedAt >= PROBE_TIMEOUT_MS ? 'timeout' : 'unreadable';
}

function toPercent(done: number, total: number): number {
  return Math.round((done / total) * 100);
}
