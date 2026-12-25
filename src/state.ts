import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const APP_DIR_NAME = 'home-theater';
const DEFAULT_CONTROL_PORT = 8097;

export const IS_WINDOWS = process.platform === 'win32';

export const DEFAULT_DATA_DIR = getDefaultDataDir();
const CUSTOM_DATA_DIR = process.env.HOME_THEATER_DATA;
const DATA_DIR = resolve(CUSTOM_DATA_DIR ?? DEFAULT_DATA_DIR);

/** With its own data directory, the app writes nothing outside of it. */
export const IS_ISOLATED = CUSTOM_DATA_DIR !== undefined;
export const DATA_ID = getDataId(DATA_DIR);
export const CONTROL_PORT = getNumberSetting('HOME_THEATER_PORT', DEFAULT_CONTROL_PORT);

export const PATHS = {
  data: DATA_DIR,
  app: join(DATA_DIR, 'app'),
  state: join(DATA_DIR, 'state.json'),
  log: join(DATA_DIR, 'home-theater.log'),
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

export type WatchData = {
  isPlayed: boolean;
  playCount: number;
  positionTicks: number;
  lastPlayedAt: string | null;
  isFavorite: boolean;
  isSeriesFavorite: boolean;
};

export type Library = { name: string; path: string };

export type State = {
  appVersion: string | null;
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
  libraries: Library[];
  decisions: Record<string, Decision>;
  edits: Record<string, Partial<Details>>;
  /** Dates when the videos of decisions and edits were first missing. */
  orphans: Record<string, string>;
  /** TMDb ids that were set on Jellyfin items without links. */
  applied: Record<string, string>;
  links: Record<string, string>;
  /** Watch data by source path, until the item of the new link gets it. */
  history: Record<string, WatchData>;
  /** The version of the naming rules that made the decisions. */
  namingRules: number;
  /** Absolute paths of old links that could not be removed. */
  staleLinks: string[];
  unreadable: Record<string, string>;
};

export function getNumberSetting(name: string, defaultValue: number): number {
  const value = Number(process.env[name] || defaultValue);

  return Number.isFinite(value) && value >= 0 ? value : defaultValue;
}

export function getDataId(directory: string): string {
  return Bun.hash(IS_WINDOWS ? directory.toLowerCase() : directory).toString(36);
}

function getDefaultDataDir(): string {
  if (IS_WINDOWS) {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), APP_DIR_NAME);
  }

  return join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), APP_DIR_NAME);
}
