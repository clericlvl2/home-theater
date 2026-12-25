import { join } from 'node:path';

import {
  canLinkFiles,
  type FolderError,
  getFolderError,
  getLocalAddresses,
  getSpaceWarning,
  isFilmDatabaseAvailable,
  type SetupWarning,
} from './checks.ts';
import { callJellyfin, type Session } from './jellyfin/client.ts';
import { applyEdits, findItem, getChanges, type LibraryItem, listItems, toDetails, unlockItem } from './jellyfin/details.ts';
import { removeLibraries, setUpServer } from './jellyfin/setup.ts';
import { checkSubtitleAccount, enableSubtitles, installSubtitlePlugin } from './jellyfin/subtitles.ts';
import { LIBRARY_DIR_NAME } from './library/files.ts';
import { getShorterTitles, MAX_CANDIDATES, searchCandidates, toTitleMatch, type Unit } from './library/match.ts';
import { removeAllLinks, syncLibrary } from './library/sync.ts';
import { installExecutable, platform } from './platform/index.ts';
import { installRuntime } from './runtime/install.ts';
import { type Server, startServer, stopServer } from './runtime/process.ts';
import { enableAutoSignIn } from './runtime/signIn.ts';
import { type Candidate, type Details, saveState, type State, type TitleMatch } from './state.ts';

const SYNC_INTERVAL_MS = 60_000;
/** Jellyfin scans new links in the background, so edits of a moved video are applied a little later. */
const QUICK_SYNC_INTERVAL_MS = 5_000;
const QUICK_SYNCS_AFTER_SAVE = 12;
const LOCAL_ADDRESS = '127.0.0.1';
const THUMBNAIL_HEIGHT = 132;
const COVER_HEIGHT = 600;

type Phase = 'setup' | 'installing' | 'starting' | 'matching' | 'updating' | 'ready' | 'stopping' | 'failed';
type Failure = { reason: 'download' | 'folder' | 'other'; details: string };

export type AppStatus = {
  app: 'home-theater';
  phase: Phase;
  progress: number | null;
  failure: Failure | null;
  notice: 'folder' | 'empty' | 'database' | null;
  folder: string | null;
  language: string;
  urls: string[];
  isLocalOnly: boolean;
  hasSubtitleAccount: boolean;
  hasAutostart: boolean;
  canAutostart: boolean;
};

export type ConfigureResult = { error: FolderError | null; warnings: SetupWarning[]; isStarted: boolean };

export type VideoEntry = { key: string; kind: Unit['kind']; title: string; isMatched: boolean };
export type CatalogEntry = VideoEntry & { imageUrl: string | null };
export type VideoDetails = CatalogEntry & { tmdbId: string | null; details: Details };

