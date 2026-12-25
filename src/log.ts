import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

import { PATHS } from './state.ts';

const MAX_LOG_BYTES = 1024 * 1024;

/** Writes at once, because the process may exit right after an error. */
export function logError(error: unknown, file = PATHS.log): void {
  console.error(error);
  const text = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error);

  try {
    mkdirSync(dirname(file), { recursive: true });
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= MAX_LOG_BYTES) {
      renameSync(file, `${file}.old`);
    }
    appendFileSync(file, `${new Date().toISOString()} ${text}\n`);
  } catch (failure) {
    console.error(failure);
  }
}
