import type { WatchData } from './state.ts';

export const NOTHING_WATCHED: WatchData = {
  isPlayed: false,
  playCount: 0,
  positionTicks: 0,
  lastPlayedAt: null,
  isFavorite: false,
  isSeriesFavorite: false,
};

/** Takes the data that was played later. Favourites are never lost. */
export function mergeWatchData(kept: WatchData, current: WatchData = NOTHING_WATCHED): WatchData {
  const isCurrentLater =
    current.lastPlayedAt !== null &&
    (kept.lastPlayedAt === null || Date.parse(current.lastPlayedAt) > Date.parse(kept.lastPlayedAt));
  const isKeptUsed = hasPlayback(kept) && !isCurrentLater;

  return {
    ...(isKeptUsed ? kept : current),
    isFavorite: kept.isFavorite || current.isFavorite,
    isSeriesFavorite: kept.isSeriesFavorite || current.isSeriesFavorite,
  };
}

export function isNothingWatched(data: WatchData): boolean {
  return !hasPlayback(data) && !data.isFavorite && !data.isSeriesFavorite;
}

function hasPlayback({ isPlayed, playCount, positionTicks, lastPlayedAt }: WatchData): boolean {
  return isPlayed || playCount > 0 || positionTicks > 0 || lastPlayedAt !== null;
}
