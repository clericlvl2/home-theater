import { createReadStream, existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

import { exists, renameWithRetry, waitForAll } from '../files.ts';
import { IS_WINDOWS, PATHS } from '../state.ts';
import { type Archive, LINUX_WRAPPERS, RUNTIME } from './manifest.ts';

const AR_SIGNATURE_BYTES = 8;
const AR_HEADER_BYTES = 60;
const PARTIAL_CONTENT = 206;
const WINDOWS_TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
const RUNTIME_DIRECTORY = /^(?:server|ffmpeg|drivers)-/;

export type InstallStage = 'installing' | 'unpacking';
type ReportProgress = (stage: InstallStage, percent: number | null) => void;
type Download = { archive: Archive; file: string };

/** Marks the errors that an internet connection may fix. */
export class DownloadError extends Error {}

export function isRuntimeInstalled(): boolean {
  return RUNTIME.archives.every(({ directory }) => existsSync(directory));
}

export async function installRuntime(signal: AbortSignal, report: ReportProgress): Promise<void> {
  const missing: Download[] = [];
  for (const archive of RUNTIME.archives) {
    if (!(await exists(archive.directory))) {
      missing.push({ archive, file: join(PATHS.downloads, basename(archive.url)) });
    }
  }

  if (missing.length > 0) {
    report('installing', 0);
    await downloadAll(missing, signal, (percent) => report('installing', percent));
    report('unpacking', null);
    await waitForAll(missing.map(unpack));
  }

  if (!IS_WINDOWS) {
    await writeWrappers();
  }
}

/** Removes the directories of earlier versions. */
export async function removeOldRuntime(): Promise<void> {
  const current = new Set(RUNTIME.archives.map(({ directory }) => basename(directory)));
  for (const name of await readdir(PATHS.runtime)) {
    if (RUNTIME_DIRECTORY.test(name) && !current.has(name)) {
      await rm(join(PATHS.runtime, name), { recursive: true, force: true });
    }
  }
}

/** Stops the other downloads after an error, to let the user retry. */
async function downloadAll(downloads: Download[], signal: AbortSignal, report: (percent: number) => void): Promise<void> {
  await mkdir(PATHS.downloads, { recursive: true });
  const failure = new AbortController();
  const anySignal = AbortSignal.any([signal, failure.signal]);
  const totalBytes = downloads.reduce((sum, { archive }) => sum + archive.bytes, 0);
  const loaded = downloads.map(() => 0);

  await waitForAll(
    downloads.map(async ({ archive, file }, index) => {
      try {
        await download(archive, file, anySignal, (bytes) => {
          loaded[index] = bytes;
          report(Math.floor((loaded.reduce((sum, value) => sum + value, 0) / totalBytes) * 100));
        });
      } catch (error) {
        failure.abort(error);
        throw failure.signal.reason;
      }
    }),
  );
}

/** Sets the library path for ffmpeg only: it would break Jellyfin. */
async function writeWrappers(): Promise<void> {
  const { directory, tools, toolsDirectory, libraries } = LINUX_WRAPPERS;
  await mkdir(directory, { recursive: true });

  for (const tool of tools) {
    const script = `#!/bin/sh\nLD_LIBRARY_PATH='${libraries}' LIBVA_DRIVERS_PATH='${join(libraries, 'dri')}' exec '${join(toolsDirectory, tool)}' "$@"\n`;
    await writeFile(join(directory, tool), script, { mode: 0o755 });
  }
}

async function unpack({ archive, file }: Download): Promise<void> {
  const draft = `${archive.directory}.new`;
  await rm(draft, { recursive: true, force: true });
  await mkdir(draft, { recursive: true });

  const tarball = extname(file) === '.deb' ? await extractDebData(file) : file;
  const child = Bun.spawn([IS_WINDOWS ? WINDOWS_TAR : 'tar', '-xf', tarball, '-C', draft], {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
    windowsHide: true,
  });
  const errors = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) {
    throw new Error(`Cannot unpack ${basename(file)}: ${errors}`);
  }

  await renameWithRetry(draft, archive.directory);
  await rm(file, { force: true });
  await rm(tarball, { force: true });
}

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

/** Downloads the missing rest of a file and checks the whole file. */
async function download(
  { url, bytes, sha256 }: Archive,
  file: string,
  signal: AbortSignal,
  reportBytes: (bytes: number) => void,
): Promise<void> {
  const size = await getSize(file);
  if (size !== bytes) {
    await downloadRest(url, file, size < bytes ? size : 0, signal, reportBytes);
  }
  if ((await getSize(file)) < bytes) {
    throw new DownloadError(`Connection lost: ${url}`);
  }

  if ((await hashFile(file)) !== sha256) {
    await rm(file, { force: true });
    throw new DownloadError(`Checksum mismatch: ${basename(file)}`);
  }
  reportBytes(bytes);
}

async function downloadRest(
  url: string,
  file: string,
  start: number,
  signal: AbortSignal,
  reportBytes: (bytes: number) => void,
): Promise<void> {
  const headers: Record<string, string> = start > 0 ? { Range: `bytes=${start}-` } : {};
  const response = await fetch(url, { headers, signal }).catch((error: unknown) => {
    throw toDownloadError(url, error);
  });
  if (!response.ok || !response.body) {
    throw new DownloadError(`Cannot download ${url}: HTTP ${response.status}`);
  }

  const isResumed = response.status === PARTIAL_CONTENT;
  const output = await open(file, isResumed ? 'a' : 'w');
  const reader = response.body.getReader();
  let loaded = isResumed ? start : 0;
  try {
    for (;;) {
      const { done, value } = await reader.read().catch((error: unknown) => {
        throw toDownloadError(url, error);
      });
      if (done) {
        break;
      }
      await output.write(value);
      loaded += value.byteLength;
      reportBytes(loaded);
    }
  } finally {
    await output.close();
  }
}

function toDownloadError(url: string, error: unknown): DownloadError {
  return new DownloadError(`Cannot download ${url}: ${error instanceof Error ? error.message : String(error)}`);
}

async function getSize(file: string): Promise<number> {
  return (await stat(file).catch(() => null))?.size ?? 0;
}

async function hashFile(file: string): Promise<string> {
  const hash = new Bun.CryptoHasher('sha256');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
  }

  return hash.digest('hex');
}
