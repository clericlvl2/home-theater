import { join, resolve } from 'node:path';

import { version } from '../package.json';
import {
  type CatalogEntry,
  createUnitFinder,
  getMatch,
  getVideoDetails,
  listEntries,
  readDetails,
  toMatchDetails,
  type VideoDetails,
} from './catalog.ts';
import {
  canLinkFiles,
  type FolderError,
  getFolderError,
  getLocalAddress,
  getSpaceWarning,
  isFilmDatabaseAvailable,
  type SetupWarning,
} from './checks.ts';
import { isSamePath } from './files.ts';
import { signInAsAdmin } from './jellyfin/accounts.ts';
import type { Session } from './jellyfin/client.ts';
import { applyEdits, getChanges, listItems } from './jellyfin/details.ts';
import { LIBRARIES_STEP } from './jellyfin/libraries.ts';
import { applyMatches } from './jellyfin/matches.ts';
import { setUpServer } from './jellyfin/setup.ts';
import { checkSubtitleAccount, enableSubtitles, installSubtitlePlugin } from './jellyfin/subtitles.ts';
import { LIBRARY_DIR_NAME, type Skipped } from './library/files.ts';
import { leaveFolder } from './library/folder.ts';
import { getShorterTitles, MAX_CANDIDATES, searchCandidates, toTitleMatch, type Unit } from './library/match.ts';
import { syncLibrary, type SyncOptions } from './library/sync.ts';
import { logError } from './log.ts';
import { INSTALLED_ICON, installExecutable, platform } from './platform/index.ts';
import { DownloadError, installRuntime, isRuntimeInstalled, removeOldRuntime, type ReportProgress } from './runtime/install.ts';
import { type Server, startServer, stopServer } from './runtime/process.ts';
import { enableAutoSignIn } from './runtime/signIn.ts';
import { type Candidate, DATA_ID, type Details, getNumberSetting, IS_ISOLATED, PATHS, type State } from './state.ts';
import { getLocaleCountry, saveState } from './store.ts';

export type { CatalogEntry, VideoDetails, VideoEntry } from './catalog.ts';

