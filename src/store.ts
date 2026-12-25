import { chmod, mkdir, open, readFile, rename } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';

import { version } from '../package.json';
import { renameWithRetry } from './files.ts';
import { FIRST_NAMING_RULES, LIBRARY_DIR_NAME, NAMING_RULES } from './library/keys.ts';
import { logError } from './log.ts';
import {
  type Candidate,
  type Decision,
  type Details,
  IS_WINDOWS,
  type Library,
  type State,
  type WatchData,
} from './state.ts';

const PRIVATE_FILE_MODE = 0o600;
const DEFAULT_LIBRARY_PORT = 8096;
const DEFAULT_COUNTRY = 'US';
const LAST_PORT = 65535;
const PASSWORD_BYTES = 12;

type Check<Value> = (value: unknown) => value is Value;
type Entries<Value> = { values: Record<string, Value>; dropped: number };

/** Holds the last content of each file that this process read or wrote. */
const savedContent = new Map<string, string>();
let pendingSave: Promise<void> = Promise.resolve();

/** Reads the first valid file: the state, its unfinished draft, a copy. */
export async function loadState(file: string): Promise<State> {
  for (const path of [file, `${file}.new`, `${file}.bak`]) {
    const content = await readContent(path);
    if (content === null) {
      continue;
    }

    const stored = parseObject(content);
    if (!stored) {
      logError(`Damaged file: ${path}`);
      await rename(path, `${path}.damaged`);
      continue;
    }

    const state = readState(stored);
    if (path === file) {
      savedContent.set(file, content);
    } else {
      logError(`The state was restored from ${path}`);
      await saveState(state, file);
    }

    return state;
  }

  return createState();
}

/** Saves the changes. A crash at any step leaves one valid file. */
export function saveState(state: State, file: string): Promise<void> {
  pendingSave = pendingSave.catch(() => undefined).then(async () => {
    const content = JSON.stringify({ ...state, appVersion: version }, null, 2);
    if (savedContent.get(file) === content) {
      return;
    }

    const draft = `${file}.new`;
    await mkdir(dirname(file), { recursive: true });
    await writeDurably(draft, content);
    await renameWithRetry(file, `${file}.bak`).catch(ignoreMissing);
    await renameWithRetry(draft, file);
    await flushDirectory(dirname(file));
    savedContent.set(file, content);
  });

  return pendingSave;
}

export function getLocaleCountry(language: string): string {
  return language === 'ru' ? 'RU' : (getLocale().region ?? DEFAULT_COUNTRY);
}

function createState(): State {
  const { language } = getLocale();

  return {
    appVersion: null,
    folder: null,
    language,
    country: getLocaleCountry(language),
    port: DEFAULT_LIBRARY_PORT,
    serverPid: null,
    adminPassword: Buffer.from(crypto.getRandomValues(new Uint8Array(PASSWORD_BYTES))).toString('base64url'),
    completedSteps: [],
    isDirectFolder: false,
    acceleration: null,
    hasSubtitleAccount: false,
    libraries: [],
    decisions: {},
    edits: {},
    orphans: {},
    applied: {},
    links: {},
    history: {},
    namingRules: NAMING_RULES,
    staleLinks: [],
    unreadable: {},
  };
}

/** Takes the valid fields and entries. The rest gets default values. */
function readState(stored: Record<string, unknown>): State {
  const defaults = createState();
  const pick = <Value>(name: keyof State, check: Check<Value>, defaultValue: Value): Value => {
    const value = stored[name];

    return check(value) ? value : defaultValue;
  };

  const decisions = readEntries(stored.decisions, isDecision);
  const edits = readEntries(stored.edits, isEdit);
  const links = readEntries(stored.links, isText, isInsideLibrary);
  const history = readEntries(stored.history, isWatchData);
  const dropped = decisions.dropped + edits.dropped + links.dropped + history.dropped;
  if (dropped > 0) {
    logError(`Damaged entries in the state: ${dropped}`);
  }

  return {
    appVersion: pick('appVersion', isTextOrNull, null),
    folder: pick('folder', isTextOrNull, null),
    language: pick('language', isText, defaults.language),
    country: pick('country', isText, defaults.country),
    port: pick('port', isPort, defaults.port),
    serverPid: pick('serverPid', isPidOrNull, null),
    adminPassword: pick('adminPassword', isText, defaults.adminPassword),
    completedSteps: pick('completedSteps', isTextList, []),
    isDirectFolder: pick('isDirectFolder', isFlag, false),
    acceleration: pick('acceleration', isTextOrNull, null),
    hasSubtitleAccount: pick('hasSubtitleAccount', isFlag, false),
    libraries: pick('libraries', isLibraryList, []),
    decisions: decisions.values,
    edits: edits.values,
    orphans: readEntries(stored.orphans, isDate).values,
    applied: readEntries(stored.applied, isText).values,
    links: links.values,
    history: history.values,
    namingRules: pick('namingRules', isCount, FIRST_NAMING_RULES),
    staleLinks: pick('staleLinks', isTextList, []).filter(isLibraryLink),
    unreadable: readEntries(stored.unreadable, isText).values,
  };
}

