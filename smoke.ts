import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { OUTPUT_FILE } from './build.ts';
import type { AppStatus, ConfigureResult } from './src/app.ts';
import { callJellyfin, signIn, VIEWER_NAME } from './src/jellyfin/client.ts';

const HOST = '127.0.0.1';
const FIRST_PORT = 8231;
const LAST_PORT = 8240;
const POLL_MS = 100;
const START_TIMEOUT_MS = 30_000;
const SETUP_TIMEOUT_MS = 8 * 60_000;
const SYNC_TIMEOUT_MS = 90_000;
const STOP_TIMEOUT_MS = 60_000;
const VIDEO_NAMES = ['Проверка связи (2001).mkv', 'Second test video (2002).mkv'] as const;
const VIDEO_OPTIONS = ['-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10', '-c:v', 'libx264'];

type RunningApp = { process: Bun.Subprocess; phases: Set<string> };

const executable = resolve(process.argv[2] ?? OUTPUT_FILE);
const root = await realpath(await mkdtemp(join(tmpdir(), 'home-theater-smoke-')));
const data = join(root, 'data');
const media = join(root, 'Фильмы и видео');
const stateFile = join(data, 'state.json');
const [controlPort, libraryPort] = await findFreePorts();
const controlUrl = `http://${HOST}:${controlPort}`;

process.env.HOME_THEATER_DATA = data;
process.env.HOME_THEATER_PORT = String(controlPort);
process.env.HOME_THEATER_STABLE_MS = '0';
process.env.HOME_THEATER_SYNC_MS = '1000';

/** Loaded after the variables above, because the paths depend on them. */
const { RUNTIME } = await import('./src/runtime/manifest.ts');
const { isVideoName, LIBRARY_DIR_NAME } = await import('./src/library/files.ts');

let app: RunningApp | null = null;

async function findFreePorts(): Promise<[number, number]> {
  const ports: number[] = [];
  for (let port = FIRST_PORT; port <= LAST_PORT && ports.length < 2; port += 1) {
    if (await isPortFree(port)) {
      ports.push(port);
    }
  }
  const [first, second] = ports;
  if (!first || !second) {
    throw new Error(`Two free ports are needed from ${FIRST_PORT} to ${LAST_PORT}`);
  }

  return [first, second];
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = createServer();
    probe.once('error', () => done(false));
    probe.listen(port, '0.0.0.0', () => probe.close(() => done(true)));
  });
}

function check(isValid: boolean, message: string): void {
  if (!isValid) {
    throw new Error(message);
  }
}

async function waitFor(name: string, timeoutMs: number, isDone: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await isDone())) {
    check(Date.now() < deadline, `No result in ${timeoutMs / 1000} seconds: ${name}`);
    await Bun.sleep(POLL_MS);
  }
}

async function step(name: string, action: () => Promise<void>): Promise<void> {
  const startedAt = Date.now();
  await action();
  console.log(`ok   ${name} (${((Date.now() - startedAt) / 1000).toFixed(1)} s)`);
}

async function getStatus(): Promise<AppStatus | null> {
  return fetch(`${controlUrl}/api/status`).then(
    async (response) => (await response.json()) as AppStatus,
    () => null,
  );
}

