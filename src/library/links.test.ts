import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { exists } from '../files.ts';
import type { Decision, State } from '../state.ts';
import { loadState } from '../store.ts';
import { LIBRARY_DIR_NAME, listVideoFiles } from './files.ts';
import { adoptLinks, applyLinks, type LinkResult, planLinks, removeAllLinks, removeStaleLinks } from './links.ts';
import { groupUnits } from './match.ts';
import { parseVideos } from './parse.ts';
import { toNative } from './testVideos.ts';

const SHARED_MEMORY = '/dev/shm';
const CAN_LOCK_FOLDERS = process.platform !== 'win32' && process.getuid?.() !== 0;
const HEAT_FOLDER = 'Heat (1995) [tmdbid-949]';
const HEAT: Decision = { status: 'matched', match: { tmdbId: '949', name: 'Heat', year: 1995 }, isManual: false };

let folder: string;
let state: State;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'home-theater-links-'));
  state = await loadState(join(folder, 'missing.json'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const inLibrary = (...path: string[]) => join(folder, LIBRARY_DIR_NAME, ...path);

async function addFile(path: string, content = path): Promise<string> {
  const file = join(folder, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);

  return file;
}

async function sync(): Promise<LinkResult> {
  const { files } = await listVideoFiles(folder);
  await adoptLinks(state, folder, files);
  const planned = await planLinks(groupUnits(parseVideos(files, state)), state);

  return applyLinks(state, folder, planned);
}

async function listLibrary(): Promise<string[]> {
  const entries = await readdir(inLibrary(), { recursive: true, withFileTypes: true });

  return entries
    .filter((entry) => entry.isFile() && entry.name !== 'README.txt')
    .map((entry) => relative(inLibrary(), join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort();
}

describe('scan', () => {
  test('leaves out service folders and samples', async () => {
    await Promise.all(
      ['a/Heat.mkv', 'node_modules/x.mkv', '.trash/x.mkv', '$RECYCLE.BIN/x.mkv', 'VIDEO_TS/x.vob', 'sample.mkv'].map(
        (path) => addFile(path),
      ),
    );

    expect((await listVideoFiles(folder)).files.map(({ fileName }) => fileName)).toEqual(['Heat.mkv']);
  });

  test.if(CAN_LOCK_FOLDERS)('reports an unreadable folder and reads the rest', async () => {
    await addFile('open/Heat.mkv');
    await addFile('closed/Alien.mkv');
    await chmod(join(folder, 'closed'), 0);
    const { files, skipped } = await listVideoFiles(folder);
    await chmod(join(folder, 'closed'), 0o700);

    expect(files.map(({ fileName }) => fileName)).toEqual(['Heat.mkv']);
    expect(skipped).toEqual([{ path: join(folder, 'closed'), reason: 'access' }]);
  });

  test('throws if the root cannot be read', () => {
    expect(listVideoFiles(join(folder, 'missing'))).rejects.toThrow();
  });
});

describe('plan', () => {
  test('gives versions and subtitles their own names', async () => {
    await addFile('Heat.1995.1080p.mkv');
    await addFile('Heat.1995.720p.mkv');
    await addFile('Heat.1995.720p.ru.srt');
    state.decisions = { 'movie:Heat.1995.1080p.mkv': HEAT, 'movie:Heat.1995.720p.mkv': HEAT };
    await sync();

    expect(await listLibrary()).toEqual([
      `Movies/${HEAT_FOLDER}/${HEAT_FOLDER} - 720p.mkv`,
      `Movies/${HEAT_FOLDER}/${HEAT_FOLDER} - 720p.ru.srt`,
      `Movies/${HEAT_FOLDER}/${HEAT_FOLDER}.mkv`,
    ]);
  });

  test('numbers the parts and locks the first one', async () => {
    await addFile('Heat cd2.avi');
    await addFile('Heat cd1.avi');
    state.decisions = { 'movie:Heat cd1.avi': HEAT };
    await sync();
    expect(await listLibrary()).toEqual([
      `Movies/${HEAT_FOLDER}/${HEAT_FOLDER}-part1.avi`,
      `Movies/${HEAT_FOLDER}/${HEAT_FOLDER}-part2.avi`,
    ]);

    state.decisions = { 'movie:Heat cd1.avi': { status: 'filled', isManual: true } };
    await sync();
    const names = await listLibrary();
    expect(names).toHaveLength(3);
    expect(names.filter((name) => name.endsWith('-part1.nfo'))).toHaveLength(1);
  });

  test('keeps the paths of v0.1.0 for unmatched parts and filled videos', async () => {
    const part = await addFile('Heat cd1.avi');
    await addFile('Heat cd2.avi');
    const film = await addFile('Alien (1979)/video.mkv');
    state.links = {
      [join('Other', 'Heat cd1.avi')]: part,
      [join('Other', 'Heat cd2.avi')]: join(folder, 'Heat cd2.avi'),
      [join('Movies', 'video abc', 'video abc.mkv')]: film,
    };
    state.decisions = { [toNative('movie:Alien (1979)/video.mkv')]: { status: 'filled', isManual: true } };
    await sync();

    expect(await listLibrary()).toEqual([
      'Movies/video abc/video abc.mkv',
      'Movies/video abc/video abc.nfo',
      'Other/Heat cd1.avi',
      'Other/Heat cd2.avi',
    ]);
  });
});

describe('links', () => {
  test('leaves a foreign file and places the rest', async () => {
    const heat = await addFile('Heat.mkv');
    await addFile('Alien.mkv');
    await addFile(join(LIBRARY_DIR_NAME, 'Other', 'Heat.mkv'), 'foreign');

    expect((await sync()).skipped).toEqual([{ path: heat, reason: 'exists' }]);
    expect(await readFile(inLibrary('Other', 'Heat.mkv'), 'utf8')).toBe('foreign');
    expect(await exists(inLibrary('Other', 'Alien.mkv'))).toBe(true);
    expect(state.links[join('Other', 'Heat.mkv')]).toBeUndefined();
  });

  test('takes over own links after the state was lost', async () => {
    const heat = await addFile('Heat.mkv');
    await mkdir(inLibrary('Movies', 'Old'), { recursive: true });
    await mkdir(inLibrary('Other'), { recursive: true });
    await link(heat, inLibrary('Movies', 'Old', 'Old.mkv'));
    await link(heat, inLibrary('Other', 'Heat.mkv'));
    await sync();

    expect(await listLibrary()).toEqual(['Other/Heat.mkv']);
    expect(state.links[join('Other', 'Heat.mkv')]).toBe(heat);
  });

  test('links a replaced source again', async () => {
    const heat = await addFile('Heat.mkv', 'old');
    await sync();
    await unlink(heat);
    await addFile('Heat.mkv', 'new');
    await sync();

    expect(await readFile(inLibrary('Other', 'Heat.mkv'), 'utf8')).toBe('new');
  });

  test('removes the link of a deleted source with its empty folder', async () => {
    const heat = await addFile('Heat.mkv');
    await addFile('Alien.mkv');
    state.decisions = { 'movie:Heat.mkv': HEAT };
    await sync();
    await unlink(heat);
    await sync();

    expect(await listLibrary()).toEqual(['Other/Alien.mkv']);
    expect(await readdir(inLibrary('Movies'))).toEqual(['README.txt']);
  });

  test('keeps the old link if the new place is taken', async () => {
    await addFile('Heat.mkv');
    await sync();
    state.decisions = { 'movie:Heat.mkv': HEAT };
    await addFile(join(LIBRARY_DIR_NAME, 'Movies', HEAT_FOLDER, `${HEAT_FOLDER}.mkv`), 'foreign');
    await sync();

    expect(await exists(inLibrary('Other', 'Heat.mkv'))).toBe(true);
  });

  test.if(existsSync(SHARED_MEMORY))('reports a file on another drive and places the rest', async () => {
    const other = await mkdtemp(join(SHARED_MEMORY, 'home-theater-'));
    if ((await stat(other)).dev === (await stat(folder)).dev) {
      return;
    }
    const heat = await addFile('Heat.mkv');
    const alien = join(other, 'Alien.mkv');
    await writeFile(alien, 'alien');
    const planned = new Map([[join('Other', 'Alien.mkv'), alien], [join('Other', 'Heat.mkv'), heat]]);
    const { skipped } = await applyLinks(state, folder, planned);
    await rm(other, { recursive: true });

    expect(skipped).toEqual([{ path: alien, reason: 'link' }]);
    expect(await listLibrary()).toEqual(['Other/Heat.mkv']);
  });

  test.if(CAN_LOCK_FOLDERS)('remembers links that it could not remove', async () => {
    const heat = await addFile('Heat.mkv');
    await sync();
    await chmod(inLibrary('Other'), 0o500);
    await removeAllLinks(state, folder);
    expect(state.links).toEqual({});
    expect(state.staleLinks.sort()).toEqual(['Heat.mkv', 'README.txt'].map((name) => inLibrary('Other', name)));

    await removeStaleLinks(state, '/another');
    expect(state.staleLinks).toHaveLength(2);

    await chmod(inLibrary('Other'), 0o700);
    await removeStaleLinks(state, '/another');
    expect(state.staleLinks).toEqual([]);
    expect(await listLibrary()).toEqual([]);
    expect(await exists(heat)).toBe(true);
  });
});
