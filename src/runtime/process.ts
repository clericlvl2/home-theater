import { mkdir, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';

import { getErrorCode, isSamePath, replaceFile } from '../files.ts';
import { callJellyfin, type Session } from '../jellyfin/client.ts';
import { logError } from '../log.ts';
import { runPowerShell } from '../platform/windows.ts';
import { CONTROL_PORT, IS_WINDOWS, PATHS, type State } from '../state.ts';
import { saveState } from '../store.ts';
import { confirmRuntime, hasStartedBefore, reinstallRuntime, type ReportProgress } from './install.ts';
import { RUNTIME } from './manifest.ts';
import { enableAutoSignIn } from './signIn.ts';

const START_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 20_000;
const POLL_MS = 300;
const READY_HEALTH = 'Healthy';
const DEFAULT_PORT = 8096;
const LAST_PORT_OFFSET = 50;
const DELETED_SUFFIX = / \(deleted\)$/;
const LIST_SERVERS_SCRIPT =
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Process -Name jellyfin -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id)|$($_.Path)" }';
const PORT_TAGS = /(<(Internal|Public)HttpPort>)\d+/g;
const DEFAULT_NETWORK =
  '<?xml version="1.0" encoding="utf-8"?>\n<NetworkConfiguration>\n  <InternalHttpPort>8096</InternalHttpPort>\n  <PublicHttpPort>8096</PublicHttpPort>\n</NetworkConfiguration>\n';

export type Server = { baseUrl: string; process: Bun.Subprocess };
type RunningProcess = { pid: number; path: string };

/** Marks a start that may fail because of damaged files. */
class StartError extends Error {}

let isReinstalled = false;

/** Starts Jellyfin. If it never started, unpacks it once more. */
export async function startServer(state: State, signal: AbortSignal, report: ReportProgress): Promise<Server> {
  await stopLeftover();
  const server = await launch(state, signal).catch(async (error: unknown) => {
    if (!(error instanceof StartError) || isReinstalled || (await hasStartedBefore())) {
      throw error;
    }

    logError(error);
    isReinstalled = true;
    await reinstallRuntime(signal, report);
    report('starting', null);
    await enableAutoSignIn().catch(logError);

    return launch(state, signal);
  });
  await confirmRuntime().catch(logError);

  return server;
}

async function launch(state: State, signal: AbortSignal): Promise<Server> {
  state.port = await findFreePort(state.port);
  await writeNetworkPort(state.port);

  const child = spawnServer();
  state.serverPid = child.pid;
  try {
    await saveState(state, PATHS.state);
  } catch (error) {
    await terminate(child);
    throw error;
  }

  const baseUrl = `http://127.0.0.1:${state.port}`;
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline && !signal.aborted) {
    const exitReason = child.exitCode ?? child.signalCode;
    if (exitReason !== null) {
      throw new StartError(`Jellyfin stopped with code ${exitReason}; see ${PATHS.serverLog}`);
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

  await terminate(child);
  signal.throwIfAborted();
  throw new StartError(`Jellyfin did not answer in ${START_TIMEOUT_MS / 1000} seconds`);
}

function spawnServer(): Bun.Subprocess {
  try {
    return Bun.spawn(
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
  } catch (error) {
    throw new StartError(`Cannot start Jellyfin: ${(error as Error).message}`);
  }
}

export async function stopServer(state: State, server: Server, session: Session | null): Promise<void> {
  if (session?.token) {
    await callJellyfin(session, 'POST', '/System/Shutdown').catch(() => server.process.kill());
  } else {
    server.process.kill();
  }

  await waitForExit(server.process);

  state.serverPid = null;
  await saveState(state, PATHS.state);
}

async function terminate(child: Bun.Subprocess): Promise<void> {
  child.kill();
  await waitForExit(child);
}

/** Waits for the end. Kills the process if it takes too long. */
async function waitForExit(child: Bun.Subprocess): Promise<void> {
  const isStopped = await Promise.race([
    child.exited.then(() => true),
    Bun.sleep(STOP_TIMEOUT_MS).then(() => false),
  ]);
  if (!isStopped) {
    child.kill('SIGKILL');
    await child.exited;
  }
}

/** Stops servers of earlier runs: two would damage the database. */
export async function stopLeftover(timeoutMs = STOP_TIMEOUT_MS): Promise<void> {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    let pids = await findOwnServers();
    pids.forEach((pid) => killIfAlive(pid, signal));

    const deadline = Date.now() + timeoutMs;
    while (pids.length > 0 && Date.now() < deadline) {
      await Bun.sleep(POLL_MS);
      pids = await findOwnServers();
    }
    if (pids.length === 0) {
      return;
    }
  }

  throw new Error('Jellyfin from an earlier run cannot be stopped');
}

function killIfAlive(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (getErrorCode(error) !== 'ESRCH') {
      throw error;
    }
  }
}

/** Finds servers by their file: a saved id may be lost or reused. */
async function findOwnServers(): Promise<number[]> {
  const executable = await realpath(RUNTIME.server).catch(() => RUNTIME.server);
  const running = IS_WINDOWS ? await listWindowsServers() : await listLinuxProcesses();

  return running.filter(({ path }) => isSamePath(path, executable)).map(({ pid }) => pid);
}

async function listWindowsServers(): Promise<RunningProcess[]> {
  const output = await runPowerShell(LIST_SERVERS_SCRIPT);

  return output.split(/\r?\n/).flatMap((line) => {
    const [pid, path] = line.split('|');

    return path ? [{ pid: Number(pid), path }] : [];
  });
}

async function listLinuxProcesses(): Promise<RunningProcess[]> {
  const ids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const paths = await Promise.all(ids.map((id) => readlink(`/proc/${id}/exe`).catch(() => null)));

  return paths.flatMap((path, index) =>
    path ? [{ pid: Number(ids[index]), path: path.replace(DELETED_SUFFIX, '') }] : [],
  );
}

/** Tries the saved port first, because bookmarks on phones keep it. */
async function findFreePort(saved: number): Promise<number> {
  const next = Array.from({ length: LAST_PORT_OFFSET + 1 }, (_, offset) => DEFAULT_PORT + offset);
  for (const port of [saved, ...next]) {
    if (port !== CONTROL_PORT && (await isPortFree(port))) {
      return port;
    }
  }

  throw new Error(`No free port from ${DEFAULT_PORT} to ${DEFAULT_PORT + LAST_PORT_OFFSET}`);
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '0.0.0.0', () => probe.close(() => resolve(true)));
  });
}

/** Sets the port. A file without the port tags is created again. */
export async function writeNetworkPort(port: number): Promise<void> {
  const file = join(PATHS.serverConfig, 'network.xml');
  await mkdir(PATHS.serverConfig, { recursive: true });

  const stored = await readFile(file, 'utf8').catch(() => '');
  const isValid = stored.match(PORT_TAGS)?.length === 2;
  const updated = (isValid ? stored : DEFAULT_NETWORK).replace(PORT_TAGS, `$1${port}`);
  if (updated !== stored) {
    await replaceFile(file, updated);
  }
}
