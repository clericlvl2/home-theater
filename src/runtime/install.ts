import { createReadStream, existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

import { exists, renameWithRetry, replaceFile, runParallel, waitForAll } from '../files.ts';
import { IS_WINDOWS, PATHS } from '../state.ts';
import { type Archive, LINUX_WRAPPERS, RUNTIME } from './manifest.ts';

const AR_SIGNATURE_BYTES = 8;
const AR_HEADER_BYTES = 60;
const PARTIAL_CONTENT = 206;
const WINDOWS_TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
/** Lists the archives with which Jellyfin has started at least once. */
const STARTED_FILE = join(PATHS.runtime, 'started.txt');
const ARCHIVE_NAMES = RUNTIME.archives.map(({ url }) => basename(url)).join('\n');
const REMOVE_RETRIES = { maxRetries: 10, retryDelay: 500 };
const RUNTIME_DIRECTORY = /^(?:server|ffmpeg|drivers)-/;

export type InstallStage = 'installing' | 'unpacking' | 'starting';
export type ReportProgress = (stage: InstallStage, percent: number | null) => void;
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
      missing.push({ archive, file: getArchiveFile(archive) });
    }
  }

  if (missing.length > 0) {
    await rm(STARTED_FILE, { force: true });
    report('installing', 0);
    await downloadAll(missing, signal, (percent) => report('installing', percent));
    report('unpacking', null);
    await waitForAll(missing.map((item) => unpack(item, signal)));
  }

  if (!IS_WINDOWS) {
    await writeWrappers();
  }
}

export async function hasStartedBefore(): Promise<boolean> {
  return (await readFile(STARTED_FILE, 'utf8').catch(() => '')) === ARCHIVE_NAMES;
}

/** Records the first successful start and removes the archives. */
export async function confirmRuntime(): Promise<void> {
  if (await hasStartedBefore()) {
    return;
  }

  await replaceFile(STARTED_FILE, ARCHIVE_NAMES);
  for (const archive of RUNTIME.archives) {
    await rm(getArchiveFile(archive), { force: true });
  }
}

/** Unpacks everything again. Uses the archives that are still there. */
export async function reinstallRuntime(signal: AbortSignal, report: ReportProgress): Promise<void> {
  for (const { directory } of RUNTIME.archives) {
    await rm(directory, { recursive: true, force: true, ...REMOVE_RETRIES });
  }
  await installRuntime(signal, report);
}

function getArchiveFile({ url }: Archive): string {
  return join(PATHS.downloads, basename(url));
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

async function unpack({ archive, file }: Download, signal: AbortSignal): Promise<void> {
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

  await flushTree(draft, signal);
  await renameWithRetry(draft, archive.directory);
  if (tarball !== file) {
    await rm(tarball, { force: true });
  }
}

/** Flushes the files: a power loss could leave them empty otherwise. */
async function flushTree(root: string, signal: AbortSignal): Promise<void> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  const directories = entries.filter((entry) => entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name));

  await runParallel(files, signal, (file) => flush(file, IS_WINDOWS ? 'r+' : 'r'));
  if (!IS_WINDOWS) {
    await runParallel([...directories, root], signal, (directory) => flush(directory, 'r'));
  }
}

async function flush(path: string, flags: string): Promise<void> {
  const file = await open(path, flags);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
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
