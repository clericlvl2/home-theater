import { chmod, copyFile, mkdir, stat, utimes, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import iconFile from '../assets/icon.ico' with { type: 'file' };
import imageFile from '../assets/icon.png' with { type: 'file' };
import { exists, renameWithRetry } from '../files.ts';
import { logError } from '../log.ts';
import { IS_WINDOWS, PATHS } from '../state.ts';
import { linux } from './linux.ts';
import { windows } from './windows.ts';

export type Platform = {
  canPickFolder: boolean;
  openBrowser: (url: string) => Promise<void>;
  pickFolder: () => Promise<string | null>;
  hideDirectory: (path: string) => Promise<void>;
  installShortcut: (executable: string, icon: string) => Promise<void>;
  setAutostart: (executable: string, icon: string, isEnabled: boolean) => Promise<void>;
  hasAutostart: () => Promise<boolean>;
};

export const platform = IS_WINDOWS ? windows : linux;

const INSTALLED_EXECUTABLE = join(PATHS.app, IS_WINDOWS ? 'home-theater.exe' : 'home-theater');
export const INSTALLED_ICON = join(PATHS.app, IS_WINDOWS ? 'home-theater.ico' : 'home-theater.png');
const EXECUTABLE_MODE = 0o755;
const TIME_PRECISION_MS = 2_000;
const IS_COMPILED = !/^bun(?:\.exe)?$/i.test(basename(process.execPath));

/** Copies the app, because the downloaded file may be deleted. */
export async function installExecutable(): Promise<string | null> {
  if (!IS_COMPILED) {
    return null;
  }

  try {
    await mkdir(PATHS.app, { recursive: true });
    await writeFile(INSTALLED_ICON, await Bun.file(IS_WINDOWS ? iconFile : imageFile).bytes());
    if (process.execPath !== INSTALLED_EXECUTABLE) {
      await replaceExecutable();
    }
  } catch (error) {
    logError(error);
  }

  return (await exists(INSTALLED_EXECUTABLE)) ? INSTALLED_EXECUTABLE : null;
}

/** Finds an installed copy other than the running file. */
export async function findOtherExecutable(): Promise<string | null> {
  const isOther = IS_COMPILED && process.execPath !== INSTALLED_EXECUTABLE;

  return isOther && (await exists(INSTALLED_EXECUTABLE)) ? INSTALLED_EXECUTABLE : null;
}

/** Replaces the installed copy. The old one may still be closing. */
async function replaceExecutable(): Promise<void> {
  const [current, installed] = await Promise.all([
    stat(process.execPath),
    stat(INSTALLED_EXECUTABLE).catch(() => null),
  ]);
  const isSameTime = Math.abs((installed?.mtimeMs ?? 0) - current.mtimeMs) < TIME_PRECISION_MS;
  if (isSameTime && installed?.size === current.size) {
    return;
  }

  const draft = `${INSTALLED_EXECUTABLE}.new`;
  await copyFile(process.execPath, draft);
  await utimes(draft, current.atime, current.mtime);
  if (!IS_WINDOWS) {
    await chmod(draft, EXECUTABLE_MODE);
  }
  await renameWithRetry(draft, INSTALLED_EXECUTABLE);
}
