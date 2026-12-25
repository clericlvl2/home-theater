import { resolve } from 'node:path';

import QRCode from 'qrcode';

import { version } from '../package.json';
import { App } from './app.ts';
import { listVideoFiles } from './library/files.ts';
import { parseVideos } from './library/parse.ts';
import { platform } from './platform/index.ts';
import { type Candidate, type Details, loadState } from './state.ts';
import page from './ui/index.html';

const HOST = '127.0.0.1';
const PORT = 8097;
const PAGE_URL = `http://${HOST}:${PORT}/`;
const BUNDLED_PAGE_PATH = '/page';
const ALLOWED_ORIGINS = new Set([`http://${HOST}:${PORT}`, `http://localhost:${PORT}`]);
const EXIT_DELAY_MS = 500;
const STOP_TIMEOUT_MS = 30_000;
const STOP_POLL_MS = 500;
const USAGE = 'Usage: home-theater [--no-browser] | home-theater parse <folder>';

async function printParsedNames(folder: string): Promise<void> {
  const videos = parseVideos(await listVideoFiles(resolve(folder)));

  console.table(
    videos.map((video) => ({
      file: video.file.fileName.slice(0, 48),
      kind: video.kind,
      title: video.title,
      year: video.year ?? '',
      episode: video.kind === 'episode' ? `S${video.season}E${video.episode}` : '',
    })),
  );
}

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
    port: PORT,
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
          app.configure(folder.trim(), language, isConfirmed),
        ),
      },
      '/api/retry': { POST: handle(async () => app.retry()) },
      '/api/videos': async (request) =>
        isLocalRequest(request) ? Response.json(await app.getVideos()) : new Response('Forbidden', { status: 403 }),
      '/api/details': { POST: handle<{ key: string }>(({ key }) => app.getDetails(key)) },
      '/api/search': {
        POST: handle<{ key: string; title: string }>(({ key, title }) => app.search(key, title)),
      },
      '/api/save': {
        POST: handle<{ key: string; chosen: Candidate | null; details: Details }>(({ key, chosen, details }) =>
          app.save(key, chosen, details),
        ),
      },
      '/api/subtitles': {
        POST: handle<{ username: string; password: string }>((account) => app.connectSubtitles(account)),
      },
      '/api/autostart': {
        POST: handle<{ isEnabled: boolean }>(({ isEnabled }) => app.setAutostart(isEnabled)),
      },
      '/api/stop': {
        POST: handle(async () => {
          await app.stop();
          setTimeout(() => void exit(), EXIT_DELAY_MS);
        }),
      },
    },
    fetch: () => new Response('Not found', { status: 404 }),
  });
}

async function getRunningApp(): Promise<{ version?: string } | null> {
  return fetch(`${PAGE_URL}api/status`).then(
    async (response) => {
      const status = (await response.json()) as { app?: string; version?: string };

      return status.app === 'home-theater' ? status : null;
    },
    () => null,
  );
}

/** Stops the running app of another version to take its place. */
async function stopOtherVersion(): Promise<boolean> {
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  void fetch(`${PAGE_URL}api/stop`, {
    method: 'POST',
    headers: { Origin: `http://${HOST}:${PORT}`, 'Content-Type': 'application/json' },
    body: '{}',
  }).catch(() => undefined);

  while (Date.now() < deadline) {
    await Bun.sleep(STOP_POLL_MS);
    if (!(await getRunningApp())) {
      await Bun.sleep(EXIT_DELAY_MS);
      return true;
    }
  }

  return false;
}

async function run(shouldOpenBrowser: boolean): Promise<void> {
  const running = await getRunningApp();
  if (running && (running.version === version || !(await stopOtherVersion()))) {
    if (shouldOpenBrowser) {
      await platform.openBrowser(PAGE_URL);
    }
    return;
  }

  const app = new App(await loadState());
  let isExiting = false;
  const exit = async () => {
    if (!isExiting) {
      isExiting = true;
      await app.stop();
      process.exit(0);
    }
  };

  serve(app, exit);
  process.on('SIGINT', () => void exit());
  process.on('SIGTERM', () => void exit());
  await app.start();
  console.log(`Home Theater: ${PAGE_URL}`);

  if (shouldOpenBrowser) {
    await platform.openBrowser(PAGE_URL);
  }
}

const args = process.argv.slice(2);

if (args[0] === 'parse' && args[1]) {
  await printParsedNames(args[1]);
} else if (args.length === 0 || args[0] === '--no-browser') {
  await run(args.length === 0);
} else {
  console.error(USAGE);
  process.exitCode = 1;
}
