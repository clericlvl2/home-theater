import { readFile, writeFile } from 'node:fs/promises';

import { version } from './package.json';

const PRODUCT_NAME = 'Home Theater';
const ICON = 'src/assets/icon.ico';
const IS_WINDOWS = process.platform === 'win32';

const PE_OFFSET_POSITION = 0x3c;
const SECTION_COUNT_OFFSET = 0x6;
const OPTIONAL_HEADER_SIZE_OFFSET = 0x14;
const OPTIONAL_HEADER_OFFSET = 0x18;
const SUBSYSTEM_OFFSET = 0x5c;
const SUBSYSTEM_GUI = 2;
const SECTION_HEADER_BYTES = 40;
const SECTION_NAME_BYTES = 8;
const SECTION_SIZE_OFFSET = 16;
const SECTION_START_OFFSET = 20;
const APP_SECTION = '.bun';

const ICON_COUNT_OFFSET = 4;
const ICON_LIST_OFFSET = 6;
const ICON_ENTRY_BYTES = 16;
const ICON_SIZE_OFFSET = 8;
const ICON_START_OFFSET = 12;

export const OUTPUT_FILE = IS_WINDOWS ? 'dist/home-theater-windows-x64.exe' : 'dist/home-theater-linux-x64';

/** Hides the console window: Bun 1.3.11 ignores its own option for this. */
async function hideConsole(path: string): Promise<void> {
  const file = await readFile(path);
  file.writeUInt16LE(SUBSYSTEM_GUI, file.readUInt32LE(PE_OFFSET_POSITION) + SUBSYSTEM_OFFSET);
  await writeFile(path, file);
}

/** Fails without the Windows options: Bun can ignore them silently. */
export async function checkWindowsFile(path: string): Promise<void> {
  const file = await readFile(path);
  const header = file.readUInt32LE(PE_OFFSET_POSITION);
  const sections = readOwnSections(file, header);
  const versionTexts = { ProductName: PRODUCT_NAME, FileDescription: PRODUCT_NAME, FileVersion: `${version}.0` };

  const missing = Object.entries(versionTexts)
    .filter(([name, value]) => !sections.some((section) => hasVersionText(section, name, value)))
    .map(([name]) => name);
  if (file.readUInt16LE(header + SUBSYSTEM_OFFSET) !== SUBSYSTEM_GUI) {
    missing.push('hidden console');
  }
  const images = readIconImages(await readFile(ICON));
  if (!images.every((image) => sections.some((section) => section.includes(image)))) {
    missing.push('icon');
  }

  if (missing.length > 0) {
    throw new Error(`${path} lacks these Windows options: ${missing.join(', ')}`);
  }
}

/** Skips the section with the app code: it has the same name and icon. */
function readOwnSections(file: Buffer, header: number): Buffer[] {
  const count = file.readUInt16LE(header + SECTION_COUNT_OFFSET);
  const start = header + OPTIONAL_HEADER_OFFSET + file.readUInt16LE(header + OPTIONAL_HEADER_SIZE_OFFSET);

  return Array.from({ length: count }, (_, index) => start + index * SECTION_HEADER_BYTES)
    .filter((position) => {
      const name = file.toString('latin1', position, position + SECTION_NAME_BYTES);

      return name.replaceAll('\0', '') !== APP_SECTION;
    })
    .map((position) => {
      const dataStart = file.readUInt32LE(position + SECTION_START_OFFSET);

      return file.subarray(dataStart, dataStart + file.readUInt32LE(position + SECTION_SIZE_OFFSET));
    });
}

/** Finds a name followed by its value, with only zeros between them. */
function hasVersionText(section: Buffer, name: string, value: string): boolean {
  const key = Buffer.from(`${name}\0`, 'utf16le');
  const text = Buffer.from(`${value}\0`, 'utf16le');
  for (let found = section.indexOf(key); found !== -1; found = section.indexOf(key, found + 1)) {
    let position = found + key.length;
    while (section[position] === 0) {
      position += 1;
    }
    if (section.subarray(position, position + text.length).equals(text)) {
      return true;
    }
  }

  return false;
}

function readIconImages(icon: Buffer): Buffer[] {
  return Array.from({ length: icon.readUInt16LE(ICON_COUNT_OFFSET) }, (_, index) => {
    const entry = ICON_LIST_OFFSET + index * ICON_ENTRY_BYTES;
    const start = icon.readUInt32LE(entry + ICON_START_OFFSET);

    return icon.subarray(start, start + icon.readUInt32LE(entry + ICON_SIZE_OFFSET));
  });
}

if (import.meta.main) {
  await Bun.build({
    entrypoints: ['src/main.ts'],
    minify: true,
    compile: {
      target: IS_WINDOWS ? 'bun-windows-x64' : 'bun-linux-x64',
      outfile: OUTPUT_FILE,
      windows: { icon: ICON, title: PRODUCT_NAME, description: PRODUCT_NAME, version },
    },
  });

  if (IS_WINDOWS) {
    await hideConsole(OUTPUT_FILE);
    await checkWindowsFile(OUTPUT_FILE);
  }
  console.log(OUTPUT_FILE);
}
