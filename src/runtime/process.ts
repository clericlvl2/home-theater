import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';

import { callJellyfin, type Session } from '../jellyfin/client.ts';
import { IS_WINDOWS, PATHS, saveState, type State } from '../state.ts';
import { RUNTIME } from './manifest.ts';

const START_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 20_000;
const POLL_MS = 300;
const READY_HEALTH = 'Healthy';
const LAST_PORT_OFFSET = 50;

export type Server = { baseUrl: string; process: Bun.Subprocess };

/** Starts Jellyfin and waits until it reports itself healthy. */
export async function startServer(state: State): Promise<Server> {
  await stopLeftover(state);
  state.port = await findFreePort(state.port);
  await writeNetworkPort(state.port);

  const child = Bun.spawn(
    [
      RUNTIME.server,
      '--datadir', PATHS.serverData,
      '--configdir', PATHS.serverConfig,
      '--cachedir', PATHS.serverCache,
      '--logdir', PATHS.serverLog,
      '--ffmpeg', RUNTIME.ffmpeg,
    ],
    { cwd: dirname(RUNTIME.server), stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true },
  );
  state.serverPid = child.pid;
  await saveState(state);

  const baseUrl = `http://127.0.0.1:${state.port}`;
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Jellyfin stopped with code ${child.exitCode}; see ${PATHS.serverLog}`);
    }
    const health = await fetch(`${baseUrl}/health`).then(
      (response) => response.text(),
      () => '',
    );
    if (health === READY_HEALTH) {
      return { baseUrl, process: child };
    }
    await Bun.sleep(POLL_MS);
  }

  child.kill();
  throw new Error(`Jellyfin did not answer in ${START_TIMEOUT_MS / 1000} seconds`);
}

/** Stops Jellyfin through its API and kills it when it does not exit in time. */
export async function stopServer(state: State, server: Server, session: Session | null): Promise<void> {
  if (session?.token) {
    await callJellyfin(session, 'POST', '/System/Shutdown').catch(() => server.process.kill());
  } else {
    server.process.kill();
  }

  const isStopped = await Promise.race([
    server.process.exited.then(() => true),
    Bun.sleep(STOP_TIMEOUT_MS).then(() => false),
  ]);
  if (!isStopped) {
    server.process.kill('SIGKILL');
    await server.process.exited;
  }

  state.serverPid = null;
  await saveState(state);
}

async function stopLeftover(state: State): Promise<void> {
  if (state.serverPid === null || !(await isOwnServer(state.serverPid))) {
    return;
  }

  process.kill(state.serverPid);
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  while (Date.now() < deadline && (await isOwnServer(state.serverPid))) {
    await Bun.sleep(POLL_MS);
  }
}

async function isOwnServer(pid: number): Promise<boolean> {
  if (IS_WINDOWS) {
    const query = `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`;
    const output = await Bun.$`powershell -NoProfile -Command ${query}`.quiet().nothrow().text();

    return output.trim().toLowerCase() === RUNTIME.server.toLowerCase();
  }

  const commandLine = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');

  return commandLine.split('\0')[0] === RUNTIME.server;
}

async function findFreePort(preferred: number): Promise<number> {
  for (let port = preferred; port <= preferred + LAST_PORT_OFFSET; port += 1) {
    if (await isPortFree(port)) {
      return port;
    }
  }

  throw new Error(`No free port from ${preferred} to ${preferred + LAST_PORT_OFFSET}`);
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '0.0.0.0', () => probe.close(() => resolve(true)));
  });
}

async function writeNetworkPort(port: number): Promise<void> {
  const file = join(PATHS.serverConfig, 'network.xml');
  await mkdir(PATHS.serverConfig, { recursive: true });

  const isNew = await access(file).then(() => false, () => true);
  const current = isNew
    ? '<?xml version="1.0" encoding="utf-8"?>\n<NetworkConfiguration>\n  <InternalHttpPort>8096</InternalHttpPort>\n  <PublicHttpPort>8096</PublicHttpPort>\n</NetworkConfiguration>\n'
    : await readFile(file, 'utf8');
  const updated = current.replace(/(<(Internal|Public)HttpPort>)\d+/g, `$1${port}`);

  if (isNew || updated !== current) {
    await writeFile(file, updated);
  }
}
