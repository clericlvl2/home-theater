import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { version } from '../package.json';
import { loadState, saveState } from './store.ts';

const WATCHED = {
  isPlayed: true,
  playCount: 1,
  positionTicks: 0,
  lastPlayedAt: '2026-01-01T00:00:00Z',
  isFavorite: false,
  isSeriesFavorite: false,
};
/** Neither Windows nor root honours the mode of a folder. */
const CAN_LOCK_FOLDERS = process.platform !== 'win32' && process.getuid?.() !== 0;
const STALE_LINK = '/media/_HomeTheater/Other/Heat.mkv';
const ZEROS = '\0'.repeat(100);

let directory: string;
let file: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'home-theater-state-'));
  file = join(directory, 'state.json');
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;

describe('save', () => {
  test('keeps the previous content and the version', async () => {
    const state = await loadState(file);
    await saveState({ ...state, folder: '/first' }, file);
    await saveState({ ...state, folder: '/second' }, file);

    expect(await readJson(file)).toMatchObject({ folder: '/second', appVersion: version });
    expect(await readJson(`${file}.bak`)).toMatchObject({ folder: '/first' });
    expect((await readdir(directory)).sort()).toEqual(['state.json', 'state.json.bak']);
  });

  test.if(CAN_LOCK_FOLDERS)('waits while a file is locked', async () => {
    const state = await loadState(file);
    await saveState(state, file);
    await writeFile(`${file}.new`, '');
    await chmod(directory, 0o500);
    setTimeout(() => void chmod(directory, 0o700), 200);
    await saveState({ ...state, folder: '/media' }, file);

    expect(await readJson(file)).toMatchObject({ folder: '/media' });
  });

  test('writes nothing without changes', async () => {
    const state = await loadState(file);
    await saveState(state, file);
    const { ino } = await stat(file);
    await saveState(await loadState(file), file);

    expect((await stat(file)).ino).toBe(ino);
    expect(await readdir(directory)).toEqual(['state.json']);
  });
});

describe('recovery', () => {
  test.each(['.new', '.bak'])('takes a valid %s file instead of zeros', async (suffix) => {
    await writeFile(file, ZEROS);
    await writeFile(`${file}${suffix}`, JSON.stringify({ folder: '/media' }));

    expect((await loadState(file)).folder).toBe('/media');
    expect(await readJson(file)).toMatchObject({ folder: '/media' });
    expect(await readFile(`${file}.damaged`, 'utf8')).toBe(ZEROS);
  });

  test('starts with defaults if every file is damaged', async () => {
    await writeFile(file, ZEROS);
    await writeFile(`${file}.bak`, '[]');

    expect((await loadState(file)).folder).toBeNull();
    expect((await readdir(directory)).sort()).toEqual(['state.json.bak.damaged', 'state.json.damaged']);
  });

  test('finds the copy if the process stopped between two renames', async () => {
    await saveState({ ...(await loadState(file)), folder: '/media' }, file);
    await writeFile(`${file}.bak`, await readFile(file));
    await unlink(file);

    expect((await loadState(file)).folder).toBe('/media');
  });
});

test('drops only damaged fields and entries', async () => {
  const match = { tmdbId: '1', name: 'Heat', year: 1995 };
  await writeFile(
    file,
    JSON.stringify({
      folder: '/media',
      port: 'none',
      unknown: 1,
      decisions: {
        good: { status: 'matched', match, isManual: true },
        filled: { status: 'filled', isManual: true },
        bad: { status: 'matched', match: { name: 'Heat' }, isManual: true },
      },
      edits: { good: { title: 'Mine', year: null }, bad: { genres: 'one' } },
      history: { good: WATCHED, bad: { ...WATCHED, playCount: '1' } },
      staleLinks: [STALE_LINK, 'Other/Heat.mkv', '/media/Heat.mkv', '/media/_HomeTheater', `${STALE_LINK}/../../../x`],
      links: { 'Other/Heat.mkv': '/media/Heat.mkv', '../Heat.mkv': '/media/Heat.mkv', bad: 1 },
    }),
  );
  const state = await loadState(file);

  expect(state).toMatchObject({ folder: '/media', port: 8096, namingRules: 1, appVersion: null, libraries: [] });
  expect(Object.keys(state.decisions)).toEqual(['good', 'filled']);
  expect(state.edits).toEqual({ good: { title: 'Mine', year: null } });
  expect(state.staleLinks).toEqual([STALE_LINK]);
  expect(state.history).toEqual({ good: WATCHED });
  expect(state.links).toEqual({ 'Other/Heat.mkv': '/media/Heat.mkv' });
  expect(state).not.toHaveProperty('unknown');
});
