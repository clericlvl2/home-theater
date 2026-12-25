import { link, mkdir, readdir, rm, rmdir, stat, statfs, writeFile } from 'node:fs/promises';
import { type NetworkInterfaceInfo, networkInterfaces } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { LIBRARY_DIR_NAME } from './library/files.ts';
import { PATHS } from './state.ts';

const BYTES_IN_GB = 1024 ** 3;
const MIN_FREE_GB = 5;
const TMDB_URL = 'https://api.themoviedb.org/3/configuration';
const TMDB_TIMEOUT_MS = 10_000;
const UNAUTHORIZED = 401;
const VIRTUAL_INTERFACE = /^(?:docker|br-|veth|virbr|vmnet|vboxnet|vEthernet|tun|tap|wg|tailscale|CloudflareWARP)/i;
const PRIVATE_NETWORKS = [
  /^192\.168\.(?!56\.)/,
  /^10\./,
  /^172\.(?:1[6-9]|2\d|3[01])\./,
  /^192\.168\.56\./,
];
const SINGLE_HOST_MASK = '255.255.255.255';

export type FolderError = 'empty' | 'relative' | 'file' | 'unavailable';
export type SetupWarning = { kind: 'space'; freeGb: number; neededGb: number } | { kind: 'single-list' };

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

export async function getSpaceWarning(): Promise<SetupWarning | null> {
  await mkdir(PATHS.data, { recursive: true });
  const { bavail, bsize } = await statfs(PATHS.data);
  const freeGb = Math.floor((bavail * bsize) / BYTES_IN_GB);

  return freeGb < MIN_FREE_GB ? { kind: 'space', freeGb, neededGb: MIN_FREE_GB } : null;
}

/** Checks TMDb directly, because Jellyfin hides its errors. */
export async function isFilmDatabaseAvailable(): Promise<boolean> {
  return fetch(TMDB_URL, { signal: AbortSignal.timeout(TMDB_TIMEOUT_MS) }).then(
    (response) => response.ok || response.status === UNAUTHORIZED,
    () => false,
  );
}

/** Picks one address, the most common networks first. */
export function getLocalAddress(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string | null {
  const getRank = (address: string) => PRIVATE_NETWORKS.findIndex((network) => network.test(address));
  const candidates = Object.entries(interfaces)
    .flatMap(([name, addresses]) =>
      (addresses ?? []).map((item) => ({ ...item, isVirtual: VIRTUAL_INTERFACE.test(name) })),
    )
    .filter(({ family, internal, netmask }) => family === 'IPv4' && !internal && netmask !== SINGLE_HOST_MASK)
    .filter(({ address }) => getRank(address) >= 0)
    .sort((a, b) => Number(a.isVirtual) - Number(b.isVirtual) || getRank(a.address) - getRank(b.address));

  return candidates[0]?.address ?? null;
}
