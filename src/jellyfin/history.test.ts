import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { LIBRARY_DIR_NAME } from '../library/files.ts';
import type { State, WatchData } from '../state.ts';
import { loadState } from '../store.ts';
import { mergeWatchData } from '../watchData.ts';
import { keepHistory, writeHistory } from './history.ts';
import { TestServer } from './testServer.ts';

function createWatchData(changes: Partial<WatchData> = {}): WatchData {
  return {
    isPlayed: false,
    playCount: 0,
    positionTicks: 0,
    lastPlayedAt: null,
    isFavorite: false,
    isSeriesFavorite: false,
    ...changes,
  };
}

const EARLY = createWatchData({ isPlayed: true, playCount: 2, lastPlayedAt: '2026-01-01T00:00:00.0000000Z' });
const LATE = createWatchData({ positionTicks: 500, lastPlayedAt: '2026-02-01T00:00:00.0000000Z' });
const UNDATED = createWatchData({ isPlayed: true, playCount: 1 });

describe('merge', () => {
  test.each([
    ['takes the kept data for a new item', EARLY, createWatchData(), EARLY],
    ['leaves the item if nothing was kept', createWatchData(), EARLY, EARLY],
    ['takes later kept data', LATE, EARLY, LATE],
    ['leaves an item that was played later', EARLY, LATE, LATE],
    ['prefers dated data of the item', UNDATED, EARLY, EARLY],
    ['takes kept data if the item has no date', EARLY, UNDATED, EARLY],
  ])('%s', (_, kept, current, expected) => {
    expect(mergeWatchData(kept, current)).toEqual(expected);
  });

  test('keeps favourites of both sides', () => {
    const favorite = createWatchData({ isFavorite: true });

    expect(mergeWatchData(favorite, LATE)).toEqual({ ...LATE, isFavorite: true });
    expect(mergeWatchData(LATE, favorite)).toEqual({ ...LATE, isFavorite: true });
  });
});

describe('requests', () => {
  let folder: string;
  let state: State;
  let server: TestServer;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'home-theater-history-'));
    state = await loadState(join(folder, 'state.json'));
    server = new TestServer();
    server.libraries = [{ Name: 'All', Locations: [join(folder, LIBRARY_DIR_NAME)] }];
  });

  afterEach(async () => {
    server.close();
    await rm(folder, { recursive: true, force: true });
  });

  async function addLink(path: string, source: string): Promise<void> {
    const file = join(folder, LIBRARY_DIR_NAME, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '');
    state.links[path] = join(folder, source);
    server.scan();
  }

  test('reads the data of videos that will move, by relative path', async () => {
    const path = join('Other', 'Heat.mkv');
    await addLink(path, 'Heat.mkv');
    Object.assign(server.getItem('Heat')!.UserData, { Played: true, PlayCount: 2 });
    await keepHistory(server.session, state, folder, [[path, join(folder, 'Heat.mkv')]]);

    expect(state.history).toEqual({ 'Heat.mkv': { ...UNDATED, playCount: 2 } });
  });

  test('waits for the scan, then writes and forgets', async () => {
    state.history = { 'Heat.mkv': EARLY };
    await writeHistory(server.session, state, folder, []);
    expect(state.history).toEqual({ 'Heat.mkv': EARLY });

    await addLink(join('Other', 'Heat.mkv'), 'Heat.mkv');
    await writeHistory(server.session, state, folder, []);
    expect(server.getItem('Heat')!.UserData).toMatchObject({ Played: true, PlayCount: 2 });
    expect(state.history).toEqual({});
  });

  test('writes the rest if one entry fails', async () => {
    await addLink(join('Other', 'Alien.mkv'), 'Alien.mkv');
    await addLink(join('Other', 'Heat.mkv'), 'Heat.mkv');
    server.failingItems.add(server.getItem('Alien')!.Id);
    state.history = { 'Alien.mkv': EARLY, 'Heat.mkv': EARLY };
    await writeHistory(server.session, state, folder, []);

    expect(state.history).toEqual({ 'Alien.mkv': EARLY });
    expect(server.getItem('Heat')!.UserData.Played).toBe(true);
  });
});