function readEntries<Value>(
  stored: unknown,
  check: Check<Value>,
  isKeyValid: (key: string) => boolean = () => true,
): Entries<Value> {
  const values: Record<string, Value> = {};
  let dropped = 0;
  for (const [key, value] of Object.entries(isObject(stored) ? stored : {})) {
    if (isKeyValid(key) && check(value)) {
      values[key] = value;
    } else {
      dropped += 1;
    }
  }

  return { values, dropped };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || isText(value);
}

function isFlag(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isPort(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0 && Number(value) <= LAST_PORT;
}

function isCount(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 0;
}

function isPidOrNull(value: unknown): value is number | null {
  return value === null || (Number.isInteger(value) && Number(value) > 0);
}

function isDate(value: unknown): value is string {
  return isText(value) && !Number.isNaN(Date.parse(value));
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isLibraryList(value: unknown): value is Library[] {
  return Array.isArray(value) && value.every((item) => isObject(item) && isText(item.name) && isText(item.path));
}

function isYear(value: unknown): value is number | null {
  return value === null || typeof value === 'number';
}

function isMatch(value: unknown): value is Candidate {
  return isObject(value) && isText(value.tmdbId) && isText(value.name) && isYear(value.year);
}

function isDecision(value: unknown): value is Decision {
  if (!isObject(value)) {
    return false;
  }

  switch (value.status) {
    case 'matched':
      return isFlag(value.isManual) && isMatch(value.match);
    case 'unmatched':
      return isFlag(value.isManual) && Array.isArray(value.candidates) && value.candidates.every(isMatch);
    case 'filled':
      return value.isManual === true;
    default:
      return false;
  }
}

function isWatchData(value: unknown): value is WatchData {
  return (
    isObject(value) &&
    [value.isPlayed, value.isFavorite, value.isSeriesFavorite].every(isFlag) &&
    [value.playCount, value.positionTicks].every(isCount) &&
    (value.lastPlayedAt === null || isDate(value.lastPlayedAt))
  );
}

function isEdit(value: unknown): value is Partial<Details> {
  return (
    isObject(value) &&
    [value.title, value.overview].every((text) => text === undefined || typeof text === 'string') &&
    [value.genres, value.tags].every((list) => list === undefined || isTextList(list)) &&
    (value.year === undefined || isYear(value.year))
  );
}

/** Rejects paths that would lead to files outside the library. */
function isInsideLibrary(path: string): boolean {
  return path !== '' && !isAbsolute(path) && !path.split(/[\\/]/).includes('..');
}

/** Rejects links that the app could not have made. */
function isLibraryLink(path: string): boolean {
  const names = path.split(/[\\/]/);

  return isAbsolute(path) && names.slice(0, -1).includes(LIBRARY_DIR_NAME) && !names.includes('..');
}

function parseObject(content: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(content);

    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

async function readContent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    ignoreMissing(error);

    return null;
  }
}

async function writeDurably(path: string, content: string): Promise<void> {
  const output = await open(path, 'w', PRIVATE_FILE_MODE);
  try {
    if (!IS_WINDOWS) {
      await chmod(path, PRIVATE_FILE_MODE);
    }
    await output.writeFile(content);
    await output.sync();
  } finally {
    await output.close();
  }
}

/** Flushes the new names to the disk. Windows cannot open directories. */
async function flushDirectory(path: string): Promise<void> {
  if (IS_WINDOWS) {
    return;
  }

  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function ignoreMissing(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
    throw error;
  }
}

function getLocale(): Intl.Locale {
  return new Intl.Locale(Intl.DateTimeFormat().resolvedOptions().locale).maximize();
}
