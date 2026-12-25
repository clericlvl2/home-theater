import { link, mkdir, readdir, rm, rmdir, stat, statfs, writeFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { LIBRARY_DIR_NAME } from './library/files.ts';
import { PATHS } from './state.ts';

const BYTES_IN_GB = 1024 ** 3;
const MIN_FREE_GB = 5;
const TMDB_URL = 'https://api.themoviedb.org/3/configuration';
const TMDB_TIMEOUT_MS = 10_000;
const UNAUTHORIZED = 401;
const VIRTUAL_INTERFACE = /^(?:docker|br-|veth|virbr|vmnet|vboxnet|vEthernet|tun|tap|wg|tailscale|CloudflareWARP)/i;
const PRIVATE_NETWORKS = [/^192\.168\./, /^10\./, /^172\.(?:1[6-9]|2\d|3[01])\./];

export type FolderError = 'empty' | 'relative' | 'file' | 'unavailable';
export type SetupWarning = { kind: 'space'; freeGb: number; neededGb: number } | { kind: 'single-list' };

/** Tells why a folder cannot be used, or returns null when it can. */
export async function getFolderError(folder: string): Promise<FolderError | null> {
  if (!folder) {
    return 'empty';
  }
  if (!isAbsolute(folder)) {
    return 'relative';
  }

  try {
    if (!(await stat(folder)).isDirectory()) {
      return 'file';
    }
    await readdir(folder);

    return null;
  } catch {
    return 'unavailable';
  }
}

/** Checks that hard links work in a folder; without them the library has no sections. */
export async function canLinkFiles(folder: string): Promise<boolean> {
  const library = join(folder, LIBRARY_DIR_NAME);
  const source = join(library, `check-${process.pid}`);
  const target = `${source}-link`;

  try {
    await mkdir(library, { recursive: true });
    await writeFile(source, '');
    await link(source, target);

    return true;
  } catch {
    return false;
  } finally {
    await Promise.all([source, target].map((path) => rm(path, { force: true }).catch(() => undefined)));
    await rmdir(library).catch(() => undefined);
  }
}

/** Returns a warning when the disk with the app's data has little free space. */
export async function getSpaceWarning(): Promise<SetupWarning | null> {
  await mkdir(PATHS.data, { recursive: true });
  const { bavail, bsize } = await statfs(PATHS.data);
  const freeGb = Math.floor((bavail * bsize) / BYTES_IN_GB);

  return freeGb < MIN_FREE_GB ? { kind: 'space', freeGb, neededGb: MIN_FREE_GB } : null;
}

/** Checks that the film database answers; Jellyfin itself returns no results when it does not. */
export async function isFilmDatabaseAvailable(): Promise<boolean> {
  return fetch(TMDB_URL, { signal: AbortSignal.timeout(TMDB_TIMEOUT_MS) }).then(
    (response) => response.ok || response.status === UNAUTHORIZED,
    () => false,
  );
}

/** Lists the computer's addresses in the home network, the most likely one first. */
export function getLocalAddresses(): string[] {
  const getRank = (address: string) => PRIVATE_NETWORKS.findIndex((network) => network.test(address));

  return Object.entries(networkInterfaces())
    .filter(([name]) => !VIRTUAL_INTERFACE.test(name))
    .flatMap(([, addresses]) => addresses ?? [])
    .filter(({ family, internal, address }) => family === 'IPv4' && !internal && getRank(address) >= 0)
    .map(({ address }) => address)
    .sort((a, b) => getRank(a) - getRank(b));
}
