import QRCode from 'qrcode';

import { version } from '../package.json';
import { App, type SaveRequest } from './app.ts';
import { getErrorCode } from './files.ts';
import { logError } from './log.ts';
import { findOtherExecutable, platform } from './platform/index.ts';
import { CONTROL_PORT, DATA_ID, DEFAULT_DATA_DIR, getDataId, PATHS } from './state.ts';
import { loadState } from './store.ts';
import page from './ui/index.html';

const HOST = '127.0.0.1';
const PAGE_URL = `http://${HOST}:${CONTROL_PORT}/`;
const BUNDLED_PAGE_PATH = '/page';
const ALLOWED_ORIGINS = new Set([`http://${HOST}:${CONTROL_PORT}`, `http://localhost:${CONTROL_PORT}`]);
const EXIT_DELAY_MS = 500;
const POLL_MS = 500;
const STOP_RETRY_MS = 5_000;
const PORT_TIMEOUT_MS = 10_000;
const NO_BROWSER = '--no-browser';

type RunningApp = { version?: string; dataId?: string };

/** Rejects requests from other sites, because the page changes files. */
function handle<Body>(action: (body: Body) => Promise<unknown>) {
  return async (request: Request): Promise<Response> => {
    if (!ALLOWED_ORIGINS.has(request.headers.get('origin') ?? '')) {
      return new Response('Forbidden', { status: 403 });
    }

    try {
      return Response.json((await action((await request.json()) as Body)) ?? null);
    } catch (error) {
      return Response.json({ error: (error as Error).message }, { status: 500 });
    }
  };
}

/** Serves the page without cache: an old copy would stay blank. */
async function servePage(): Promise<Response> {
  const bundled = await fetch(new URL(BUNDLED_PAGE_PATH, PAGE_URL));

  return new Response(await bundled.text(), {
    headers: { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function isLocalRequest(request: Request): boolean {
  return ALLOWED_ORIGINS.has(`http://${request.headers.get('host')}`);
}

function serve(app: App, exit: () => Promise<void>) {
  return Bun.serve({
    hostname: HOST,
    port: CONTROL_PORT,
    development: false,
    idleTimeout: 60,
    routes: {
      '/': servePage,
      [BUNDLED_PAGE_PATH]: page,
      '/api/status': (request) =>
        isLocalRequest(request) ? Response.json(app.getStatus()) : new Response('Forbidden', { status: 403 }),
      '/api/qr': async (request) => {
        const [url] = app.getStatus().urls;
        if (!isLocalRequest(request) || !url) {
          return new Response('Not found', { status: 404 });
        }
        const image = await QRCode.toString(url, { type: 'svg', margin: 1 });

        return new Response(image, { headers: { 'Content-Type': 'image/svg+xml' } });
      },
      '/api/pick-folder': { POST: handle(() => platform.pickFolder()) },
      '/api/configure': {
        POST: handle<{ folder: string; language: string; isConfirmed: boolean }>(({ folder, language, isConfirmed }) =>
          app.configure(folder, language, isConfirmed),
        ),
      },
      '/api/retry': { POST: handle(async () => app.retry()) },
      '/api/videos': async (request) =>
        isLocalRequest(request) ? Response.json(await app.getVideos()) : new Response('Forbidden', { status: 403 }),
      '/api/skipped': (request) =>
        isLocalRequest(request) ? Response.json(app.getSkipped()) : new Response('Forbidden', { status: 403 }),
      '/api/details': { POST: handle<{ key: string }>(({ key }) => app.getDetails(key)) },
      '/api/search': {
        POST: handle<{ key: string; title: string }>(({ key, title }) => app.search(key, title)),
      },
      '/api/save': { POST: handle<SaveRequest>((request) => app.save(request)) },
      '/api/subtitles': {
        POST: handle<{ username: string; password: string }>((account) => app.connectSubtitles(account)),
      },
      '/api/autostart': {
        POST: handle<{ isEnabled: boolean }>(({ isEnabled }) => app.setAutostart(isEnabled)),
      },
      '/api/stop': {
        POST: handle(async () => {
          await app.stop().catch(logError);
          setTimeout(() => void exit(), EXIT_DELAY_MS);
        }),
      },
    },
    fetch: () => new Response('Not found', { status: 404 }),
  });
}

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
async function serveWhenFree(app: App, exit: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + PORT_TIMEOUT_MS;
  for (;;) {
    try {
      serve(app, exit);
      return;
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

  const executable = await findOtherExecutable();
  if (!executable) {
    logError(`The state was written by version ${stateVersion}, this is version ${version}`);
    return false;
  }

  Bun.spawn([executable, ...args], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref();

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
  if (running) {
    await openPage();
    if (!isOlder(running.version)) {
      return;
    }
    await stopOlderApp();
  }

  const state = await loadState(PATHS.state);
  if (await startNewerCopy(state.appVersion, shouldOpenBrowser ? [] : [NO_BROWSER])) {
    return;
  }

  const app = new App(state);
  let isExiting = false;
  const exit = async () => {
    if (!isExiting) {
      isExiting = true;
      await app.stop().catch(logError);
      process.exit(0);
    }
  };

  await serveWhenFree(app, exit);
  process.on('SIGINT', () => void exit());
  process.on('SIGTERM', () => void exit());
  void app.start();
  console.log(`Home Theater: ${PAGE_URL}`);

  if (!running) {
    await openPage();
  }
}

await run(!process.argv.includes(NO_BROWSER)).catch((error: unknown) => {
  logError(error);
  process.exit(1);
});
