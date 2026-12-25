import { dirname, sep } from 'node:path';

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
};

/** Lists the films, series and other videos that Jellyfin has in its library. */
export async function listItems(session: Session): Promise<LibraryItem[]> {
  const query = new URLSearchParams({
    recursive: 'true',
    includeItemTypes: 'Movie,Series,Video',
    fields: 'Path,Genres,Tags,Overview,Settings',
  });
  const { Items } = await callJellyfin<{ Items: LibraryItem[] }>(session, 'GET', `/Items?${query}`);

  return Items;
}

/** Finds the item of a video file; versions of one film share a folder and an item. */
export function findItem(items: LibraryItem[], path: string, hasOwnFolder: boolean): LibraryItem | null {
  return (
    items.find((item) => item.Path === path) ??
    items.find((item) => item.Type === 'Series' && item.Path && path.startsWith(`${item.Path}${sep}`)) ??
    items.find((item) => hasOwnFolder && item.Type === 'Movie' && item.Path && dirname(item.Path) === dirname(path)) ??
    null
  );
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

/** Returns the fields that differ from the current ones. */
export function getChanges(current: Details, next: Partial<Details>): Partial<Details> {
  return Object.fromEntries(
    Object.entries(next).filter(([field, value]) => !isSameValue(current[field as keyof Details], value)),
  );
}

/** Writes the user's fields to an item and locks them, so that a library scan keeps them. */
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

/** Lets Jellyfin change every field again: the locks belong to the film chosen before. */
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
