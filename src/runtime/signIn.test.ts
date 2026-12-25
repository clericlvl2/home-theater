import { beforeEach, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { RUNTIME } from './manifest.ts';
import { enableAutoSignIn } from './signIn.ts';

const WEB_DIR = join(dirname(RUNTIME.server), 'jellyfin-web');
const HASH = '6addd55f3321bb7b4f28';
const QUERY = 'src="runtime.bundle.js?d66e3c0638b9381c83a7';
const INDEX = `<html><head><link href="touchicon.f5bbb798cb2c65908633.png"><link href="favicon.bc8d51405ec040305a87.ico"><title>Jellyfin</title><script ${QUERY}"></script></head></html>`;
const BUNDLE = `var chunks={1:"${HASH}",2:"other"};`;
const CHUNK = 'r.getPublicUsers().then((function(t){t.length?(list()):0}));"false"==s?I(c,n(),a(),i,""):0';

const FIRST_SCRIPT =
  '<script>try{if(/"AccessToken":"/.test(localStorage.getItem("jellyfin_credentials")||""))sessionStorage.setItem("homeTheaterSignedIn","1")}catch(e){}</script>';
const FIRST_INDEX = INDEX.replace('<head>', `<head>${FIRST_SCRIPT}`).replace(QUERY, `${QUERY}ht`);
const FIRST_BUNDLE = BUNDLE.replace(HASH, `${HASH}ht`);

const read = (name: string) => readFile(join(WEB_DIR, name), 'utf8');
const write = (name: string, content: string) => writeFile(join(WEB_DIR, name), content);

async function expectPatched(): Promise<void> {
  const suffix = /"6addd55f3321bb7b4f28(ht\d+)"/.exec(await read('runtime.bundle.js'))?.[1];
  const index = await read('index.html');

  expect(suffix).toBeDefined();
  expect(index).toContain(`${QUERY}${suffix}"`);
  expect(index).toContain('<title>Home Theater</title>');
  expect(index.split('<script>').length).toBe(2);
  expect(await read(`session-login.${HASH}${suffix}.chunk.js`)).toContain('authenticateUserByName("home","")');
  expect(await read('index.html.orig')).toBe(INDEX);
  expect(await read('runtime.bundle.js.orig')).toBe(BUNDLE);
}

beforeEach(async () => {
  await rm(WEB_DIR, { recursive: true, force: true });
  await mkdir(WEB_DIR, { recursive: true });
  await write('index.html', INDEX);
  await write('runtime.bundle.js', BUNDLE);
  await write(`session-login.${HASH}.chunk.js`, CHUNK);
});

test('patches the original client', async () => {
  await enableAutoSignIn();
  await expectPatched();
});

test('replaces the patch of v0.1.0', async () => {
  await write('index.html', FIRST_INDEX);
  await write('runtime.bundle.js', FIRST_BUNDLE);
  await enableAutoSignIn();
  await expectPatched();
});

test('changes nothing on the second run', async () => {
  await enableAutoSignIn();
  const files = [await read('index.html'), await read('runtime.bundle.js')];
  await enableAutoSignIn();

  expect([await read('index.html'), await read('runtime.bundle.js')]).toEqual(files);
  await expectPatched();
});

test.each(['', INDEX.slice(0, 20)])('replaces a damaged copy: %p', async (content) => {
  await enableAutoSignIn();
  await write('index.html.orig', content);
  await write('runtime.bundle.js.orig', '');
  await enableAutoSignIn();
  await expectPatched();
});

test('leaves an unknown client unchanged', async () => {
  await write('index.html', '<html></html>');

  expect(enableAutoSignIn()).rejects.toThrow('Unexpected Jellyfin web client');
  expect(await read('index.html')).toBe('<html></html>');
  expect(await read('runtime.bundle.js')).toBe(BUNDLE);
});
