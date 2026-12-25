import { mkdir, open } from 'node:fs/promises';

const LINUX_FILE = 'dist/home-theater-linux-x64';
const WINDOWS_FILE = 'dist/home-theater-windows-x64.exe';

const PE_OFFSET_POSITION = 0x3c;
const SUBSYSTEM_OFFSET = 0x5c;
const SUBSYSTEM_GUI = 2;
const SUBSYSTEM_CONSOLE = 3;

/**
 * Marks a Windows executable as a GUI program, so that it starts without a console window.
 * Bun sets this flag only when it runs on Windows.
 */
async function hideConsole(path: string): Promise<void> {
  const file = await open(path, 'r+');
  try {
    const buffer = Buffer.alloc(4);
    await file.read(buffer, 0, 4, PE_OFFSET_POSITION);
    const position = buffer.readUInt32LE() + SUBSYSTEM_OFFSET;

    await file.read(buffer, 0, 2, position);
    if (buffer.readUInt16LE() !== SUBSYSTEM_CONSOLE) {
      throw new Error(`Unexpected subsystem in ${path}`);
    }
    buffer.writeUInt16LE(SUBSYSTEM_GUI);
    await file.write(buffer, 0, 2, position);
  } finally {
    await file.close();
  }
}

await mkdir('dist', { recursive: true });
await Bun.$`bun build --compile --minify --target=bun-linux-x64 src/main.ts --outfile ${LINUX_FILE}`;
await Bun.$`bun build --compile --minify --target=bun-windows-x64 src/main.ts --outfile ${WINDOWS_FILE}`;
await hideConsole(WINDOWS_FILE);
