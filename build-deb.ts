import { chmod, copyFile, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { OUTPUT_FILE } from './build.ts';
import { version } from './package.json';
import { getEntry } from './src/platform/linux.ts';
import { PACKAGE } from './src/platform/package.ts';

const PACKAGE_FILE = `${OUTPUT_FILE}.deb`;
const DIRECTORY_MODE = 0o755;
const FILE_MODE = 0o644;
const KIB = 1024;
/** Not in Depends: later systems rename these, which would block it. */
const RECOMMENDED = [
  'libicu78 | libicu76 | libicu74 | libicu72 | libicu70',
  'libssl3t64 | libssl3',
  'zenity | kdialog',
];

const root = await mkdtemp(join(tmpdir(), 'home-theater-deb-'));

async function makePath(path: string): Promise<string> {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true, mode: DIRECTORY_MODE });

  return target;
}

async function add(source: string, path: string, mode = FILE_MODE): Promise<void> {
  const target = await makePath(path);
  await copyFile(source, target);
  await chmod(target, mode);
}

async function write(path: string, content: string): Promise<void> {
  await writeFile(await makePath(path), content, { mode: FILE_MODE });
}

if (process.platform !== 'linux') {
  throw new Error('The package can only be built on Linux');
}

process.umask(0o022);
await chmod(root, DIRECTORY_MODE);
await add(OUTPUT_FILE, PACKAGE.executable, DIRECTORY_MODE);
await add('src/assets/icon.png', `${PACKAGE.iconDirectory}/256x256/apps/${PACKAGE.name}.png`);
await add('src/assets/icon.svg', `${PACKAGE.iconDirectory}/scalable/apps/${PACKAGE.name}.svg`);
await add('LICENSE', `${PACKAGE.documents}/copyright`);
await write(PACKAGE.menuFile, getEntry(PACKAGE.executable, PACKAGE.name, ''));
await symlink(PACKAGE.executable, await makePath(PACKAGE.command));
await write(
  '/DEBIAN/control',
  `Package: ${PACKAGE.name}
Version: ${version}
Architecture: amd64
Maintainer: clericlvl2 <54573430+clericlvl2@users.noreply.github.com>
Installed-Size: ${Math.ceil(Bun.file(OUTPUT_FILE).size / KIB)}
Depends: libc6 (>= 2.25), libstdc++6, ca-certificates, xdg-utils, xz-utils
Recommends: ${RECOMMENDED.join(', ')}
Section: video
Priority: optional
Homepage: https://github.com/clericlvl2/home-theater
Description: Launcher and control page for a local Jellyfin server
 Downloads Jellyfin and ffmpeg, configures the server and builds the library
 from one folder.
`,
);

await Bun.$`dpkg-deb --root-owner-group -Zxz --build ${root} ${PACKAGE_FILE}`.quiet();
console.log(PACKAGE_FILE);
