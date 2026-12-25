import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';

import { getErrorCode, isSamePath } from '../files.ts';
import { PATHS } from '../state.ts';
import { LIBRARY_DIR_NAME } from './keys.ts';

export { LIBRARY_DIR_NAME };

const VIDEO_EXTENSIONS = new Set([
  '.mkv', '.mp4', '.m4v', '.avi', '.mov', '.ts', '.m2ts', '.webm', '.wmv', '.mpg',
  '.mpeg', '.mts', '.vob', '.flv', '.divx', '.ogm',
]);
const IGNORED_DIRECTORIES = new Set([
  LIBRARY_DIR_NAME.toLowerCase(), '$recycle.bin', 'system volume information', 'lost+found', 'video_ts', 'appdata',
  'node_modules',
]);
const SYSTEM_DIRECTORIES = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'recovery',
  'proc', 'sys', 'dev', 'run', 'snap', 'boot', 'usr', 'var', 'etc', 'opt', 'tmp',
]);
const MISSING_FILE_ERRORS = new Set(['ENOENT', 'ENOTDIR']);
const SAMPLE_PATTERN = /(?:^|[^\p{L}\p{N}])sample(?:[^\p{L}\p{N}]|$)/iu;
const SAMPLE_MAX_BYTES = 200 * 1024 * 1024;

export type VideoFile = {
  path: string;
  relativePath: string;
  fileName: string;
  folderName: string | null;
  size: number;
  modifiedAt: number;
};

export type SkipReason = 'access' | 'link' | 'exists' | 'unreadable' | 'waiting';
export type Skipped = { path: string; reason: SkipReason };
export type FileScan = { files: VideoFile[]; skipped: Skipped[] };

/** Finds videos. Throws only if the root itself cannot be read. */
export async function listVideoFiles(root: string, signal?: AbortSignal): Promise<FileScan> {
  const scan: FileScan = { files: [], skipped: [] };
  await walk(root, root, scan, signal);
  sortFiles(scan.files);

  return scan;
}

export function sortFiles(files: VideoFile[]): VideoFile[] {
  return files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

export function describeFile(root: string, path: string, size: number, modifiedAt: number): VideoFile {
  const directory = dirname(path);

  return {
    path,
    relativePath: relative(root, path),
    fileName: basename(path),
    folderName: isSamePath(directory, root) ? null : basename(directory),
    size,
    modifiedAt,
  };
}

/** Trusts a missing file only if the directory above can be read. */
export async function isDeleted(folder: string, path: string): Promise<boolean> {
  try {
    await stat(path);

    return false;
  } catch (error) {
    if (!MISSING_FILE_ERRORS.has(getErrorCode(error))) {
      return false;
    }
  }

  const root = resolve(folder);
  for (let directory = dirname(path); directory.length >= root.length; directory = dirname(directory)) {
    try {
      await readdir(directory);

      return true;
    } catch (error) {
      if (!MISSING_FILE_ERRORS.has(getErrorCode(error)) || directory === dirname(directory)) {
        return false;
      }
    }
  }

  return false;
}

export function isVideoName(name: string): boolean {
  return VIDEO_EXTENSIONS.has(extname(name).toLowerCase());
}

async function walk(root: string, directory: string, scan: FileScan, signal?: AbortSignal): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });

  for (const entry of entries) {
    signal?.throwIfAborted();
    const path = join(directory, entry.name);

    try {
      if (entry.isDirectory()) {
        if (!(await isIgnored(directory, entry.name))) {
          await walk(root, path, scan, signal);
        }
      } else if (entry.isFile() && isVideoName(entry.name)) {
        const { size, mtimeMs } = await stat(path);
        if (!SAMPLE_PATTERN.test(entry.name) || size >= SAMPLE_MAX_BYTES) {
          scan.files.push(describeFile(root, path, size, mtimeMs));
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (getErrorCode(error) !== 'ENOENT') {
        scan.skipped.push({ path, reason: 'access' });
      }
    }
  }
}

async function isIgnored(directory: string, name: string): Promise<boolean> {
  const lowerName = name.toLowerCase();
  if (name.startsWith('.') || IGNORED_DIRECTORIES.has(lowerName) || isSamePath(join(directory, name), PATHS.data)) {
    return true;
  }

  return SYSTEM_DIRECTORIES.has(lowerName) && isDriveRoot(directory);
}

/** Recognizes a drive by a parent directory on another device. */
async function isDriveRoot(directory: string): Promise<boolean> {
  const parent = dirname(directory);
  if (parent === directory) {
    return true;
  }

  const [current, above] = await Promise.all([stat(directory), stat(parent)]);

  return current.dev !== above.dev;
}
