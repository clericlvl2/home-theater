import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { addLibraries } from '../jellyfin/libraries.ts';
import { TestServer } from '../jellyfin/testServer.ts';
import { type Decision, PATHS, type State } from '../state.ts';
import { loadState } from '../store.ts';
import { isVideoName, LIBRARY_DIR_NAME } from './files.ts';
import { leaveFolder } from './folder.ts';
import { syncLibrary, type SyncResult } from './sync.ts';
import { toNative } from './testVideos.ts';

const CAN_LOCK_FOLDERS = process.platform !== 'win32' && process.getuid?.() !== 0;
const WATCHED = { Played: true, PlayCount: 3, PlaybackPositionTicks: 5, LastPlayedDate: '2026-01-01T00:00:00Z', IsFavorite: true };
const OLD_DATE = new Date('2025-01-01');

let base: string;
let folder: string;
let state: State;
let server: TestServer;
let knownFiles: string[];

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'home-theater-sync-'));
  folder = join(base, 'media');
  await mkdir(folder);
  state = { ...(await loadState(join(base, 'state.json'))), folder, language: 'en' };
  server = new TestServer();
  knownFiles = [];
});

afterEach(async () => {
  server.close();
  await rm(base, { recursive: true, force: true });
});

async function addFile(path: string): Promise<void> {
  const file = join(folder, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, path);
  await utimes(file, OLD_DATE, OLD_DATE);
  knownFiles.push(file);
}

async function move(from: string, to: string): Promise<void> {
  await mkdir(dirname(join(folder, to)), { recursive: true });
  await rename(join(folder, from), join(folder, to));
}

/** Passes added files as known ones, because tests have no ffprobe. */
async function sync(knownPaths = knownFiles): Promise<SyncResult> {
  const result = await syncLibrary(state, folder, server.session, {
    signal: new AbortController().signal,
    knownPaths,
    mustRefresh: false,
    report: () => undefined,
  });
  knownFiles = result.units.flatMap(({ videos }) => videos.map(({ file }) => file.path));

  return result;
}

async function syncAndScan(): Promise<SyncResult> {
  await addLibraries(state, folder, server.session);
  await sync();
  server.scan();

  return sync();
}

async function changeFolder(next: string, isDirectFolder = false): Promise<void> {
  await leaveFolder(state, folder, server.session);
  folder = next;
  Object.assign(state, { folder, isDirectFolder });
}

async function listLinks(): Promise<string[]> {
  const entries = await readdir(join(folder, LIBRARY_DIR_NAME), { recursive: true });

  return entries.filter(isVideoName).map((path) => path.replaceAll('\\', '/')).sort();
}

function createMatch(name: string, isManual = true): Decision {
  return { status: 'matched', match: { tmdbId: '7', name, year: 2000 }, isManual };
}

const getKeys = ({ units }: SyncResult) => units.map(({ key }) => key);

