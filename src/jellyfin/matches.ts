import type { Unit } from '../library/match.ts';
import { logError } from '../log.ts';
import type { State, TitleMatch } from '../state.ts';
import { callJellyfin, type Session } from './client.ts';
import { createItemFinder, type LibraryItem, listItems, unlockItem } from './details.ts';

const MAX_ITEMS_PER_SYNC = 20;
const ITEM_TYPES = { movie: 'Movie', series: 'Series' } as const;

type Target = { item: LibraryItem; match: TitleMatch; attempt: string };

/** Holds the matches that were sent, to try the others before them. */
const sent = new Set<string>();

/** Sets films on the items when links cannot carry their TMDb ids. */
export async function applyMatches(session: Session, state: State, units: Unit[], signal: AbortSignal): Promise<void> {
  const pending = units.flatMap((unit) => {
    const decision = state.decisions[unit.key];

    return decision?.status === 'matched' && state.applied[unit.key] !== decision.match.tmdbId
      ? [{ unit, match: decision.match, isManual: decision.isManual }]
      : [];
  });
  if (pending.length === 0) {
    return;
  }

  const find = createItemFinder(await listItems(session));
  const targets: (Target & { isManual: boolean })[] = [];
  for (const { unit, match, isManual } of pending) {
    const path = unit.videos[0]!.file.path;
    const item = find(path, false);
    if (!item || item.Type !== ITEM_TYPES[unit.kind] || (unit.kind === 'movie' && item.Path !== path)) {
      continue;
    }

    if (item.ProviderIds?.Tmdb === match.tmdbId) {
      state.applied[unit.key] = match.tmdbId;
    } else {
      targets.push({ item, match, isManual, attempt: `${unit.key}:${match.tmdbId}` });
    }
  }

  const order = ({ isManual, attempt }: { isManual: boolean; attempt: string }) =>
    Number(sent.has(attempt)) * 2 - Number(isManual);
  for (const target of targets.sort((a, b) => order(a) - order(b)).slice(0, MAX_ITEMS_PER_SYNC)) {
    signal.throwIfAborted();
    sent.add(target.attempt);
    await applyMatch(session, target).catch(logError);
  }
}

async function applyMatch(session: Session, { item, match }: Target): Promise<void> {
  await unlockItem(session, item);
  await callJellyfin(session, 'POST', `/Items/RemoteSearch/Apply/${item.Id}?replaceAllImages=true`, {
    Name: match.name,
    ProductionYear: match.year,
    ProviderIds: { Tmdb: match.tmdbId },
  });
}
