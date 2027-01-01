import { chmod, copyFile, mkdir, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import iconFile from '../assets/icon.ico' with { type: 'file' };
import imageFile from '../assets/icon.png' with { type: 'file' };
import { exists, isSamePath, renameWithRetry } from '../files.ts';
import { logError } from '../log.ts';
import { IS_WINDOWS, PATHS } from '../state.ts';
import { linux } from './linux.ts';
import { IS_PACKAGED, PACKAGE } from './package.ts';
import { windows } from './windows.ts';

export type Platform = {
  canPickFolder: boolean;
  openBrowser: (url: string) => Promise<void>;
  pickFolder: () => Promise<string | null>;
  hideDirectory: (path: string) => Promise<void>;
  installShortcut: (executable: string, icon: string) => Promise<void>;
  removeShortcut: () => Promise<void>;
  setAutostart: (executable: string, icon: string, isEnabled: boolean) => Promise<void>;
  hasAutostart: () => Promise<boolean>;
};

export const platform = IS_WINDOWS ? windows : linux;

const INSTALLED_EXECUTABLE = join(PATHS.app, IS_WINDOWS ? 'home-theater.exe' : 'home-theater');
const INSTALLED_ICON = join(PATHS.app, IS_WINDOWS ? 'home-theater.ico' : 'home-theater.png');
const EXECUTABLE_MODE = 0o755;
const TIME_PRECISION_MS = 2_000;
const IS_COMPILED = !/^bun(?:\.exe)?$/i.test(basename(process.execPath));

export type Installation = { executable: string | null; isCurrent: boolean };

/** Copies the app, because the downloaded file may be deleted. */
export async function installExecutable(timeoutMs?: number): Promise<Installation> {
  if (!IS_COMPILED) {
    return { executable: null, isCurrent: true };
  }
  if (IS_PACKAGED) {
    await removeCopy();

    return { executable: PACKAGE.executable, isCurrent: true };
  }

  let isCurrent = true;
  try {
    await mkdir(PATHS.app, { recursive: true });
    await writeFile(INSTALLED_ICON, await Bun.file(IS_WINDOWS ? iconFile : imageFile).bytes());
    if (!(await isInstalledCopy())) {
      await replaceExecutable(timeoutMs);
    }
  } catch (error) {
    logError(error);
    isCurrent = false;
  }

  return { executable: (await exists(INSTALLED_EXECUTABLE)) ? INSTALLED_EXECUTABLE : null, isCurrent };
}

/** Adds the app to the menu. The package has its own menu entry. */
export async function installShortcut(executable: string): Promise<void> {
  if (!IS_PACKAGED) {
    await platform.installShortcut(executable, INSTALLED_ICON);
    return;
  }

  await platform.removeShortcut();
  if (await platform.hasAutostart()) {
    await setAutostart(executable, true);
  }
}

export function setAutostart(executable: string, isEnabled: boolean): Promise<void> {
  return platform.setAutostart(executable, IS_PACKAGED ? PACKAGE.name : INSTALLED_ICON, isEnabled);
}

/** Removes the copy of the plain executable: the package replaces it. */
async function removeCopy(): Promise<void> {
  for (const file of [INSTALLED_EXECUTABLE, `${INSTALLED_EXECUTABLE}.new`, INSTALLED_ICON]) {
    await rm(file, { force: true }).catch(logError);
  }
}

/** Finds an installed copy other than the running file. */
export async function findOtherExecutable(): Promise<string | null> {
  const isOther = IS_COMPILED && (await exists(INSTALLED_EXECUTABLE)) && !(await isInstalledCopy());

  return isOther ? INSTALLED_EXECUTABLE : null;
}

/** Compares real paths, because the data path may contain a symlink. */
async function isInstalledCopy(): Promise<boolean> {
  const [current, installed] = await Promise.all([
    realpath(process.execPath),
    realpath(INSTALLED_EXECUTABLE).catch(() => null),
  ]);

  return installed !== null && isSamePath(current, installed);
}

/** Replaces the installed copy. The old one may still be closing. */
async function replaceExecutable(timeoutMs?: number): Promise<void> {
  if (await isCopy(INSTALLED_EXECUTABLE)) {
    return;
  }

  const draft = `${INSTALLED_EXECUTABLE}.new`;
  if (!(await isCopy(draft))) {
    const { atime, mtime } = await stat(process.execPath);
    await copyFile(process.execPath, draft);
    if (!IS_WINDOWS) {
      await chmod(draft, EXECUTABLE_MODE);
    }
    await utimes(draft, atime, mtime);
  }
  await renameWithRetry(draft, INSTALLED_EXECUTABLE, timeoutMs);
}

/** Compares size and time. The time is set last, so the copy is whole. */
async function isCopy(path: string): Promise<boolean> {
  const [current, copy] = await Promise.all([stat(process.execPath), stat(path).catch(() => null)]);

  return copy?.size === current.size && Math.abs(copy.mtimeMs - current.mtimeMs) < TIME_PRECISION_MS;
}