async function post<Result>(path: string, body: unknown): Promise<Result> {
  const response = await fetch(`${controlUrl}${path}`, {
    method: 'POST',
    headers: { Origin: controlUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  check(response.ok, `${path}: HTTP ${response.status}`);

  return (await response.json()) as Result;
}

async function startApp(): Promise<RunningApp> {
  const child = Bun.spawn([executable, '--no-browser'], {
    cwd: root,
    env: process.env,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  app = { process: child, phases: new Set() };
  await waitFor('control page', START_TIMEOUT_MS, async () => {
    check(child.exitCode === null, `The app stopped with code ${child.exitCode}`);

    return (await getStatus()) !== null;
  });

  return app;
}

async function waitUntilReady({ process: child, phases }: RunningApp): Promise<void> {
  await waitFor('ready library', SETUP_TIMEOUT_MS, async () => {
    check(child.exitCode === null, `The app stopped with code ${child.exitCode}`);
    const status = await getStatus();
    if (status) {
      phases.add(status.phase);
    }
    check(status?.phase !== 'failed', `Setup failed: ${status?.failure?.reason}: ${status?.failure?.details}`);

    return status?.phase === 'ready';
  });
  check((await readState()).port === libraryPort, 'The library uses another port');
}

async function stopApp({ process: child }: RunningApp): Promise<void> {
  await post('/api/stop', {});
  await waitFor('exit', STOP_TIMEOUT_MS, async () => child.exitCode !== null);
  app = null;
  check(child.exitCode === 0, `The app stopped with code ${child.exitCode}`);
  for (const port of [controlPort, libraryPort]) {
    check(await isPortFree(port), `Port ${port} is still in use`);
  }
}

async function readState(): Promise<{ port: number; folder: string | null; adminPassword: string }> {
  return JSON.parse(await readFile(stateFile, 'utf8'));
}

async function makeVideo(name: string): Promise<void> {
  const draft = join(root, 'draft.mkv');
  const child = Bun.spawn([RUNTIME.ffmpeg, '-v', 'error', '-y', ...VIDEO_OPTIONS, draft], {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'inherit',
  });
  check((await child.exited) === 0, 'ffmpeg cannot make a video');
  await rename(draft, join(media, name));
}

async function countLinks(): Promise<number> {
  const names = await readdir(join(media, LIBRARY_DIR_NAME), { recursive: true });

  return names.filter(isVideoName).length;
}

/** Counts the videos that the viewer account sees in Jellyfin. */
async function countItems(): Promise<number> {
  const session = await signIn(`http://${HOST}:${libraryPort}`, VIEWER_NAME, '');
  const query = new URLSearchParams({ recursive: 'true', includeItemTypes: 'Movie,Video' });
  const { Items } = await callJellyfin<{ Items: unknown[] }>(session, 'GET', `/Items?${query}`);
  await callJellyfin(session, 'POST', '/Sessions/Logout');

  return Items.length;
}

async function waitForVideos(count: number): Promise<void> {
  await waitFor(`${count} links`, SYNC_TIMEOUT_MS, async () => (await countLinks()) === count);
  await waitFor(`${count} library items`, SYNC_TIMEOUT_MS, async () => (await countItems()) === count);
}

async function run(): Promise<void> {
  const [removedName, keptName] = VIDEO_NAMES;
  await mkdir(data);
  await mkdir(media);
  await writeFile(stateFile, JSON.stringify({ port: libraryPort }));

  let current = await startApp();
  await step('setup, download, unpacking, server start', async () => {
    check((await getStatus())?.phase === 'setup', 'A new installation must ask for a folder');
    const { error, isStarted } = await post<ConfigureResult>('/api/configure', {
      folder: media,
      language: 'ru',
      isConfirmed: true,
    });
    check(isStarted, `The folder was not accepted: ${error}`);
    await waitUntilReady(current);
    for (const phase of ['installing', 'unpacking', 'starting']) {
      check(current.phases.has(phase), `The phase was not reported: ${phase}`);
    }
  });

  await step('library items', async () => {
    await makeVideo(removedName);
    await makeVideo(keptName);
    await waitForVideos(2);
  });
  const keptVideo = await readFile(join(media, keptName));

  await step('link removal', async () => {
    await rm(join(media, removedName));
    await waitForVideos(1);
  });

  const saved = await readState();
  const checkSameState = async () => {
    const state = await readState();
    check(state.folder === media, 'The media folder was lost');
    check(state.adminPassword === saved.adminPassword, 'The admin password was replaced');
  };

  await step('restart', async () => {
    await stopApp(current);
    current = await startApp();
    await waitUntilReady(current);
    check(!current.phases.has('installing'), 'The restart downloaded the server again');
    await checkSameState();
    await waitForVideos(1);
  });

  await step('damaged state.json', async () => {
    await stopApp(current);
    await writeFile(stateFile, Buffer.alloc((await readFile(stateFile)).length));
    current = await startApp();
    await waitUntilReady(current);
    await checkSameState();
    check((await readdir(data)).includes('state.json.damaged'), 'The damaged file was not kept');
    await waitForVideos(1);
  });

  await step('stop', async () => {
    await stopApp(current);
    check((await readFile(join(media, keptName))).equals(keptVideo), 'The source video was changed');
  });
}

/** Turns the app off through its page, so that Jellyfin stops too. */
async function stopAfterFailure({ process: child }: RunningApp): Promise<void> {
  await post('/api/stop', {}).catch(() => undefined);
  const isStopped = await Promise.race([
    child.exited.then(() => true),
    Bun.sleep(STOP_TIMEOUT_MS).then(() => false),
  ]);
  if (!isStopped) {
    child.kill();
    await child.exited;
  }
}

function readLog(): string {
  try {
    return readFileSync(join(data, 'home-theater.log'), 'utf8');
  } catch {
    return 'No log file';
  }
}

console.log(`Files of this run: ${root}`);
try {
  await run();
} catch (error) {
  console.error(`FAIL ${(error as Error).message}`);
  console.error(`Status: ${JSON.stringify(await getStatus())}`);
  if (app) {
    await stopAfterFailure(app);
  }
  console.error(readLog());
  process.exitCode = 1;
}
