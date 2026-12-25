import { access, open, rename } from 'node:fs/promises';
import { resolve } from 'node:path';

import { IS_WINDOWS } from './state.ts';

const MAX_PARALLEL = 4;
const RENAME_TIMEOUT_MS = 30_000;
const RENAME_RETRY_MS = 500;
const LOCKED_FILE_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);

export async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** Repeats the rename: an antivirus may hold new files for seconds. */
export async function renameWithRetry(from: string, to: string, timeoutMs = RENAME_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!LOCKED_FILE_ERRORS.has(getErrorCode(error)) || Date.now() >= deadline) {
        throw error;
      }
      await Bun.sleep(RENAME_RETRY_MS);
    }
  }
}

/** Replaces a file in one step: a crash must not leave half of it. */
export async function replaceFile(path: string, content: string | Uint8Array): Promise<void> {
  const draft = `${path}.new`;
  const output = await open(draft, 'w');
  try {
    await output.writeFile(content);
    await output.sync();
  } finally {
    await output.close();
  }
  await renameWithRetry(draft, path);
}

export function getErrorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? '';
}

export function isSamePath(left: string, right: string): boolean {
  return toComparablePath(left) === toComparablePath(right);
}

export function toComparablePath(path: string): string {
  const normalized = resolve(path);

  return IS_WINDOWS ? normalized.toLowerCase() : normalized;
}

/** Runs a few actions at a time. After an error, starts no new ones. */
export async function runParallel<Item>(
  items: Item[],
  signal: AbortSignal,
  action: (item: Item) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  const runNext = async (): Promise<void> => {
    try {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        signal.throwIfAborted();
        await action(item);
      }
    } catch (error) {
      queue.length = 0;
      throw error;
    }
  };

  await waitForAll(Array.from({ length: Math.min(MAX_PARALLEL, queue.length) }, runNext));
}

/** Waits for every action, so that none continues after an error. */
export async function waitForAll(actions: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(actions);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) {
    throw failed.reason;
  }
}