describe('moved files', () => {
  test('keep the match, the edits and the link', async () => {
    await addFile('Heat.mkv');
    state.decisions['movie:Heat.mkv'] = createMatch('Heat', false);
    state.edits['movie:Heat.mkv'] = { title: 'Mine' };
    await syncAndScan();
    const links = await listLinks();
    await move('Heat.mkv', 'Best/Film 1995.mkv');
    await sync();

    const key = toNative('movie:Best/Film 1995.mkv');
    expect(state.decisions).toEqual({ [key]: createMatch('Heat', false) });
    expect(state.edits).toEqual({ [key]: { title: 'Mine' } });
    expect(await listLinks()).toEqual(links);
  });

  test('keep the watch data without a match', async () => {
    await addFile('Heat.mkv');
    await syncAndScan();
    Object.assign(server.getItem('Heat')!.UserData, WATCHED);
    await move('Heat.mkv', 'Film.mkv');
    await syncAndScan();

    expect(server.getItem('Film')!.UserData).toMatchObject(WATCHED);
    expect(state.history).toEqual({});
  });

  test('keep the match of a series, also for the episodes that stay', async () => {
    await addFile('Dark/Dark S01E01.mkv');
    await addFile('Dark/Dark S02E01.mkv');
    state.decisions[toNative('series:Dark:dark')] = createMatch('Dark');
    await syncAndScan();
    await move('Dark/Dark S02E01.mkv', 'Dark/Season 2/Dark S02E01.mkv');
    await sync();

    expect(state.decisions[toNative('series:Dark:dark')]).toEqual(createMatch('Dark'));
    expect(state.decisions[toNative('series:Dark/Season 2:dark')]).toEqual(createMatch('Dark'));
  });

  test('do not mix two films that exchange names', async () => {
    await addFile('A.mkv');
    await addFile('B.mkv');
    state.decisions = { 'movie:A.mkv': createMatch('First'), 'movie:B.mkv': createMatch('Second') };
    await syncAndScan();
    await move('B.mkv', 'C.mkv');
    await move('A.mkv', 'D.mkv');
    await sync();

    expect(state.decisions).toEqual({ 'movie:D.mkv': createMatch('First'), 'movie:C.mkv': createMatch('Second') });
  });
});

describe('missing files', () => {
  test('removes the link of the last video', async () => {
    await addFile('Heat.mkv');
    await syncAndScan();
    await unlink(join(folder, 'Heat.mkv'));
    const { isEmpty } = await sync();

    expect(isEmpty).toBe(true);
    expect(await listLinks()).toEqual([]);
  });

  test('keeps everything while the drive is detached', async () => {
    await addFile('Heat.mkv');
    await syncAndScan();
    const { links } = structuredClone(state);
    await rename(folder, join(base, 'drive'));
    await mkdir(folder);
    const { isEmpty } = await sync();

    expect(isEmpty).toBe(true);
    expect(state.links).toEqual(links);
    expect(state.orphans).toEqual({});
    expect(await readdir(folder)).toEqual([]);
  });

  test.if(CAN_LOCK_FOLDERS)('holds the videos of an unreadable folder', async () => {
    await addFile('Heat.mkv');
    await addFile('Closed/Naruto E01.mkv');
    await addFile('Closed/Naruto E02.mkv');
    const before = getKeys(await syncAndScan());
    const links = await listLinks();
    await chmod(join(folder, 'Closed'), 0);
    const after = getKeys(await sync());
    await chmod(join(folder, 'Closed'), 0o700);

    expect(after).toEqual(before);
    expect(await listLinks()).toEqual(links);
  });

  test('counts an unreadable episode after a restart in direct mode', async () => {
    state.isDirectFolder = true;
    await addFile('Naruto E01.mkv');
    await addFile('Naruto E02.mkv');
    state.unreadable['Naruto E02.mkv'] = `${'Naruto E02.mkv'.length}:${OLD_DATE.getTime()}`;
    const { units } = await sync([join(folder, 'Naruto E01.mkv')]);

    expect(units.map(({ kind, videos }) => [kind, videos.length])).toEqual([['series', 1]]);
  });
});

test('trusts a date in the future after two equal scans', async () => {
  await addFile('Heat.mkv');
  const later = new Date(Date.now() + 3_600_000);
  await utimes(join(folder, 'Heat.mkv'), later, later);
  state.unreadable['Heat.mkv'] = `${'Heat.mkv'.length}:${later.getTime()}`;

  expect((await sync([])).skipped).toEqual([{ path: 'Heat.mkv', reason: 'waiting' }]);
  expect((await sync([])).skipped).toEqual([{ path: 'Heat.mkv', reason: 'unreadable' }]);
});

