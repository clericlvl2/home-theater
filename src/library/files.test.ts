import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { PATHS } from '../state.ts';
import { listVideoFiles } from './files.ts';

test('stops the scan on the signal', async () => {
  await mkdir(PATHS.data, { recursive: true });
  const folder = await mkdtemp(join(PATHS.data, 'scan-'));
  await mkdir(join(folder, 'inner'));
  await writeFile(join(folder, 'inner', 'Heat.mkv'), '');

  expect((await listVideoFiles(folder, new AbortController().signal)).files).toHaveLength(1);
  expect(listVideoFiles(folder, AbortSignal.abort(new Error('stopped')))).rejects.toThrow('stopped');
});