const SYNC_INTERVAL_MS = getNumberSetting('HOME_THEATER_SYNC_MS', 60_000);
const MAX_SYNC_INTERVAL_MS = 10 * 60_000;
const SCANS_PER_INTERVAL = 20;
/** Jellyfin needs a few seconds to find a moved video. */
const QUICK_SYNC_INTERVAL_MS = 5_000;
const QUICK_SYNCS_AFTER_SAVE = 12;
const SCANS_PER_QUICK_INTERVAL = 2;
const MAX_RESTARTS = 3;
const RESTART_WINDOW_MS = 10 * 60_000;
const QUEUE_TIMEOUT_MS = 10_000;
const LOCAL_ADDRESS = '127.0.0.1';
const QUOTED_PATH = /^(["'])(.*)\1$/;

type Phase =
  | 'setup'
  | 'installing'
  | 'unpacking'
  | 'starting'
  | 'checking'
  | 'matching'
  | 'updating'
  | 'ready'
  | 'stopping'
  | 'failed';
type Failure = { reason: 'download' | 'folder' | 'other'; details: string };

export type AppStatus = {
  app: 'home-theater';
  version: string;
  dataId: string;
  phase: Phase;
  progress: number | null;
  failure: Failure | null;
  notice: 'folder' | 'empty' | 'database' | 'sync' | null;
  skipped: number;
  folder: string | null;
  urls: string[];
  isLocalOnly: boolean;
  hasSubtitleAccount: boolean;
  hasAutostart: boolean;
  canAutostart: boolean;
  canPickFolder: boolean;
};

export type ConfigureResult = { error: FolderError | null; warnings: SetupWarning[]; isStarted: boolean };
export type SaveRequest = { key: string; chosen: Candidate | null; isMatchRemoved: boolean; details: Partial<Details> };

export class App {
  private phase: Phase = 'setup';
  private progress: number | null = null;
  private failure: Failure | null = null;
  private notice: AppStatus['notice'] = null;
  private server: Server | null = null;
  private session: Session | null = null;
  private units: Unit[] = [];
  private skipped: Skipped[] = [];
  private scanMs = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private executable: string | null = null;
  private isInstalled = false;
  private hasAutostart = false;
  private quickSyncs = 0;
  private mustRefresh = false;
  private restarts: number[] = [];
  private isRestarting = false;
  private stopping: Promise<void> | null = null;
  private readonly stopController = new AbortController();

  constructor(private readonly state: State) {}

  private get signal(): AbortSignal {
    return this.stopController.signal;
  }

  private get isStopRequested(): boolean {
    return this.signal.aborted;
  }

  async start(): Promise<void> {
    if (this.state.folder) {
      this.launchInBackground(() => this.install());
    } else {
      await this.enqueue(() => this.install());
    }
  }

  /** Runs before a sync, because a newer state needs the newer app. */
  private async install(timeoutMs?: number): Promise<void> {
    try {
      const { executable, isCurrent } = await installExecutable(timeoutMs);
      this.executable = executable;
      this.isInstalled = isCurrent;
      if (this.executable && !IS_ISOLATED) {
        this.hasAutostart = await platform.hasAutostart();
        await platform.installShortcut(this.executable, INSTALLED_ICON);
      }
    } catch (error) {
      logError(error);
    }
  }

  retry(): void {
    if (this.state.folder) {
      this.launchInBackground();
    } else {
      this.failure = null;
      this.setPhase('setup');
    }
  }

  async configure(typedFolder: string, language: string, isConfirmed: boolean): Promise<ConfigureResult> {
    const typed = typedFolder.trim().replace(QUOTED_PATH, '$2').trim();
    const error = await getFolderError(typed);
    if (error) {
      return { error, warnings: [], isStarted: false };
    }

    const { state } = this;
    const isSameFolder = state.folder !== null && isSamePath(state.folder, typed);
    const folder = isSameFolder ? state.folder! : resolve(typed);
    const canLink = await canLinkFiles(folder);
    const spaceWarning = state.folder ? null : await getSpaceWarning();
    const warnings: SetupWarning[] = [
      ...(spaceWarning ? [spaceWarning] : []),
      ...(canLink || (isSameFolder && state.isDirectFolder) ? [] : [{ kind: 'single-list' } as const]),
    ];
    if (warnings.length > 0 && !isConfirmed) {
      return { error: null, warnings, isStarted: false };
    }

    this.launchInBackground(() => this.applyFolder(folder, language, canLink));

    return { error: null, warnings: [], isStarted: true };
  }

  async getVideos(): Promise<CatalogEntry[]> {
    const items = await listItems(this.getSession()).catch((error: Error) => {
      logError(error);

      return [];
    });

    return listEntries(this.state, this.units, items);
  }

  async getDetails(key: string): Promise<VideoDetails> {
    const unit = this.getUnit(key);

    return getVideoDetails(this.state, unit, await listItems(this.getSession()));
  }

  getSkipped(): Skipped[] {
    return this.skipped;
  }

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

  async save({ key, chosen, isMatchRemoved, details }: SaveRequest): Promise<void> {
    await this.enqueue(async () => {
      const { state } = this;
      const unit = this.getUnit(key);
      const { decisions, edits, applied } = state;
      Object.assign(state, { decisions: { ...decisions }, edits: { ...edits }, applied: { ...applied } });

      try {
        if (isMatchRemoved) {
          state.decisions[key] = { status: 'filled', isManual: true };
          state.edits[key] = { ...readDetails(state, unit, null), ...details };
          delete state.applied[key];
        } else if (chosen) {
          this.changeMatch(unit, chosen, details);
        } else {
          this.changeDetails(unit, details);
        }
        await this.sync();
        await saveState(state, PATHS.state);
      } catch (error) {
        Object.assign(state, { decisions, edits, applied });
        throw error;
      }

      this.quickSyncs = QUICK_SYNCS_AFTER_SAVE;
      this.scheduleSync();
    });
  }

  async connectSubtitles(account: { username: string; password: string }): Promise<{ isConnected: boolean }> {
    return this.enqueue(async () => {
      if (await installSubtitlePlugin(this.getSession())) {
        await this.halt();
        await this.launch().catch(async (error: Error) => {
          await this.handleLaunchError(error);
          throw error;
        });
      }

      const session = this.getSession();
      if (!(await checkSubtitleAccount(session, account))) {
        return { isConnected: false };
      }

      await enableSubtitles(session, this.state, account);
      this.state.hasSubtitleAccount = true;
      await saveState(this.state, PATHS.state);

      return { isConnected: true };
    });
  }

  async setAutostart(isEnabled: boolean): Promise<void> {
    if (this.executable && !IS_ISOLATED) {
      await platform.setAutostart(this.executable, INSTALLED_ICON, isEnabled);
      this.hasAutostart = isEnabled;
    }
  }

  /** Interrupts the current work at once, then stops the server. */
  async stop(): Promise<void> {
    this.setPhase('stopping');
    this.stopController.abort();
    this.stopping ??= Promise.race([this.queue, Bun.sleep(QUEUE_TIMEOUT_MS)]).then(() => this.halt());
    await this.stopping;
  }

  getStatus(): AppStatus {
    const { state } = this;
    const address = getLocalAddress();

    return {
      app: 'home-theater',
      version,
      dataId: DATA_ID,
      phase: this.phase,
      progress: this.progress,
      failure: this.failure,
      notice: this.notice,
      skipped: this.skipped.filter(({ reason }) => reason !== 'waiting').length,
      folder: state.folder,
      urls: [`http://${address ?? LOCAL_ADDRESS}:${state.port}`],
      isLocalOnly: address === null,
      hasSubtitleAccount: state.hasSubtitleAccount,
      hasAutostart: this.hasAutostart,
      canAutostart: this.executable !== null && !IS_ISOLATED,
      canPickFolder: platform.canPickFolder,
    };
  }

  private setPhase(phase: Phase, progress: number | null = null): void {
    if (!this.isStopRequested) {
      this.phase = phase;
      this.progress = progress;
    }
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

  private changeMatch(unit: Unit, chosen: Candidate, details: Partial<Details>): void {
    const { state } = this;
    const oldId = getMatch(state, unit)?.tmdbId;
    const versions = this.units.filter(
      (item) => item === unit || (oldId && item.kind === unit.kind && getMatch(state, item)?.tmdbId === oldId),
    );
    const changes = getChanges({ ...toMatchDetails(chosen), overview: chosen.overview ?? '' }, details);

    for (const { key } of versions) {
      state.decisions[key] = { status: 'matched', match: toTitleMatch(chosen), isManual: true };
      delete state.edits[key];
      delete state.applied[key];
    }
    if (Object.keys(changes).length > 0) {
      state.edits[unit.key] = changes;
    }
  }

  /** Saves the edits. A video without a match also needs a title. */
  private changeDetails(unit: Unit, details: Partial<Details>): void {
    const { state } = this;
    const { key } = unit;
    const isMatched = getMatch(state, unit) !== null;
    const base = isMatched ? state.edits[key] : readDetails(state, unit, null);
    if (!isMatched) {
      state.decisions[key] = { status: 'filled', isManual: true };
    }
    if (Object.keys(details).length > 0 || !isMatched) {
      state.edits[key] = { ...base, ...details };
    }
  }

  private async applyAllEdits(session: Session): Promise<void> {
    const edited = this.units.filter((unit) => this.state.edits[unit.key]);
    if (edited.length === 0) {
      return;
    }

    const find = createUnitFinder(this.state, await listItems(session));
    for (const unit of edited) {
      const item = find(unit);
      if (item) {
        await applyEdits(session, item, this.state.edits[unit.key]!);
      }
    }
  }

  private async applyFolder(folder: string, language: string, canLink: boolean): Promise<void> {
    const { state } = this;
    const isNewFolder = state.folder !== folder;

    if (state.folder && (isNewFolder || state.isDirectFolder === canLink)) {
      const hasLibraries = state.completedSteps.includes(LIBRARIES_STEP);
      await leaveFolder(state, state.folder, this.session ?? (hasLibraries ? await this.openSession() : null));
      Object.assign(this, { units: [], skipped: [], notice: null });
    }

    if (isNewFolder) {
      Object.assign(state, { folder, language, country: getLocaleCountry(language) });
    }
    state.isDirectFolder = !canLink;
    await saveState(state, PATHS.state);
  }

  private launchInBackground(prepare?: () => Promise<void>): void {
    this.failure = null;
    this.setPhase(this.server ? 'updating' : isRuntimeInstalled() ? 'starting' : 'installing');

    this.enqueue(async () => {
      await prepare?.();
      await this.launch();
    }).catch((error: Error) => this.handleLaunchError(error));
  }

  private async handleLaunchError(error: Error): Promise<void> {
    if (this.isStopRequested || this.isRestarting) {
      return;
    }

    const { folder } = this.state;
    const isFolderLost = folder !== null && (await getFolderError(folder)) !== null;
    this.fail(error instanceof DownloadError ? 'download' : isFolderLost ? 'folder' : 'other', error);
  }

  private fail(reason: Failure['reason'], error: Error): void {
    logError(error);
    this.failure = { reason, details: error.message };
    this.setPhase('failed');
  }

  private async launch(): Promise<void> {
    const { state, signal } = this;
    if (!state.folder) {
      this.setPhase('setup');
      return;
    }

    signal.throwIfAborted();
    const server = this.server ?? (await this.startServer());
    this.session = await setUpServer(state, state.folder, server.baseUrl);
    this.mustRefresh = true;
    try {
      await this.sync((stage, percent) => this.setPhase(stage, percent));
    } catch (error) {
      signal.throwIfAborted();
      if (this.server !== server) {
        throw error;
      }
      logError(error);
      this.notice = 'sync';
    }
    if (!state.isDirectFolder) {
      await platform.hideDirectory(join(state.folder, LIBRARY_DIR_NAME)).catch(logError);
    }

    this.failure = null;
    this.setPhase('ready');
    this.scheduleSync();
  }

  private async openSession(): Promise<Session> {
    const server = this.server ?? (await this.startServer());

    return signInAsAdmin(this.state, server.baseUrl);
  }

  private async startServer(): Promise<Server> {
    const { state, signal } = this;
    const report: ReportProgress = (stage, percent) => this.setPhase(stage, percent);
    await installRuntime(signal, report);
    this.setPhase('starting');
    await enableAutoSignIn().catch(logError);

    const server = await startServer(state, signal, report);
    this.server = server;
    void server.process.exited.then((code) => this.handleExit(server, code));
    await removeOldRuntime().catch(logError);

    return server;
  }

  private handleExit(server: Server, code: number): void {
    if (this.server === server && !this.isStopRequested) {
      this.clearServer();
      this.restart(new Error(`Jellyfin stopped with code ${code}`));
    }
  }

  /** Starts the server again, but gives up if it keeps failing. */
  private restart(error: Error): void {
    const now = Date.now();
    this.restarts = this.restarts.filter((startedAt) => now - startedAt < RESTART_WINDOW_MS);
    if (this.restarts.length >= MAX_RESTARTS) {
      this.fail('other', error);
      return;
    }

    logError(error);
    this.restarts.push(now);
    this.isRestarting = true;
    this.failure = null;
    this.setPhase('starting');
    this.enqueue(async () => {
      this.isRestarting = false;
      await this.launch();
    }).catch(async (failure: Error) => {
      if (this.server || this.isStopRequested) {
        await this.handleLaunchError(failure);
      } else if (!this.isRestarting) {
        this.restart(failure);
      }
    });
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

  private async sync(report: SyncOptions['report'] = () => undefined): Promise<void> {
    const { state, signal } = this;
    const session = this.getSession();
    if (!state.folder || (await getFolderError(state.folder))) {
      this.notice = 'folder';
      return;
    }

    const knownPaths = this.units.flatMap(({ videos }) => videos.map(({ file }) => file.path));
    const { mustRefresh } = this;
    this.mustRefresh = true;
    const result = await syncLibrary(state, state.folder, session, { signal, knownPaths, mustRefresh, report });
    this.mustRefresh = false;
    this.units = result.units;
    this.skipped = result.skipped;
    this.scanMs = result.scanMs;
    if (state.isDirectFolder) {
      await applyMatches(session, state, this.units, signal);
      await saveState(state, PATHS.state);
    }
    await this.applyAllEdits(session);
    this.notice = result.isEmpty ? 'empty' : result.isDatabaseAvailable ? null : 'database';
  }

  private scheduleSync(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    const { scanMs } = this;
    const delay =
      this.quickSyncs > 0
        ? Math.max(QUICK_SYNC_INTERVAL_MS, scanMs * SCANS_PER_QUICK_INTERVAL)
        : Math.max(SYNC_INTERVAL_MS, Math.min(scanMs * SCANS_PER_INTERVAL, MAX_SYNC_INTERVAL_MS));
    this.quickSyncs = Math.max(0, this.quickSyncs - 1);
    this.timer = setTimeout(() => void this.runScheduledSync(), delay);
  }

  private async runScheduledSync(): Promise<void> {
    const { server } = this;
    try {
      await this.enqueue(async () => {
        if (this.session && !this.isStopRequested) {
          if (!this.isInstalled) {
            await this.install(0);
          }
          await this.sync();
        }
      });
    } catch (error) {
      if (this.isStopRequested || this.server !== server) {
        return;
      }
      logError(error);
      this.notice = 'sync';
    }
    if (this.server && this.server === server) {
      this.scheduleSync();
    }
  }

  private enqueue<Result>(action: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => undefined);

    return result;
  }
}
