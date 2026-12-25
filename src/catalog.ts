import { join } from 'node:path';

import { createItemFinder, type LibraryItem, toDetails } from './jellyfin/details.ts';
import { LIBRARY_DIR_NAME } from './library/files.ts';
import type { Unit } from './library/match.ts';
import type { Details, State, TitleMatch } from './state.ts';

const LOCAL_ADDRESS = '127.0.0.1';
const THUMBNAIL_HEIGHT = 132;
const COVER_HEIGHT = 600;

export type VideoEntry = { key: string; kind: Unit['kind']; title: string; isMatched: boolean };
export type CatalogEntry = VideoEntry & { imageUrl: string | null };
export type VideoDetails = CatalogEntry & { tmdbId: string | null; details: Details };

type FindUnitItem = (unit: Unit) => LibraryItem | null;

/** Lists the videos. Copies of one film make one entry. */
export function listEntries(state: State, units: Unit[], items: LibraryItem[]): CatalogEntry[] {
  const entries = new Map<string, Unit>();
  for (const unit of units) {
    const match = getMatch(state, unit);
    const id = match ? `${unit.kind}:${match.tmdbId}` : unit.key;
    if (!entries.has(id) || state.edits[unit.key]) {
      entries.set(id, unit);
    }
  }
  const find = createUnitFinder(state, items);

  return [...entries.values()].map((unit) => ({
    ...describeUnit(state, unit),
    imageUrl: getImageUrl(state, unit, find(unit), THUMBNAIL_HEIGHT),
  }));
}

export function getVideoDetails(state: State, unit: Unit, items: LibraryItem[]): VideoDetails {
  const item = createUnitFinder(state, items)(unit);

  return {
    ...describeUnit(state, unit),
    imageUrl: getImageUrl(state, unit, item, COVER_HEIGHT),
    tmdbId: getMatch(state, unit)?.tmdbId ?? null,
    details: readDetails(state, unit, item),
  };
}

export function createUnitFinder(state: State, items: LibraryItem[]): FindUnitItem {
  const { folder, links, isDirectFolder, decisions } = state;
  const find = createItemFinder(items);
  if (isDirectFolder) {
    return ({ videos }) => find(videos[0]!.file.path, false);
  }

  const pathBySource = new Map(Object.entries(links).map(([path, source]) => [source, path]));

  return ({ key, videos }) => {
    const path = pathBySource.get(videos[0]!.file.path);
    const status = decisions[key]?.status;

    return folder && path
      ? find(join(folder, LIBRARY_DIR_NAME, path), status === 'matched' || status === 'filled')
      : null;
  };
}

export function describeUnit(state: State, { key, kind, title, videos }: Unit): VideoEntry {
  const decision = state.decisions[key];
  const name = decision?.status === 'matched' ? decision.match.name : kind === 'movie' ? videos[0]!.file.fileName : title;

  return {
    key,
    kind,
    title: state.edits[key]?.title ?? name,
    isMatched: decision?.status === 'matched' || decision?.status === 'filled',
  };
}

export function readDetails(state: State, unit: Unit, item: LibraryItem | null): Details {
  const match = getMatch(state, unit);
  const details = match && item ? toDetails(item) : toMatchDetails(match ?? { name: unit.title, year: unit.year });

  return { ...details, ...state.edits[unit.key] };
}

export function getMatch(state: State, { key }: Unit): TitleMatch | null {
  const decision = state.decisions[key];

  return decision?.status === 'matched' ? decision.match : null;
}

export function toMatchDetails({ name, year }: Pick<TitleMatch, 'name' | 'year'>): Details {
  return { title: name, year, genres: [], tags: [], overview: '' };
}

function getImageUrl(state: State, unit: Unit, item: LibraryItem | null, height: number): string | null {
  const tag = item?.ImageTags?.Primary;
  if (item && tag) {
    return `http://${LOCAL_ADDRESS}:${state.port}/Items/${item.Id}/Images/Primary?maxHeight=${height}&tag=${tag}`;
  }

  return getMatch(state, unit)?.imageUrl ?? null;
}
