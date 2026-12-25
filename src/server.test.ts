import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { request } from 'node:http';

import type { App } from './app.ts';
import { getPageUrl, serve } from './server.ts';

const getSkipped = mock(() => []);
const retry = mock();
const app = {
  getStatus: () => ({ app: 'home-theater', urls: ['http://192.168.1.2:8096'] }),
  getVideos: async () => [],
  getSkipped,
  retry,
} as unknown as App;

let server: Bun.Server<undefined>;
let url: string;

beforeAll(() => {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = probe.port!;
  void probe.stop(true);
  server = serve(app, async () => undefined, port);
  url = getPageUrl(port);
});

afterAll(() => server.stop(true));

/** Sends the header as it is, which fetch does not allow for Host. */
function getStatusFor(path: string, host: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    request(new URL(path, url), { headers: { Host: host } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    })
      .on('error', reject)
      .end();
  });
}

test.each(['/api/status', '/api/videos', '/api/skipped', '/api/qr'])('answers %s only for the own host', async (path) => {
  const { port } = new URL(url);

  expect(await getStatusFor(path, `127.0.0.1:${port}`)).toBe(200);
  expect(await getStatusFor(path, `localhost:${port}`)).toBe(200);
  expect(await getStatusFor(path, `example.com:${port}`)).not.toBe(200);
  expect(await getStatusFor(path, '127.0.0.1')).not.toBe(200);
});

test('accepts changes only from the own page', async () => {
  const post = async (headers: Record<string, string>) =>
    (await fetch(`${url}api/retry`, { method: 'POST', body: '{}', headers })).status;

  expect(await post({})).toBe(403);
  expect(await post({ Origin: 'http://example.com' })).toBe(403);
  expect(await post({ Origin: 'http://127.0.0.1:1' })).toBe(403);
  expect(await post({ Origin: 'null' })).toBe(403);
  expect(retry).not.toHaveBeenCalled();
  expect(await post({ Origin: new URL(url).origin })).toBe(200);
  expect(retry).toHaveBeenCalledTimes(1);
});

test('does not let other sites show the page in a frame', async () => {
  const response = await fetch(url);

  expect(await response.text()).toContain('<html');
  expect(response.headers.get('Content-Security-Policy')).toBe("frame-ancestors 'none'");
  expect((await fetch(`${url}page`)).status).toBe(404);
});
