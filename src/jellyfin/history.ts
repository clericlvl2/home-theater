import { dirname, isAbsolute, join, relative, sep } from 'node:path';

import { isVideoName, LIBRARY_DIR_NAME } from '../library/files.ts';
import { LIBRARY_FOLDERS } from '../library/links.ts';
import type { Unit } from '../library/match.ts';
import { logError } from '../log.ts';
import type { State, WatchData } from '../state.ts';
import { isNothingWatched, mergeWatchData } from '../watchData.ts';
import { callJellyfin, type Session, VIEWER_NAME } from './client.ts';
import { createItemFinder, type LibraryItem } from './details.ts';

type UserData = {
  Played: boolean;
  PlayCount: number;
  PlaybackPositionTicks: number;
  LastPlayedDate?: string | null;
  IsFavorite: boolean;
};
type WatchedItem = Omit<LibraryItem, 'Type'> & { Type: LibraryItem['Type'] | 'Episode'; UserData?: UserData };
type Places = { video: WatchedItem | null; series: WatchedItem | null };
type Viewer = { id: string; videoPaths: string[]; find: (path: string) => Places };

/** Remembers what was watched before the videos get other paths. */
export async function keepHistory(
  session: Session,
  state: State,
  folder: string,
  movedVideos: [string, string][],
): Promise<void> {
  const viewer = movedVideos.length > 0 ? await loadViewer(session) : null;
  if (!viewer) {
    return;
  }

  for (const [path, source] of movedVideos) {
    keepWatchData(state, relative(folder, source), viewer.find(join(folder, LIBRARY_DIR_NAME, path)));
  }
}

/** Remembers the whole library before it is removed. */
export async function keepAllHistory(session: Session, state: State, folder: string): Promise<void> {
  if (!state.isDirectFolder) {
    const videos = Object.entries(state.links).filter(([, source]) => isVideoName(source));

    return keepHistory(session, state, folder, videos);
  }

  const viewer = await loadViewer(session);
  for (const path of viewer?.videoPaths ?? []) {
    const relativePath = relative(folder, path);
    if (!relativePath.startsWith('..') && !isAbsolute(relativePath)) {
      keepWatchData(state, relativePath, viewer!.find(path));
    }
  }
}

/** Gives the remembered data to the items that already exist. */
export async function writeHistory(session: Session, state: State, folder: string, units: Unit[]): Promise<void> {
  const viewer = Object.keys(state.history).length > 0 ? await loadViewer(session) : null;
  if (!viewer) {
    return;
  }

  const pathBySource = new Map(Object.entries(state.links).map(([path, source]) => [source, path]));
  const unitBySource = new Map(units.flatMap((unit) => unit.videos.map(({ file }) => [file.path, unit] as const)));
  const find = (source: string): Places => {
    const path = pathBySource.get(source);
    if (state.isDirectFolder) {
      return viewer.find(source);
    }

    return path ? viewer.find(join(folder, LIBRARY_DIR_NAME, path)) : { video: null, series: null };
  };

  const pending = new Map<string, { places: Places; data: WatchData; relativePaths: string[] }>();
  for (const [relativePath, data] of Object.entries(state.history)) {
    const source = join(folder, relativePath);
    const unit = unitBySource.get(source);
    const own = find(source);
    const places = own.video || unit?.kind !== 'movie' ? own : find(unit.videos[0]!.file.path);
    if (places.video) {
      const previous = pending.get(places.video.Id);
      pending.set(places.video.Id, {
        places,
        data: mergeWatchData(data, previous?.data),
        relativePaths: [...(previous?.relativePaths ?? []), relativePath],
      });
    }
  }

  for (const { places, data, relativePaths } of pending.values()) {
    try {
      await writeWatchData(session, viewer.id, places, data);
      for (const relativePath of relativePaths) {
        delete state.history[relativePath];
      }
    } catch (error) {
      logError(error);
    }
  }
}

function keepWatchData({ history }: State, relativePath: string, places: Places): void {
  const data = readWatchData(places);
  if (!isNothingWatched(data)) {
    history[relativePath] = mergeWatchData(data, history[relativePath]);
  }
}

function readWatchData({ video, series }: Places): WatchData {
  const data = video?.UserData;

  return {
    isPlayed: data?.Played ?? false,
    playCount: data?.PlayCount ?? 0,
    positionTicks: data?.PlaybackPositionTicks ?? 0,
    lastPlayedAt: data?.LastPlayedDate ?? null,
    isFavorite: data?.IsFavorite ?? false,
    isSeriesFavorite: series?.UserData?.IsFavorite ?? false,
  };
}

async function writeWatchData(session: Session, userId: string, places: Places, kept: WatchData): Promise<void> {
  const { video, series } = places;
  const current = readWatchData(places);
  const next = mergeWatchData(kept, current);
  const query = new URLSearchParams({ userId });

  if (video && !Bun.deepEquals({ ...next, isSeriesFavorite: false }, { ...current, isSeriesFavorite: false })) {
    await callJellyfin<unknown>(session, 'POST', `/UserItems/${video.Id}/UserData?${query}`, {
      Played: next.isPlayed,
      PlayCount: next.playCount,
      PlaybackPositionTicks: next.positionTicks,
      LastPlayedDate: next.lastPlayedAt,
      IsFavorite: next.isFavorite,
    });
  }
  if (series && next.isSeriesFavorite && !current.isSeriesFavorite) {
    await callJellyfin<unknown>(session, 'POST', `/UserItems/${series.Id}/UserData?${query}`, { IsFavorite: true });
  }
}

async function loadViewer(session: Session): Promise<Viewer | null> {
  const users = await callJellyfin<{ Id: string; Name: string }[]>(session, 'GET', '/Users');
  const user = users.find(({ Name }) => Name.toLowerCase() === VIEWER_NAME);
  if (!user) {
    return null;
  }

  const query = new URLSearchParams({
    userId: user.Id,
    recursive: 'true',
    includeItemTypes: 'Movie,Episode,Video,Series',
    fields: 'Path',
  });
  const { Items } = await callJellyfin<{ Items: WatchedItem[] }>(session, 'GET', `/Items?${query}`);
  const findVideo = createItemFinder(Items.filter(({ Type }) => Type !== 'Series'));
  const findSeries = createItemFinder(Items.filter(({ Type }) => Type === 'Series'));

  return {
    id: user.Id,
    videoPaths: Items.flatMap(({ Type, Path }) => (Type !== 'Series' && Path ? [Path] : [])),
    find: (path) => ({ video: findVideo(path, isInFilmFolder(path)), series: findSeries(path, false) }),
  };
}

/** Finds versions and parts: Jellyfin lists only one item for them. */
function isInFilmFolder(path: string): boolean {
  return dirname(dirname(path)).endsWith(`${sep}${LIBRARY_DIR_NAME}${sep}${LIBRARY_FOLDERS.movies}`);
}
