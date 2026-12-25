import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, relative } from 'node:path';

export const LIBRARY_DIR_NAME = '_HomeTheater';

const VIDEO_EXTENSIONS = new Set([
  '.mkv', '.mp4', '.m4v', '.avi', '.mov', '.ts', '.m2ts', '.webm', '.wmv', '.mpg',
]);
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

/** Lists the video files under a folder, skipping the library, hidden folders and samples. */
export async function listVideoFiles(root: string): Promise<VideoFile[]> {
  const files: VideoFile[] = [];
  await walk(root, root, files);

  return files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

async function walk(root: string, directory: string, files: VideoFile[]): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });

  for (const entry of entries) {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      if (entry.name !== LIBRARY_DIR_NAME && !entry.name.startsWith('.')) {
        await walk(root, path, files);
      }
      continue;
    }

    if (!entry.isFile() || !VIDEO_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      continue;
    }

    const info = await stat(path);
    if (SAMPLE_PATTERN.test(entry.name) && info.size < SAMPLE_MAX_BYTES) {
      continue;
    }

    files.push({
      path,
      relativePath: relative(root, path),
      fileName: entry.name,
      folderName: directory === root ? null : basename(dirname(path)),
      size: info.size,
      modifiedAt: info.mtimeMs,
    });
  }
}
