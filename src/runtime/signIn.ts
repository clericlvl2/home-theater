import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import iconFile from '../assets/icon.ico' with { type: 'file' };
import imageFile from '../assets/icon.png' with { type: 'file' };
import { exists, renameWithRetry } from '../files.ts';
import { VIEWER_NAME } from '../jellyfin/client.ts';
import { RUNTIME } from './manifest.ts';

type Edit = { original: string; patched: string };

const WEB_DIR = join(dirname(RUNTIME.server), 'jellyfin-web');
const INDEX_FILE = join(WEB_DIR, 'index.html');
const BUNDLE_FILE = join(WEB_DIR, 'runtime.bundle.js');

/** Phones keep old files: each change of the patch needs a new number. */
const PATCH_VERSION = 2;
const PATCH_SUFFIX = `ht${PATCH_VERSION}`;
const CHUNK_HASH = '6addd55f3321bb7b4f28';
const BUNDLE_QUERY = 'src="runtime.bundle.js?d66e3c0638b9381c83a7';
const PATCHED_CHUNK_FILE = join(WEB_DIR, `session-login.${CHUNK_HASH}${PATCH_SUFFIX}.chunk.js`);
const ICON_NAME = 'home-theater.ico';
const IMAGE_NAME = 'home-theater.png';

const SESSION_FLAG = 'homeTheaterSignedIn';
const PENDING_CLASS = 'home-theater-signing-in';
const SHOW_LOGIN = `document.documentElement.classList.remove("${PENDING_CLASS}")`;

/** The animation shows the sign-in page after 5 s without any script. */
const HEAD = `<style>@keyframes home-theater-show{to{visibility:visible}}.${PENDING_CLASS} #loginPage>*{visibility:hidden;animation:home-theater-show 0s 5s forwards}</style><script>try{if(/"AccessToken":"/.test(localStorage.getItem("jellyfin_credentials")||""))sessionStorage.setItem("${SESSION_FLAG}","1");if(!sessionStorage.getItem("${SESSION_FLAG}"))document.documentElement.classList.add("${PENDING_CLASS}")}catch(e){}</script>`;

const INDEX_EDITS: Edit[] = [
  { original: '<head>', patched: `<head>${HEAD}` },
  { original: BUNDLE_QUERY, patched: `${BUNDLE_QUERY}${PATCH_SUFFIX}` },
  { original: 'href="touchicon.f5bbb798cb2c65908633.png"', patched: `href="${IMAGE_NAME}"` },
  { original: 'href="favicon.bc8d51405ec040305a87.ico"', patched: `href="${ICON_NAME}"` },
  { original: '<title>Jellyfin</title>', patched: '<title>Home Theater</title>' },
];

const BUNDLE_EDITS: Edit[] = [{ original: `"${CHUNK_HASH}"`, patched: `"${CHUNK_HASH}${PATCH_SUFFIX}"` }];

const USERS_LOADED = 'r.getPublicUsers().then((function(t){t.length?(';
const USER_CLICKED = '"false"==s?I(c,n(),a(),i,"")';
const CHUNK_EDITS: Edit[] = [
  {
    original: USERS_LOADED,
    patched: `r.getPublicUsers().then((function(t){if(!sessionStorage.getItem("${SESSION_FLAG}")&&t.some((function(e){return"${VIEWER_NAME}"===e.Name}))){e.addEventListener("viewhide",(function(){${SHOW_LOGIN}}));return void r.authenticateUserByName("${VIEWER_NAME}","").then((function(e){sessionStorage.setItem("${SESSION_FLAG}","1"),d.Ay.hide(),O(e.User.Id,e.AccessToken,r,a())}),(function(){sessionStorage.setItem("${SESSION_FLAG}","1"),location.reload()}))}${SHOW_LOGIN};t.length?(`,
  },
  { original: USER_CLICKED, patched: `"${VIEWER_NAME}"===i||${USER_CLICKED}` },
];

/** These edits of v0.1.0 are undone, because it kept no originals. */
const FIRST_INDEX_EDITS: Edit[] = [
  {
    original: '<head>',
    patched: `<head><script>try{if(/"AccessToken":"/.test(localStorage.getItem("jellyfin_credentials")||""))sessionStorage.setItem("${SESSION_FLAG}","1")}catch(e){}</script>`,
  },
  { original: `${BUNDLE_QUERY}"`, patched: `${BUNDLE_QUERY}ht"` },
];
const FIRST_BUNDLE_EDITS: Edit[] = [{ original: `"${CHUNK_HASH}"`, patched: `"${CHUNK_HASH}ht"` }];

/** Patches the web client of Jellyfin 12.4. See CONTRIBUTING.md. */
export async function enableAutoSignIn(): Promise<void> {
  const [index, bundle, chunk] = await Promise.all([
    readOriginal(INDEX_FILE, FIRST_INDEX_EDITS),
    readOriginal(BUNDLE_FILE, FIRST_BUNDLE_EDITS),
    readFile(join(WEB_DIR, `session-login.${CHUNK_HASH}.chunk.js`), 'utf8'),
  ]);
  const patchedIndex = applyEdits(index, INDEX_EDITS);
  const patchedBundle = applyEdits(bundle, BUNDLE_EDITS);
  const patchedChunk = applyEdits(chunk, CHUNK_EDITS);

  await keepOriginal(INDEX_FILE, index);
  await keepOriginal(BUNDLE_FILE, bundle);
  await replaceFile(join(WEB_DIR, ICON_NAME), await Bun.file(iconFile).bytes());
  await replaceFile(join(WEB_DIR, IMAGE_NAME), await Bun.file(imageFile).bytes());
  await replaceFile(PATCHED_CHUNK_FILE, patchedChunk);
  await replaceFile(BUNDLE_FILE, patchedBundle);
  await replaceFile(INDEX_FILE, patchedIndex);
}

/** Reads the kept original. Without one, undoes the edits of v0.1.0. */
async function readOriginal(file: string, firstEdits: Edit[]): Promise<string> {
  const copy = getOriginalPath(file);
  if (await exists(copy)) {
    return readFile(copy, 'utf8');
  }

  return firstEdits.reduce(
    (text, { original, patched }) => text.replace(patched, () => original),
    await readFile(file, 'utf8'),
  );
}

async function keepOriginal(file: string, content: string): Promise<void> {
  const copy = getOriginalPath(file);
  if (!(await exists(copy))) {
    await replaceFile(copy, content);
  }
}

function getOriginalPath(file: string): string {
  return `${file}.orig`;
}

/** Writes a draft first: a crash must not leave half a file. */
async function replaceFile(file: string, content: string | Uint8Array): Promise<void> {
  const draft = `${file}.new`;
  await writeFile(draft, content);
  await renameWithRetry(draft, file);
}

function applyEdits(text: string, edits: Edit[]): string {
  return edits.reduce((result, { original, patched }) => {
    if (result.split(original).length !== 2) {
      throw new Error(`Unexpected Jellyfin web client: ${original.slice(0, 40)}`);
    }

    return result.replace(original, () => patched);
  }, text);
}
