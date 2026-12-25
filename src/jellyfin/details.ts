import { dirname } from 'node:path';

import type { Details } from '../state.ts';
import { callJellyfin, type Session } from './client.ts';

const LOCKABLE_FIELDS = { title: 'Name', genres: 'Genres', tags: 'Tags', overview: 'Overview' } as const;

export type LibraryItem = {
  Id: string;
  Type: 'Movie' | 'Series' | 'Video';
  Name: string;
  Path?: string;
  ProductionYear?: number | null;
  Genres?: string[];
  Tags?: string[];
  Overview?: string | null;
  LockedFields?: string[];
  ImageTags?: Record<string, string>;
  ProviderIds?: Record<string, string> | null;
};

export async function listItems(session: Session): Promise<LibraryItem[]> {
  const query = new URLSearchParams({
    recursive: 'true',
    includeItemTypes: 'Movie,Series,Video',
    fields: 'Path,Genres,Tags,Overview,Settings,ProviderIds',
  });
  const { Items } = await callJellyfin<{ Items: LibraryItem[] }>(session, 'GET', `/Items?${query}`);

  return Items;
}

/** Builds maps by path once, because a library may have many videos. */
export function createItemFinder<Item extends { Path?: string; Type: string }>(
  items: Item[],
): (path: string, hasOwnFolder: boolean) => Item | null {
  const byPath = new Map<string, Item>();
  const seriesByPath = new Map<string, Item>();
  const filmsByFolder = new Map<string, Item>();
  for (const item of items.filter(({ Path }) => Path).toReversed()) {
    const path = item.Path!;
    byPath.set(path, item);
    if (item.Type === 'Series') {
      seriesByPath.set(path, item);
    }
    if (item.Type === 'Movie') {
      filmsByFolder.set(dirname(path), item);
    }
  }

  return (path, hasOwnFolder) => {
    const exact = byPath.get(path);
    if (exact) {
      return exact;
    }
    for (let folder = dirname(path); folder !== dirname(folder); folder = dirname(folder)) {
      const series = seriesByPath.get(folder);
      if (series) {
        return series;
      }
    }

    return (hasOwnFolder && filmsByFolder.get(dirname(path))) || null;
  };
}

export function toDetails(item: LibraryItem): Details {
  return {
    title: item.Name,
    year: item.ProductionYear ?? null,
    genres: item.Genres ?? [],
    tags: item.Tags ?? [],
    overview: item.Overview ?? '',
  };
}

export function getChanges(current: Details, next: Partial<Details>): Partial<Details> {
  return Object.fromEntries(
    Object.entries(next).filter(([field, value]) => !isSameValue(current[field as keyof Details], value)),
  );
}

/** Saves the edits and locks the fields against library scans. */
export async function applyEdits(session: Session, item: LibraryItem, edits: Partial<Details>): Promise<void> {
  const locks = Object.entries(LOCKABLE_FIELDS)
    .filter(([field]) => field in edits)
    .map(([, name]) => name);
  const isLocked = locks.every((name) => item.LockedFields?.includes(name));
  if (isLocked && Object.keys(getChanges(toDetails(item), edits)).length === 0) {
    return;
  }

  const full = await callJellyfin<LibraryItem>(session, 'GET', `/Items/${item.Id}`);
  const { title, year, genres, tags, overview } = { ...toDetails(full), ...edits };
  await callJellyfin(session, 'POST', `/Items/${item.Id}`, {
    ...full,
    People: undefined,
    Name: title,
    ProductionYear: year,
    Genres: genres,
    Tags: tags,
    Overview: overview,
    LockedFields: [...new Set([...(full.LockedFields ?? []), ...locks])],
  });
}

export async function unlockItem(session: Session, item: LibraryItem): Promise<void> {
  if (item.LockedFields?.length) {
    const full = await callJellyfin<LibraryItem>(session, 'GET', `/Items/${item.Id}`);
    await callJellyfin(session, 'POST', `/Items/${item.Id}`, { ...full, People: undefined, LockedFields: [] });
  }
}

function isSameValue(left: unknown, right: unknown): boolean {
  const normalize = (value: unknown) =>
    Array.isArray(value) ? [...value].sort().join('\n') : typeof value === 'string' ? value.trim() : value;

  return normalize(left) === normalize(right);
}
