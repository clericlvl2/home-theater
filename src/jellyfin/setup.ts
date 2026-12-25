import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { LIBRARY_DIR_NAME } from '../library/files.ts';
import { saveState, type State } from '../state.ts';
import { detectAcceleration } from './acceleration.ts';
import { callJellyfin, type Session, signIn } from './client.ts';
import { enableSubtitleDownloads } from './subtitles.ts';

const SERVER_NAME = 'Home Theater';
const ADMIN_NAME = 'admin';
const VIEWER_NAME = 'home';

export const LIBRARY_FOLDERS = { movies: 'Movies', shows: 'Shows', other: 'Other' } as const;

const LIBRARY_NAMES: Record<string, Record<keyof typeof LIBRARY_FOLDERS, string>> = {
  ru: { movies: 'Фильмы', shows: 'Сериалы', other: 'Прочее' },
};
const DEFAULT_LIBRARY_NAMES = { movies: 'Movies', shows: 'Shows', other: 'Other' };
const COLLECTION_TYPES = { movies: 'movies', shows: 'tvshows', other: 'homevideos' } as const;

/** Runs the setup steps that are not completed yet and returns an admin session. */
export async function setUpServer(state: State, folder: string, baseUrl: string): Promise<Session> {
  const guest: Session = { baseUrl, token: null };

  await runStep(state, 'wizard', async () => {
    await callJellyfin(guest, 'POST', '/Startup/Configuration', {
      ServerName: SERVER_NAME,
      UICulture: state.language,
      MetadataCountryCode: state.country,
      PreferredMetadataLanguage: state.language,
    });
    await callJellyfin<unknown>(guest, 'GET', '/Startup/User');
    await callJellyfin(guest, 'POST', '/Startup/User', { Name: ADMIN_NAME, Password: state.adminPassword });
    await callJellyfin(guest, 'POST', '/Startup/RemoteAccess', { EnableRemoteAccess: false });
    await callJellyfin(guest, 'POST', '/Startup/Complete');
  });

  const session = await signIn(baseUrl, ADMIN_NAME, state.adminPassword);

  await runStep(state, 'viewer', async () => {
    const user = await callJellyfin<{ Id: string; Policy: Record<string, unknown> }>(session, 'POST', '/Users/New', {
      Name: VIEWER_NAME,
    });
    await callJellyfin(session, 'POST', `/Users/${user.Id}/Policy`, { ...user.Policy, IsHidden: false });
  });

  await runStep(state, 'acceleration', async () => {
    state.acceleration = await detectAcceleration();
    const encoding = await callJellyfin<Record<string, unknown>>(session, 'GET', '/System/Configuration/encoding');
    await callJellyfin(session, 'POST', '/System/Configuration/encoding', {
      ...encoding,
      HardwareAccelerationType: state.acceleration,
    });
  });

  await runStep(state, 'libraries', () => addLibraries(state, folder, session));

  return session;
}

/** Removes the libraries so that the next setup creates them for another folder or language. */
export async function removeLibraries(state: State, session: Session): Promise<void> {
  const libraries = await callJellyfin<{ Name: string }[]>(session, 'GET', '/Library/VirtualFolders');
  for (const { Name } of libraries) {
    await callJellyfin(session, 'DELETE', `/Library/VirtualFolders?${new URLSearchParams({ name: Name })}`);
  }
  state.completedSteps = state.completedSteps.filter((step) => step !== 'libraries');
}

async function addLibraries(state: State, folder: string, session: Session): Promise<void> {
  const existing = await callJellyfin<{ Name: string }[]>(session, 'GET', '/Library/VirtualFolders');
  const names = LIBRARY_NAMES[state.language] ?? DEFAULT_LIBRARY_NAMES;
  const libraries = state.isDirectFolder
    ? [{ name: names.movies, type: 'mixed', path: folder }]
    : (Object.keys(LIBRARY_FOLDERS) as (keyof typeof LIBRARY_FOLDERS)[]).map((key) => ({
        name: names[key],
        type: COLLECTION_TYPES[key],
        path: join(folder, LIBRARY_DIR_NAME, LIBRARY_FOLDERS[key]),
      }));

  for (const library of libraries) {
    if (existing.some(({ Name }) => Name === library.name)) {
      continue;
    }
    await mkdir(library.path, { recursive: true });

    const query = new URLSearchParams({
      name: library.name,
      collectionType: library.type,
      refreshLibrary: String(state.isDirectFolder),
    });
    await callJellyfin(session, 'POST', `/Library/VirtualFolders?${query}`, {
      LibraryOptions: {
        Enabled: true,
        EnableRealtimeMonitor: true,
        EnableInternetProviders: true,
        PathInfos: [{ Path: library.path }],
        PreferredMetadataLanguage: state.language,
        MetadataCountryCode: state.country,
        SubtitleDownloadLanguages: [],
        SkipSubtitlesIfEmbeddedSubtitlesPresent: true,
        TypeOptions: [],
      },
    });
  }

  if (state.hasSubtitleAccount) {
    await enableSubtitleDownloads(session, state.language);
  }
}

async function runStep(state: State, name: string, action: () => Promise<void>): Promise<void> {
  if (state.completedSteps.includes(name)) {
    return;
  }

  await action();
  state.completedSteps.push(name);
  await saveState(state);
}
