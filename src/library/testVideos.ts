import { join } from 'node:path';

import { describeFile, type VideoFile } from './files.ts';

export const TEST_ROOT = join('/', 'media');

export function createVideoFiles(paths: string[], root = TEST_ROOT): VideoFile[] {
  return paths.map((path) => describeFile(root, join(root, path), 1, 1));
}