/** Owns the Jellyfin process and the library, and answers the control page. */
export class App {
  private phase: Phase = 'setup';
  private progress: number | null = null;
  private failure: Failure | null = null;
  private notice: AppStatus['notice'] = null;
  private server: Server | null = null;
  private session: Session | null = null;
  private units: Unit[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private executable: string | null = null;
  private hasAutostart = false;
  private quickSyncs = 0;

  constructor(private readonly state: State) {}

  /** Prepares the shortcut and starts the server when the folder is already chosen. */
  async start(): Promise<void> {
    this.executable = await installExecutable();
    if (this.executable) {
      await platform.installShortcut(this.executable);
    }
    this.hasAutostart = await platform.hasAutostart();

    if (this.state.folder) {
      this.launchInBackground();
    }
  }

  /** Starts the server again after a failure. */
  retry(): void {
    this.launchInBackground();
  }

  /** Applies the folder and language; warnings stop it until the user confirms them. */
  async configure(folder: string, language: string, isConfirmed: boolean): Promise<ConfigureResult> {
    const error = await getFolderError(folder);
    if (error) {
      return { error, warnings: [], isStarted: false };
    }

    const { state } = this;
    const canLink = await canLinkFiles(folder);
    const spaceWarning = state.folder ? null : await getSpaceWarning();
    const warnings: SetupWarning[] = [
      ...(spaceWarning ? [spaceWarning] : []),
      ...(canLink || (state.folder === folder && state.isDirectFolder) ? [] : [{ kind: 'single-list' } as const]),
    ];
    if (warnings.length > 0 && !isConfirmed) {
      return { error: null, warnings, isStarted: false };
    }

    this.phase = this.server ? 'updating' : 'installing';
    this.launchInBackground(() => this.applyFolder(folder, language, canLink));

    return { error: null, warnings: [], isStarted: true };
  }

  /** Lists the catalogue; versions of one film or parts of one series make one entry. */
  async getVideos(): Promise<CatalogEntry[]> {
    const entries = new Map<string, Unit>();
    for (const unit of this.units) {
      const decision = this.state.decisions[unit.key];
      const id = decision?.status === 'matched' ? `${unit.kind}:${decision.match.tmdbId}` : unit.key;
      if (!entries.has(id) || this.state.edits[unit.key]) {
        entries.set(id, unit);
      }
    }

    const items = await listItems(this.getSession()).catch((error: Error) => {
      console.error(error);

      return [];
    });

    return [...entries.values()].map((unit) => ({ ...this.describeUnit(unit), imageUrl: this.getImageUrl(unit, items, THUMBNAIL_HEIGHT) }));
  }

  /** Returns the catalogue fields of a video. */
  async getDetails(key: string): Promise<VideoDetails> {
    const unit = this.getUnit(key);
    const items = await listItems(this.getSession());

    return {
      ...this.describeUnit(unit),
      imageUrl: this.getImageUrl(unit, items, COVER_HEIGHT),
      tmdbId: this.getMatch(unit)?.tmdbId ?? null,
      details: this.readDetails(unit, items),
    };
  }

  /** Searches the film database by a title typed by the user, then by its shorter forms. */
  async search(key: string, title: string): Promise<Candidate[]> {
    const { kind } = this.getUnit(key);
    for (const variant of getShorterTitles(title)) {
      const candidates = await searchCandidates(this.getSession(), kind, variant, null, this.state.language);
      if (candidates.length > 0) {
        return candidates.slice(0, MAX_CANDIDATES).map(({ similarity: _, ...candidate }) => candidate);
      }
    }
    if (!(await isFilmDatabaseAvailable())) {
      throw new Error('Film database is not available');
    }

    return [];
  }

  /** Saves the fields that the user changed and the film chosen in the database, if any. */
  async save(key: string, chosen: Candidate | null, details: Details): Promise<void> {
    await this.enqueue(async () => {
      const { state } = this;
      const unit = this.getUnit(key);
      const { isMatched } = this.describeUnit(unit);
      const previous = { decisions: { ...state.decisions }, edits: { ...state.edits } };

      try {
        if (chosen) {
          await this.changeMatch(unit, chosen, details);
        } else {
          const items = isMatched ? await listItems(this.getSession()) : [];
          const changes = isMatched ? getChanges(this.readDetails(unit, items), details) : details;
          if (!isMatched) {
            state.decisions[key] = { status: 'filled', isManual: true };
          }
          if (Object.keys(changes).length > 0) {
            state.edits[key] = { ...state.edits[key], ...changes };
          }
        }
        await this.sync();
        await saveState(state);
      } catch (error) {
        Object.assign(state, previous);
        throw error;
      }

      this.quickSyncs = QUICK_SYNCS_AFTER_SAVE;
      this.scheduleSync();
    });
  }

  /** Connects an OpenSubtitles account and tells whether its login and password are right. */
  async connectSubtitles(account: { username: string; password: string }): Promise<{ isConnected: boolean }> {
    return this.enqueue(async () => {
      if (!this.session) {
        throw new Error('Server is not running');
      }
      if (await installSubtitlePlugin(this.session)) {
        await this.halt();
        await this.launch();
      }
      if (!(await checkSubtitleAccount(this.session, account))) {
        return { isConnected: false };
      }

      await enableSubtitles(this.session, this.state, account);
      this.state.hasSubtitleAccount = true;
      await saveState(this.state);

      return { isConnected: true };
    });
  }

  async setAutostart(isEnabled: boolean): Promise<void> {
    if (this.executable) {
      await platform.setAutostart(this.executable, isEnabled);
      this.hasAutostart = isEnabled;
    }
  }

  /** Stops Jellyfin after the current work is done. */
  async stop(): Promise<void> {
    await this.enqueue(async () => {
      this.phase = 'stopping';
      await this.halt();
    });
  }

  getStatus(): AppStatus {
    const { state } = this;
    const addresses = getLocalAddresses();

    return {
      app: 'home-theater',
      phase: this.phase,
      progress: this.progress,
      failure: this.failure,
      notice: this.notice,
      folder: state.folder,
      language: state.language,
      urls: (addresses.length > 0 ? addresses : [LOCAL_ADDRESS]).map((address) => `http://${address}:${state.port}`),
      isLocalOnly: addresses.length === 0,
      hasSubtitleAccount: state.hasSubtitleAccount,
      hasAutostart: this.hasAutostart,
      canAutostart: this.executable !== null,
    };
  }

  private getUnit(key: string): Unit {
    const unit = this.units.find((item) => item.key === key);
    if (!unit) {
      throw new Error('Video is not in the library');
    }

    return unit;
  }

  private getSession(): Session {
    if (!this.session) {
      throw new Error('Server is not running');
    }

    return this.session;
  }

  private getMatch({ key }: Unit): TitleMatch | null {
    const decision = this.state.decisions[key];

    return decision?.status === 'matched' ? decision.match : null;
  }

  /** Gives another film to a unit and to the other versions of the film it had before. */
  private async changeMatch(unit: Unit, chosen: Candidate, details: Details): Promise<void> {
    const { state } = this;
    const oldId = this.getMatch(unit)?.tmdbId;
    const versions = this.units.filter(
      (item) => item === unit || (oldId && item.kind === unit.kind && this.getMatch(item)?.tmdbId === oldId),
    );
    const changes = getChanges({ ...toMatchDetails(chosen), overview: chosen.overview ?? '' }, details);

    if (state.isDirectFolder) {
      await this.applyMatch(versions, chosen);
    }
    for (const { key } of versions) {
      state.decisions[key] = { status: 'matched', match: toTitleMatch(chosen), isManual: true };
      delete state.edits[key];
    }
    if (Object.keys(changes).length > 0) {
      state.edits[unit.key] = changes;
    }
  }

  private describeUnit({ key, kind, title, videos }: Unit): VideoEntry {
    const decision = this.state.decisions[key];
    const name = decision?.status === 'matched' ? decision.match.name : kind === 'movie' ? videos[0]!.file.fileName : title;

    return {
      key,
      kind,
      title: this.state.edits[key]?.title ?? name,
      isMatched: decision?.status === 'matched' || decision?.status === 'filled',
    };
  }

  private getImageUrl(unit: Unit, items: LibraryItem[], height: number): string | null {
    const item = this.findUnitItem(unit, items);
    const tag = item?.ImageTags?.Primary;
    if (item && tag) {
      return `http://${LOCAL_ADDRESS}:${this.state.port}/Items/${item.Id}/Images/Primary?maxHeight=${height}&tag=${tag}`;
    }

    return this.getMatch(unit)?.imageUrl ?? null;
  }

  private readDetails(unit: Unit, items: LibraryItem[]): Details {
    const match = this.getMatch(unit);
    const item = match ? this.findUnitItem(unit, items) : null;
    const details = item ? toDetails(item) : toMatchDetails(match ?? { name: unit.title, year: unit.year });

    return { ...details, ...this.state.edits[unit.key] };
  }

  private findUnitItem(unit: Unit, items: LibraryItem[]): LibraryItem | null {
    const { folder, links, isDirectFolder, decisions } = this.state;
    const source = unit.videos[0]!.file.path;
    if (isDirectFolder) {
      return findItem(items, source, false);
    }

    const path = Object.keys(links).find((link) => links[link] === source);
    const status = decisions[unit.key]?.status;

    return folder && path
      ? findItem(items, join(folder, LIBRARY_DIR_NAME, path), status === 'matched' || status === 'filled')
      : null;
  }

  /** Sets the chosen film on the items themselves: without links the file name cannot carry its id. */
  private async applyMatch(units: Unit[], { tmdbId, name, year }: TitleMatch): Promise<void> {
    const session = this.getSession();
    const items = await listItems(session);
    for (const unit of units) {
      const item = this.findUnitItem(unit, items);
      if (!item) {
        throw new Error('Video is not in the Jellyfin library yet');
      }

      await unlockItem(session, item);
      await callJellyfin(session, 'POST', `/Items/RemoteSearch/Apply/${item.Id}?replaceAllImages=true`, {
        Name: name,
        ProductionYear: year,
        ProviderIds: { Tmdb: tmdbId },
      });
    }
  }

  private async applyAllEdits(session: Session): Promise<void> {
    const edited = this.units.filter((unit) => this.state.edits[unit.key]);
    if (edited.length === 0) {
      return;
    }

    const items = await listItems(session);
    for (const unit of edited) {
      const item = this.findUnitItem(unit, items);
      if (item) {
        await applyEdits(session, item, this.state.edits[unit.key]!);
      }
    }
  }

  private async applyFolder(folder: string, language: string, canLink: boolean): Promise<void> {
    const { state } = this;
    const isSameFolder = state.folder === folder;
    const isChanged = !isSameFolder || state.language !== language || state.isDirectFolder === canLink;

    if (isChanged && state.folder) {
      await removeAllLinks(state, state.folder);
      if (this.session) {
        await removeLibraries(state, this.session);
      } else {
        state.completedSteps = state.completedSteps.filter((step) => step !== 'libraries');
      }
      state.decisions = isSameFolder
        ? Object.fromEntries(Object.entries(state.decisions).filter(([, { isManual }]) => isManual))
        : {};
      state.edits = isSameFolder ? state.edits : {};
      state.unreadable = {};
    }

    state.folder = folder;
    state.language = language;
    state.isDirectFolder = !canLink;
    await saveState(state);
  }

  private launchInBackground(prepare?: () => Promise<void>): void {
    this.failure = null;
    if (!this.server) {
      this.phase = 'installing';
    }

    this.enqueue(async () => {
      await prepare?.();
      await this.launch();
    }).catch(async (error: Error) => {
      const { folder } = this.state;
      const reason = this.phase === 'installing' ? 'download' : folder && (await getFolderError(folder)) ? 'folder' : 'other';
      this.fail(reason, error);
    });
  }

  private fail(reason: Failure['reason'], error: Error): void {
    console.error(error);
    this.progress = null;
    this.failure = { reason, details: error.message };
    this.phase = 'failed';
  }

  private async launch(): Promise<void> {
    const { state } = this;
    if (!state.folder) {
      return;
    }

    const isUpdate = this.server !== null;
    if (!this.server) {
      this.phase = 'installing';
      await installRuntime((loaded, total) => {
        this.progress = Math.round((loaded / total) * 100);
      });
      this.progress = null;
      await enableAutoSignIn().catch(console.error);

      this.phase = 'starting';
      const server = await startServer(state);
      this.server = server;
      void server.process.exited.then((code) => this.handleExit(server, code));
    }

    this.session = await setUpServer(state, state.folder, this.server.baseUrl);
    this.phase = isUpdate ? 'updating' : 'matching';
    await this.sync();
    this.failure = null;
    this.phase = 'ready';
    this.scheduleSync();
  }

  private handleExit(server: Server, code: number): void {
    if (this.server === server && this.phase !== 'stopping') {
      this.clearServer();
      this.fail('other', new Error(`Jellyfin stopped with code ${code}`));
    }
  }

  private async halt(): Promise<void> {
    const { server, session } = this;
    this.clearServer();
    if (server) {
      await stopServer(this.state, server, session);
    }
  }

  private clearServer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = null;
    this.server = null;
    this.session = null;
  }

  private async sync(): Promise<void> {
    const { state, session } = this;
    if (!state.folder || !session) {
      throw new Error('Server is not running');
    }
    if (await getFolderError(state.folder)) {
      this.notice = 'folder';
      return;
    }

    const { units, isDatabaseAvailable } = await syncLibrary(state, state.folder, session);
    this.units = units;
    this.notice = units.length === 0 ? 'empty' : isDatabaseAvailable ? null : 'database';
    await this.applyAllEdits(session);
  }

  private scheduleSync(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    const delay = this.quickSyncs > 0 ? QUICK_SYNC_INTERVAL_MS : SYNC_INTERVAL_MS;
    this.quickSyncs = Math.max(0, this.quickSyncs - 1);
    this.timer = setTimeout(() => {
      void this.enqueue(async () => {
        if (this.session) {
          await this.sync();
        }
      })
        .catch(console.error)
        .then(() => {
          if (this.server) {
            this.scheduleSync();
          }
        });
    }, delay);
  }

  private enqueue<Result>(action: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => undefined);

    return result;
  }
}

function toMatchDetails({ name, year }: Pick<TitleMatch, 'name' | 'year'>): Details {
  return { title: name, year, genres: [], tags: [], overview: '' };
}
