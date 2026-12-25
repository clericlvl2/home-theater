import { copyFile, mkdir, rename, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { IS_WINDOWS, PATHS } from '../state.ts';
import { linux } from './linux.ts';
import { windows } from './windows.ts';

export type Platform = {
  openBrowser: (url: string) => Promise<void>;
  pickFolder: () => Promise<string | null>;
  installShortcut: (executable: string) => Promise<void>;
  setAutostart: (executable: string, isEnabled: boolean) => Promise<void>;
  hasAutostart: () => Promise<boolean>;
};

export const platform = IS_WINDOWS ? windows : linux;

const INSTALLED_EXECUTABLE = join(PATHS.data, 'app', IS_WINDOWS ? 'home-theater.exe' : 'home-theater');
const IS_COMPILED = !/^bun(?:\.exe)?$/i.test(basename(process.execPath));

/**
 * Copies the running executable to the data folder and returns the copy's path.
 * Shortcuts point to the copy, so the downloaded file can be moved or deleted.
 */
export async function installExecutable(): Promise<string | null> {
  if (!IS_COMPILED) {
    return null;
  }

  if (process.execPath !== INSTALLED_EXECUTABLE) {
    const [current, installed] = await Promise.all([
      stat(process.execPath),
      stat(INSTALLED_EXECUTABLE).catch(() => null),
    ]);
    if (!installed || installed.size !== current.size || installed.mtimeMs < current.mtimeMs) {
      const draft = `${INSTALLED_EXECUTABLE}.new`;
      await mkdir(dirname(INSTALLED_EXECUTABLE), { recursive: true });
      await copyFile(process.execPath, draft);
      await rename(draft, INSTALLED_EXECUTABLE);
    }
  }

  return INSTALLED_EXECUTABLE;
}
