import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Platform } from './index.ts';

const WINDOW_TITLE = 'Home Theater';
const ENTRY_NAME = 'home-theater.desktop';
const MENU_FILE = join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'applications', ENTRY_NAME);
const AUTOSTART_FILE = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'autostart', ENTRY_NAME);

export function getEntry(executable: string, icon: string, args: string): string {
  return `[Desktop Entry]
Type=Application
Name=Home Theater
Comment=Home media server
Comment[ru]=Домашний кинотеатр
TryExec=${executable}
Exec="${executable}"${args}
Icon=${icon}
Categories=AudioVideo;Video;
Terminal=false
`;
}

async function writeEntry(file: string, content: string): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, content);
}

export const linux: Platform = {
  canPickFolder: Bun.which('zenity') !== null || Bun.which('kdialog') !== null,
  async openBrowser(url) {
    await Bun.$`xdg-open ${url}`.quiet().nothrow();
  },
  async pickFolder() {
    const result = Bun.which('zenity')
      ? await Bun.$`zenity --file-selection --directory --title=${WINDOW_TITLE}`.quiet().nothrow()
      : await Bun.$`kdialog --title ${WINDOW_TITLE} --getexistingdirectory ${homedir()}`.quiet().nothrow();

    return result.exitCode === 0 ? result.text().trim() : null;
  },
  async hideDirectory() {},
  async installShortcut(executable, icon) {
    await writeEntry(MENU_FILE, getEntry(executable, icon, ''));
  },
  async removeShortcut() {
    await rm(MENU_FILE, { force: true });
  },
  async setAutostart(executable, icon, isEnabled) {
    if (isEnabled) {
      await writeEntry(AUTOSTART_FILE, getEntry(executable, icon, ' --no-browser'));
    } else {
      await rm(AUTOSTART_FILE, { force: true });
    }
  },
  async hasAutostart() {
    return access(AUTOSTART_FILE).then(
      () => true,
      () => false,
    );
  },
};
