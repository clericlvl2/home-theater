import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const APP_DIR_NAME = 'home-theater';
const PRIVATE_FILE_MODE = 0o600;

export const IS_WINDOWS = process.platform === 'win32';

const DATA_DIR = process.env.HOME_THEATER_DATA ?? getDefaultDataDir();

export const PATHS = {
  data: DATA_DIR,
  state: join(DATA_DIR, 'state.json'),
  downloads: join(DATA_DIR, 'downloads'),
  runtime: join(DATA_DIR, 'runtime'),
  serverData: join(DATA_DIR, 'jellyfin', 'data'),
  serverConfig: join(DATA_DIR, 'jellyfin', 'config'),
  serverCache: join(DATA_DIR, 'jellyfin', 'cache'),
  serverLog: join(DATA_DIR, 'jellyfin', 'log'),
};

export type TitleMatch = { tmdbId: string; name: string; year: number | null; imageUrl?: string | null };
export type Candidate = TitleMatch & { overview?: string };
export type Decision =
  | { status: 'matched'; match: TitleMatch; isManual: boolean }
  | { status: 'unmatched'; candidates: Candidate[]; isManual: boolean }
  | { status: 'filled'; isManual: true };

export type Details = {
  title: string;
  year: number | null;
  genres: string[];
  tags: string[];
  overview: string;
};

export type State = {
  folder: string | null;
  language: string;
  country: string;
  port: number;
  serverPid: number | null;
  adminPassword: string;
  completedSteps: string[];
  isDirectFolder: boolean;
  acceleration: string | null;
  hasSubtitleAccount: boolean;
  decisions: Record<string, Decision>;
  edits: Record<string, Partial<Details>>;
  links: Record<string, string>;
  unreadable: Record<string, string>;
};

/** Reads the saved state, or returns the defaults on the first run. */
export async function loadState(): Promise<State> {
  const locale = new Intl.Locale(Intl.DateTimeFormat().resolvedOptions().locale).maximize();
  const defaults: State = {
    folder: null,
    language: locale.language,
    country: locale.region ?? 'US',
    port: 8096,
    serverPid: null,
    adminPassword: Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString('base64url'),
    completedSteps: [],
    isDirectFolder: false,
    acceleration: null,
    hasSubtitleAccount: false,
    decisions: {},
    edits: {},
    links: {},
    unreadable: {},
  };

  try {
    return { ...defaults, ...(JSON.parse(await readFile(PATHS.state, 'utf8')) as Partial<State>) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return defaults;
    }
    throw error;
  }
}

let pendingSave: Promise<void> = Promise.resolve();

/** Saves the state; parallel calls are written one after another. */
export function saveState(state: State): Promise<void> {
  pendingSave = pendingSave.catch(() => undefined).then(async () => {
    const draft = `${PATHS.state}.new`;
    await mkdir(PATHS.data, { recursive: true });
    await writeFile(draft, JSON.stringify(state, null, 2), { mode: PRIVATE_FILE_MODE });
    if (!IS_WINDOWS) {
      await chmod(draft, PRIVATE_FILE_MODE);
    }
    await rename(draft, PATHS.state);
  });

  return pendingSave;
}

function getDefaultDataDir(): string {
  if (IS_WINDOWS) {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), APP_DIR_NAME);
  }

  return join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), APP_DIR_NAME);
}
