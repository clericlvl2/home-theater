import { afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'home-theater-test-'));
process.env.HOME_THEATER_DATA = directory;

afterAll(() => rmSync(directory, { recursive: true, force: true }));
