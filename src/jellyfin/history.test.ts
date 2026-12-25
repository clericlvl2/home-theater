import { describe, expect, test } from 'bun:test';

import type { WatchData } from '../state.ts';
import { mergeWatchData } from './history.ts';

function createWatchData(changes: Partial<WatchData> = {}): WatchData {
  return {
    isPlayed: false,
    playCount: 0,
    positionTicks: 0,
    lastPlayedAt: null,
    isFavorite: false,
    isSeriesFavorite: false,
    ...changes,
  };
}

const EARLY = createWatchData({ isPlayed: true, playCount: 2, lastPlayedAt: '2026-01-01T00:00:00.0000000Z' });
const LATE = createWatchData({ positionTicks: 500, lastPlayedAt: '2026-02-01T00:00:00.0000000Z' });
const UNDATED = createWatchData({ isPlayed: true, playCount: 1 });

describe('merge', () => {
  test.each([
    ['takes the kept data for a new item', EARLY, createWatchData(), EARLY],
    ['leaves the item if nothing was kept', createWatchData(), EARLY, EARLY],
    ['takes later kept data', LATE, EARLY, LATE],
    ['leaves an item that was played later', EARLY, LATE, LATE],
    ['prefers dated data of the item', UNDATED, EARLY, EARLY],
    ['takes kept data if the item has no date', EARLY, UNDATED, EARLY],
  ])('%s', (_, kept, current, expected) => {
    expect(mergeWatchData(kept, current)).toEqual(expected);
  });

  test('keeps favourites of both sides', () => {
    const favorite = createWatchData({ isFavorite: true });

    expect(mergeWatchData(favorite, LATE)).toEqual({ ...LATE, isFavorite: true });
    expect(mergeWatchData(LATE, favorite)).toEqual({ ...LATE, isFavorite: true });
  });
});