test('retries old links in direct mode', async () => {
  state.isDirectFolder = true;
  const old = join(base, 'old', LIBRARY_DIR_NAME, 'Other', 'Heat.mkv');
  await mkdir(dirname(old), { recursive: true });
  await writeFile(old, '');
  state.staleLinks = [old];
  await sync();

  expect(state.staleLinks).toEqual([]);
  expect(await readdir(join(base, 'old', LIBRARY_DIR_NAME, 'Other'))).toEqual([]);
});

describe('folder change', () => {
  async function watchHeat(): Promise<void> {
    await addFile('Films/Heat.mkv');
    state.decisions[toNative('movie:Films/Heat.mkv')] = createMatch('Other name');
    state.edits[toNative('movie:Films/Heat.mkv')] = { title: 'Mine' };
    await addFile('Alien.mkv');
    await syncAndScan();
    Object.assign(server.getItem('Alien')!.UserData, WATCHED);
    Object.assign(server.getItem('Other name')!.UserData, WATCHED);
  }

  function expectNothingLost(): void {
    expect(state.decisions[toNative('movie:Films/Heat.mkv')]).toEqual(createMatch('Other name'));
    expect(state.edits[toNative('movie:Films/Heat.mkv')]).toEqual({ title: 'Mine' });
    expect(server.getItem('Alien')!.UserData).toMatchObject(WATCHED);
    expect(state.history).toEqual({});
  }

  test('to a new name of the same folder loses nothing', async () => {
    await watchHeat();
    const renamed = join(base, 'renamed');
    await rename(folder, renamed);
    await changeFolder(renamed);
    await syncAndScan();

    expectNothingLost();
    expect(server.getItem('Other name')!.UserData).toMatchObject(WATCHED);
    expect(server.libraries.flatMap(({ Locations }) => Locations.map((path) => relative(renamed, path)))).toEqual(
      ['Movies', 'Shows', 'Other'].map((name) => join(LIBRARY_DIR_NAME, name)),
    );
  });

  test('to a wrong folder and back loses nothing', async () => {
    await watchHeat();
    const right = folder;
    const wrong = join(base, 'wrong');
    await mkdir(wrong);
    await changeFolder(wrong);
    await addFile('Bambi.mkv');
    await syncAndScan();
    await changeFolder(right);
    knownFiles = [join(right, 'Films', 'Heat.mkv'), join(right, 'Alien.mkv')];
    await syncAndScan();

    expectNothingLost();
    expect(server.getItem('Other name')!.UserData).toMatchObject(WATCHED);
  });

  test('from direct mode keeps the watch data', async () => {
    state.isDirectFolder = true;
    await addFile('Alien.mkv');
    await syncAndScan();
    Object.assign(server.getItem('Alien')!.UserData, WATCHED);
    await changeFolder(folder);
    knownFiles = [join(folder, 'Alien.mkv')];
    await syncAndScan();

    expect(server.items.map(({ Path }) => relative(folder, Path))).toEqual([join(LIBRARY_DIR_NAME, 'Other', 'Alien.mkv')]);
    expect(server.getItem('Alien')!.UserData).toMatchObject(WATCHED);
  });

  test('saves the state before the first library is deleted', async () => {
    await watchHeat();
    state.completedSteps = ['libraries'];
    let saved: Promise<State> | null = null;
    server.onRequest = (request) => {
      if (request.startsWith('DELETE') && !saved) {
        saved = Bun.file(PATHS.state).json() as Promise<State>;
      }
    };
    await changeFolder(folder);

    const { completedSteps, history } = await saved!;
    expect(completedSteps).toEqual([]);
    expect(Object.keys(history)).toHaveLength(2);
  });

  test('adds a library that is missing in Jellyfin', async () => {
    await addLibraries(state, folder, server.session);
    server.libraries = server.libraries.filter(({ Name }) => Name !== 'Shows');
    await addLibraries(state, folder, server.session);

    expect(server.libraries.map(({ Name }) => Name).sort()).toEqual(['Movies', 'Other', 'Shows']);
  });
});
