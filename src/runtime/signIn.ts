import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { RUNTIME } from './manifest.ts';

const WEB_DIR = join(dirname(RUNTIME.server), 'jellyfin-web');
const VIEWER_NAME = 'home';
const SESSION_FLAG = 'homeTheaterSignedIn';
const CHUNK_HASH = '6addd55f3321bb7b4f28';
const PATCHED_HASH = `${CHUNK_HASH}ht`;
const BUNDLE_QUERY = 'src="runtime.bundle.js?d66e3c0638b9381c83a7';

const FLAG_SCRIPT = `<script>try{if(/"AccessToken":"/.test(localStorage.getItem("jellyfin_credentials")||""))sessionStorage.setItem("${SESSION_FLAG}","1")}catch(e){}</script>`;

const USERS_LOADED = 'r.getPublicUsers().then((function(t){t.length?(';
const AUTO_SIGN_IN = `r.getPublicUsers().then((function(t){if(!sessionStorage.getItem("${SESSION_FLAG}")&&t.some((function(e){return"${VIEWER_NAME}"===e.Name}))){sessionStorage.setItem("${SESSION_FLAG}","1");return void r.authenticateUserByName("${VIEWER_NAME}","").then((function(e){d.Ay.hide(),O(e.User.Id,e.AccessToken,r,a())}),(function(){location.reload()}))}t.length?(`;

const USER_CLICKED = '"false"==s?I(c,n(),a(),i,"")';
const CLICK_SIGN_IN = `"${VIEWER_NAME}"===i||${USER_CLICKED}`;

/**
 * Makes Jellyfin's web client sign in as the viewer without a sign-in page.
 * It happens once per browser tab: after signing out, the page is shown, so that the admin can sign in.
 * The chunk gets a new name because browsers cache the old one. Anchors match Jellyfin 12.4 only.
 */
export async function enableAutoSignIn(): Promise<void> {
  const indexFile = join(WEB_DIR, 'index.html');
  const bundleFile = join(WEB_DIR, 'runtime.bundle.js');
  const index = await readFile(indexFile, 'utf8');
  if (index.includes(SESSION_FLAG)) {
    return;
  }

  const [chunk, bundle] = await Promise.all([
    readFile(join(WEB_DIR, `session-login.${CHUNK_HASH}.chunk.js`), 'utf8'),
    readFile(bundleFile, 'utf8'),
  ]);
  const patchedChunk = replaceOnce(replaceOnce(chunk, USERS_LOADED, AUTO_SIGN_IN), USER_CLICKED, CLICK_SIGN_IN);
  const patchedBundle = bundle.includes(PATCHED_HASH) ? bundle : replaceOnce(bundle, CHUNK_HASH, PATCHED_HASH);
  const patchedIndex = replaceOnce(replaceOnce(index, '<head>', `<head>${FLAG_SCRIPT}`), BUNDLE_QUERY, `${BUNDLE_QUERY}ht`);

  await writeFile(join(WEB_DIR, `session-login.${PATCHED_HASH}.chunk.js`), patchedChunk);
  await writeFile(bundleFile, patchedBundle);
  await writeFile(indexFile, patchedIndex);
}

function replaceOnce(text: string, anchor: string, replacement: string): string {
  if (text.split(anchor).length !== 2) {
    throw new Error(`Unexpected Jellyfin web client: ${anchor.slice(0, 40)}`);
  }

  return text.replace(anchor, () => replacement);
}
