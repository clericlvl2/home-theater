import { join, sep } from 'node:path';

import { describeFile, type VideoFile } from './files.ts';
import names from './fixtures/v0.1.0.json';

export const TEST_ROOT = join('/', 'media');

/** Names that v0.1.0 gave to files, with the separators of the system. */
export const OLD_NAMES = JSON.parse(JSON.stringify(names).replaceAll('/', JSON.stringify(sep).slice(1, -1))) as typeof names;

/** Converts a path or a key to the separators of the system. */
export function toNative(text: string): string {
  return text.replaceAll('/', sep);
}

export function createVideoFiles(paths: string[], root = TEST_ROOT): VideoFile[] {
  return paths.map((path) => describeFile(root, join(root, path), 1, 1));
}
