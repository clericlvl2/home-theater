import QRCode from 'qrcode';

import type { App, SaveRequest } from './app.ts';
import { logError } from './log.ts';
import { platform } from './platform/index.ts';
import page from './ui/index.html';

const HOST = '127.0.0.1';
/** Bun cannot add headers to this page, so its address is not guessable. */
const BUNDLED_PAGE_PATH = `/page-${crypto.randomUUID()}`;
const EXIT_DELAY_MS = 500;

export function getPageUrl(port: number): string {
  return `http://${HOST}:${port}/`;
}

/** Rejects requests from other sites, because the page changes files. */
function createHandler(origins: Set<string>) {
  return <Body>(action: (body: Body) => Promise<unknown>) =>
    async (request: Request): Promise<Response> => {
      if (!origins.has(request.headers.get('origin') ?? '')) {
        return reject();
      }

      try {
        return Response.json((await action((await request.json()) as Body)) ?? null);
      } catch (error) {
        return Response.json({ error: (error as Error).message }, { status: 500 });
      }
    };
}

function reject(): Response {
  return new Response('Forbidden', { status: 403 });
}

/** Serves the page without cache: an old copy would stay blank. */
async function servePage(port: number): Promise<Response> {
  const bundled = await fetch(new URL(BUNDLED_PAGE_PATH, getPageUrl(port)));

  return new Response(await bundled.text(), {
    headers: {
      'Content-Type': 'text/html;charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "frame-ancestors 'none'",
    },
  });
}

export function serve(app: App, exit: () => Promise<void>, port: number): Bun.Server<undefined> {
  const origins = new Set([`http://${HOST}:${port}`, `http://localhost:${port}`]);
  const isLocalRequest = (request: Request) => origins.has(`http://${request.headers.get('host')}`);
  const handle = createHandler(origins);

  return Bun.serve({
    hostname: HOST,
    port,
    development: false,
    idleTimeout: 60,
    routes: {
      '/': () => servePage(port),
      [BUNDLED_PAGE_PATH]: page,
      '/api/status': (request) =>
        isLocalRequest(request) ? Response.json(app.getStatus()) : reject(),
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
        isLocalRequest(request) ? Response.json(await app.getVideos()) : reject(),
      '/api/skipped': (request) =>
        isLocalRequest(request) ? Response.json(app.getSkipped()) : reject(),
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

