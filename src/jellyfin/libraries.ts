import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { isSamePath } from '../files.ts';
import { LIBRARY_DIR_NAME } from '../library/files.ts';
import { LIBRARY_FOLDERS } from '../library/links.ts';
import type { Library, State } from '../state.ts';
import { callJellyfin, type Session } from './client.ts';
import { enableSubtitleDownloads } from './subtitles.ts';

type Section = keyof typeof LIBRARY_FOLDERS;
type ServerLibrary = { Name: string; Locations: string[] | null };

const SECTIONS = Object.keys(LIBRARY_FOLDERS) as Section[];
const LIBRARY_NAMES: Record<string, Record<Section, string>> = {
  ru: { movies: 'Фильмы', shows: 'Сериалы', other: 'Прочее' },
};
const DEFAULT_LIBRARY_NAMES = { movies: 'Movies', shows: 'Shows', other: 'Other' };
const COLLECTION_TYPES = { movies: 'movies', shows: 'tvshows', other: 'homevideos' } as const;
const NAME_SUFFIX = ' (Home Theater)';

/** Fills the list of own libraries for the data of v0.1.0. */
export async function findOwnLibraries(state: State, folder: string, session: Session): Promise<void> {
  if (state.libraries.length > 0) {
    return;
  }

  const wanted = getWantedLibraries(state, folder);
  const existing = await listLibraries(session);
  state.libraries = existing.flatMap((library) => {
    const own = wanted.find(({ path }) => hasLocation(library, path));

    return own ? [{ name: library.Name, path: own.path }] : [];
  });
}

/** Removes own libraries. Without a server, leaves it to the next start. */
export async function removeLibraries(state: State, folder: string, session: Session | null): Promise<void> {
  state.completedSteps = state.completedSteps.filter((step) => step !== 'libraries');
  state.applied = {};
  if (!session) {
    if (state.libraries.length === 0) {
      state.libraries = getWantedLibraries(state, folder).map(({ name, path }) => ({ name, path }));
    }
    return;
  }

  await removeListed(state, session, state.libraries);
}

export async function addLibraries(state: State, folder: string, session: Session): Promise<void> {
  const wanted = getWantedLibraries(state, folder);
  await removeListed(
    state,
    session,
    state.libraries.filter((library) => !wanted.some(({ path }) => isSamePath(path, library.path))),
  );

  const existing = await listLibraries(session);
  const names = new Set(existing.map(({ Name }) => Name.toLowerCase()));
  state.libraries = state.libraries.filter((library) => existing.some((item) => isSameLibrary(item, library)));

  for (const { name, type, path } of wanted) {
    if (state.libraries.some((library) => isSamePath(library.path, path))) {
      continue;
    }

    const freeName = names.has(name.toLowerCase()) ? `${name}${NAME_SUFFIX}` : name;
    await mkdir(path, { recursive: true });
    const query = new URLSearchParams({
      name: freeName,
      collectionType: type,
      refreshLibrary: String(state.isDirectFolder),
    });
    await callJellyfin(session, 'POST', `/Library/VirtualFolders?${query}`, {
      LibraryOptions: {
        Enabled: true,
        EnableRealtimeMonitor: true,
        EnableInternetProviders: true,
        PathInfos: [{ Path: path }],
        PreferredMetadataLanguage: state.language,
        MetadataCountryCode: state.country,
        SubtitleDownloadLanguages: [],
        SkipSubtitlesIfEmbeddedSubtitlesPresent: true,
        TypeOptions: [],
      },
    });
    state.libraries.push({ name: freeName, path });
  }

  if (state.hasSubtitleAccount) {
    await enableSubtitleDownloads(session, state.language);
  }
}

function getWantedLibraries(
  { language, isDirectFolder }: State,
  folder: string,
): (Library & { type: string })[] {
  const names = LIBRARY_NAMES[language] ?? DEFAULT_LIBRARY_NAMES;

  return isDirectFolder
    ? [{ name: names.movies, type: 'mixed', path: folder }]
    : SECTIONS.map((section) => ({
        name: names[section],
        type: COLLECTION_TYPES[section],
        path: join(folder, LIBRARY_DIR_NAME, LIBRARY_FOLDERS[section]),
      }));
}

async function removeListed(state: State, session: Session, libraries: Library[]): Promise<void> {
  const existing = await listLibraries(session);
  for (const library of libraries) {
    if (existing.some((item) => isSameLibrary(item, library))) {
      await callJellyfin(session, 'DELETE', `/Library/VirtualFolders?${new URLSearchParams({ name: library.name })}`);
    }
    state.libraries = state.libraries.filter((item) => item !== library);
  }
}

async function listLibraries(session: Session): Promise<ServerLibrary[]> {
  return callJellyfin<ServerLibrary[]>(session, 'GET', '/Library/VirtualFolders');
}

/** Compares the path too, because a user may reuse the name. */
function isSameLibrary(library: ServerLibrary, { name, path }: Library): boolean {
  return library.Name === name && hasLocation(library, path);
}

function hasLocation({ Locations }: ServerLibrary, path: string): boolean {
  return (Locations ?? []).some((location) => isSamePath(location, path));
}
