import { createReadStream } from 'node:fs';
import { access, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

import { IS_WINDOWS, PATHS } from '../state.ts';
import { type Archive, LINUX_WRAPPERS, RUNTIME } from './manifest.ts';

const AR_SIGNATURE_BYTES = 8;
const AR_HEADER_BYTES = 60;
const WINDOWS_TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');

type ReportProgress = (loadedBytes: number, totalBytes: number) => void;

/** Downloads, verifies and unpacks Jellyfin and ffmpeg unless they are already installed. */
export async function installRuntime(reportProgress: ReportProgress): Promise<void> {
  const missing: Archive[] = [];
  for (const archive of RUNTIME.archives) {
    if (!(await exists(archive.directory))) {
      missing.push(archive);
    }
  }

  const totalBytes = missing.reduce((sum, archive) => sum + archive.bytes, 0);
  const loaded = missing.map(() => 0);

  await Promise.all(
    missing.map((archive, index) =>
      installArchive(archive, (bytes) => {
        loaded[index] = bytes;
        reportProgress(loaded.reduce((sum, value) => sum + value, 0), totalBytes);
      }),
    ),
  );

  if (!IS_WINDOWS) {
    await writeWrappers();
  }
}

/**
 * Writes ffmpeg launchers that load the bundled GPU drivers.
 * The variable is set here, not for Jellyfin: its .NET runtime needs the system libraries.
 */
async function writeWrappers(): Promise<void> {
  const { directory, tools, toolsDirectory, libraries } = LINUX_WRAPPERS;
  await mkdir(directory, { recursive: true });

  for (const tool of tools) {
    const script = `#!/bin/sh\nLD_LIBRARY_PATH='${libraries}' LIBVA_DRIVERS_PATH='${join(libraries, 'dri')}' exec '${join(toolsDirectory, tool)}' "$@"\n`;
    await writeFile(join(directory, tool), script, { mode: 0o755 });
  }
}

async function installArchive(archive: Archive, reportBytes: (bytes: number) => void): Promise<void> {
  const file = join(PATHS.downloads, basename(archive.url));
  await mkdir(PATHS.downloads, { recursive: true });

  if (!(await exists(file)) || (await hashFile(file)) !== archive.sha256) {
    await download(archive.url, file, reportBytes);
    if ((await hashFile(file)) !== archive.sha256) {
      await rm(file);
      throw new Error(`Checksum mismatch: ${basename(file)}`);
    }
  }
  reportBytes(archive.bytes);

  const draft = `${archive.directory}.new`;
  await rm(draft, { recursive: true, force: true });
  await mkdir(draft, { recursive: true });

  const tarball = extname(file) === '.deb' ? await extractDebData(file) : file;
  const unpack = Bun.spawn([IS_WINDOWS ? WINDOWS_TAR : 'tar', '-xf', tarball, '-C', draft], {
    stdout: 'ignore',
    stderr: 'pipe',
  });
  if ((await unpack.exited) !== 0) {
    throw new Error(`Cannot unpack ${basename(file)}: ${await new Response(unpack.stderr).text()}`);
  }

  await rename(draft, archive.directory);
  await rm(file);
  await rm(tarball, { force: true });
}

/** Saves the data archive of a .deb package next to it and returns its path. */
async function extractDebData(file: string): Promise<string> {
  const content = await readFile(file);
  let offset = AR_SIGNATURE_BYTES;

  while (offset < content.length) {
    const name = content.toString('ascii', offset, offset + 16).trim().replace(/\/$/, '');
    const size = Number(content.toString('ascii', offset + 48, offset + 58).trim());
    const start = offset + AR_HEADER_BYTES;

    if (name.startsWith('data.tar')) {
      const tarball = join(PATHS.downloads, `${basename(file)}.${name}`);
      await writeFile(tarball, content.subarray(start, start + size));

      return tarball;
    }
    offset = start + size + (size % 2);
  }

  throw new Error(`No data archive in ${basename(file)}`);
}

async function download(url: string, file: string, reportBytes: (bytes: number) => void): Promise<void> {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Cannot download ${url}: HTTP ${response.status}`);
  }

  const output = await open(file, 'w');
  let loaded = 0;
  try {
    for await (const chunk of response.body) {
      await output.write(chunk);
      loaded += chunk.byteLength;
      reportBytes(loaded);
    }
  } finally {
    await output.close();
  }
}

async function hashFile(file: string): Promise<string> {
  const hash = new Bun.CryptoHasher('sha256');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
  }

  return hash.digest('hex');
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}
