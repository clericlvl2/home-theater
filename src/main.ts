import { version } from '../package.json';
import { App } from './app.ts';
import { getErrorCode } from './files.ts';
import { logError } from './log.ts';
import { findOtherExecutable, platform } from './platform/index.ts';
import { getPageUrl, serve } from './server.ts';
import { CONTROL_PORT, DATA_ID, DEFAULT_DATA_DIR, getDataId, PATHS } from './state.ts';
import { loadState } from './store.ts';

const PAGE_URL = getPageUrl(CONTROL_PORT);
const POLL_MS = 500;
const STOP_RETRY_MS = 5_000;
const PORT_TIMEOUT_MS = 10_000;
const NO_BROWSER = '--no-browser';
/** Marks a copy started by another copy: it must not start a third one. */
const COPY_MARK = 'HOME_THEATER_STARTED_BY_COPY';

type RunningApp = { version?: string; dataId?: string };

async function getRunningApp(): Promise<RunningApp | null> {
  return fetch(`${PAGE_URL}api/status`).then(
    async (response) => {
      const status = (await response.json()) as RunningApp & { app?: string };

      return status.app === 'home-theater' ? status : null;
    },
    () => null,
  );
}

/** Tells whether the app uses the same data. v0.1.0 reports no id. */
function isSameInstallation({ dataId = getDataId(DEFAULT_DATA_DIR) }: RunningApp): boolean {
  return dataId === DATA_ID;
}

function isOlder(runningVersion: string | undefined): boolean {
  return runningVersion === undefined || Bun.semver.order(runningVersion, version) < 0;
}

/** Stops the older app and waits for as long as it answers. */
async function stopOlderApp(): Promise<void> {
  let stoppedAt = 0;
  let isStopPending = false;
  while (await getRunningApp()) {
    if (!isStopPending && Date.now() - stoppedAt >= STOP_RETRY_MS) {
      isStopPending = true;
      stoppedAt = Date.now();
      void fetch(`${PAGE_URL}api/stop`, {
        method: 'POST',
        headers: { Origin: new URL(PAGE_URL).origin, 'Content-Type': 'application/json' },
        body: '{}',
      })
        .catch(() => undefined)
        .then(() => {
          isStopPending = false;
        });
    }
    await Bun.sleep(POLL_MS);
  }
}

/** Waits for the port: the old app frees it a moment after its answer. */
async function serveWhenFree(app: App, exit: () => Promise<void>): Promise<Bun.Server<undefined>> {
  const deadline = Date.now() + PORT_TIMEOUT_MS;
  for (;;) {
    try {
      return serve(app, exit, CONTROL_PORT);
    } catch (error) {
      if (getErrorCode(error) !== 'EADDRINUSE' || Date.now() >= deadline) {
        throw error;
      }
      await Bun.sleep(POLL_MS);
    }
  }
}

/** Starts the installed copy if a newer version wrote the state. */
async function startNewerCopy(stateVersion: string | null, args: string[]): Promise<boolean> {
  if (stateVersion === null || !isValidVersion(stateVersion) || Bun.semver.order(stateVersion, version) <= 0) {
    return false;
  }

  const executable = process.env[COPY_MARK] ? null : await findOtherExecutable();
  if (!executable) {
    logError(`The state was written by version ${stateVersion}, this is version ${version}`);
    return false;
  }

  Bun.spawn([executable, ...args], {
    detached: true,
    env: { ...process.env, [COPY_MARK]: '1' },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  }).unref();

  return true;
}

function isValidVersion(text: string): boolean {
  return Bun.semver.satisfies(text, '*');
}

async function run(shouldOpenBrowser: boolean): Promise<void> {
  const openPage = async () => {
    if (shouldOpenBrowser) {
      await platform.openBrowser(PAGE_URL);
    }
  };

  const running = await getRunningApp();
  if (running && !isSameInstallation(running)) {
    throw new Error(`Port ${CONTROL_PORT} is used by Home Theater with other data`);
  }
  if (running && !isOlder(running.version)) {
    await openPage();
    return;
  }
  if (running) {
    await stopOlderApp();
  }

  const state = await loadState(PATHS.state);
  if (await startNewerCopy(state.appVersion, shouldOpenBrowser ? [] : [NO_BROWSER])) {
    return;
  }

  const app = new App(state);
  let isExiting = false;
  /** Frees the port first: a drive that hangs can hold the process. */
  const exit = async () => {
    if (!isExiting) {
      isExiting = true;
      await app.stop().catch(logError);
      void server.stop(true);
      process.exit(0);
    }
  };

  const server = await serveWhenFree(app, exit);
  process.on('SIGINT', () => void exit());
  process.on('SIGTERM', () => void exit());
  void app.start();
  console.log(`Home Theater: ${PAGE_URL}`);
  await openPage();
}

await run(!process.argv.includes(NO_BROWSER)).catch((error: unknown) => {
  logError(error);
  process.exit(1);
});
