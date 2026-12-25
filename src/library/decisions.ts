import type { State } from '../state.ts';
import { mergeWatchData } from '../watchData.ts';
import { getFilmKey, getHistoryKey, getSeriesKey, NAMING_RULES } from './keys.ts';
import type { Unit } from './match.ts';

const ORPHAN_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const SERIES_PREFIX = 'series:';
const WORD_START = /^[\p{L}\p{N}]/u;

/** New relative paths of moved files by their old ones. */
export type Moves = Map<string, string>;
export type KnownVideos = Pick<State, 'decisions' | 'edits'>;

/** Tells whether losing the entry would lose a match or an edit. */
export function hasChoice({ decisions, edits }: KnownVideos, key: string): boolean {
  const status = decisions[key]?.status;

  return status === 'matched' || status === 'filled' || edits[key] !== undefined;
}

/** Leaves out automatic matches: new naming rules may improve them. */
export function hasUserChoice({ decisions, edits }: KnownVideos, key: string): boolean {
  const decision = decisions[key];

  return (decision?.isManual === true && decision.status !== 'unmatched') || edits[key] !== undefined;
}

/** Compares videos that may become one film. */
export function hasDifferentChoices({ decisions, edits }: KnownVideos, keys: string[]): boolean {
  const matches = keys.flatMap((key) => {
    const decision = decisions[key];

    return decision?.status === 'matched' ? [decision.match.tmdbId] : decision?.status === 'filled' ? ['filled'] : [];
  });
  const changes = keys.flatMap((key) => (edits[key] ? [JSON.stringify(edits[key])] : []));

  return new Set(matches).size > 1 || new Set(changes).size > 1;
}

/** Forgets failed searches once, because new rules give other titles. */
export function forgetFailedSearches(state: State): void {
  if (state.namingRules === NAMING_RULES) {
    return;
  }

  for (const [key, decision] of Object.entries(state.decisions)) {
    if (decision.status === 'unmatched' && !decision.isManual) {
      delete state.decisions[key];
    }
  }
  state.namingRules = NAMING_RULES;
}

/** Carries the entries of moved files, before the new names are read. */
export function moveFilmEntries(state: State, moves: Moves): void {
  const moved = [...moves].map(([from, to]) => {
    const key = getFilmKey(from);
    const entries = { decision: state.decisions[key], edits: state.edits[key], history: state.history[from] };
    forget(state, key);
    delete state.history[from];

    return { ...entries, to };
  });

  for (const { decision, edits, history, to } of moved) {
    const key = getFilmKey(to);
    if (decision || edits) {
      forget(state, key);
      Object.assign(state.decisions, decision && { [key]: decision });
      Object.assign(state.edits, edits && { [key]: edits });
    }
    if (history) {
      state.history[to] = mergeWatchData(history, state.history[to]);
    }
  }
}

/** Copies the entries of a series: some episodes may have stayed. */
export function moveSeriesEntries(state: State, moves: Moves, oldUnits: Unit[], units: Unit[]): void {
  const oldKeys = new Map(oldUnits.flatMap(({ key, videos }) => videos.map(({ file }) => [file.relativePath, key])));
  const oldPaths = new Map([...moves].map(([from, to]) => [to, from]));
  const seriesUnits = units.filter(({ kind, key }) => kind === 'series' && !hasChoice(state, key));

  for (const { key, videos } of seriesUnits) {
    const oldKey = videos
      .map(({ file }) => oldKeys.get(oldPaths.get(file.relativePath) ?? ''))
      .find((candidate) => candidate?.startsWith(SERIES_PREFIX) && candidate !== key);
    if (oldKey) {
      const decision = state.decisions[oldKey];
      const edits = state.edits[oldKey];
      Object.assign(state.decisions, decision && { [key]: decision });
      Object.assign(state.edits, edits && { [key]: edits });
    }
  }
}

/** Moves decisions and edits to the new keys of their videos. */
export function upgradeDecisions(state: State, units: Unit[], now: Date, isHeld: (key: string) => boolean): void {
  const keys = new Set(units.map(({ key }) => key));
  for (const unit of units) {
    for (const oldKey of getOldKeys(state, unit, keys)) {
      moveChoice(state, oldKey, unit.key);
    }
  }

  const paths = units.flatMap(({ videos }) => videos.map(({ file }) => getHistoryKey(file.relativePath)));
  removeOrphans(state, new Set([...keys, ...paths]), now, isHeld);
}

function getOldKeys(state: State, { key, kind, title, videos }: Unit, keys: Set<string>): string[] {
  if (kind === 'movie') {
    return videos.map(({ file }) => getFilmKey(file.relativePath)).filter((partKey) => partKey !== key);
  }
  if (hasChoice(state, key)) {
    return [];
  }

  const prefix = getSeriesKey(videos[0]!.file.relativePath, '');
  const oldTitles = new Set(videos.map(({ oldTitle }) => oldTitle.toLowerCase()));
  const isOldTitle = (text: string) =>
    oldTitles.has(text) || (text.startsWith(title.toLowerCase()) && !WORD_START.test(text.slice(title.length)));
  const oldKeys = [...new Set([...Object.keys(state.decisions), ...Object.keys(state.edits)])].filter(
    (oldKey) =>
      oldKey.startsWith(prefix) &&
      !keys.has(oldKey) &&
      hasChoice(state, oldKey) &&
      isOldTitle(oldKey.slice(prefix.length)),
  );

  return hasDifferentChoices(state, oldKeys) ? oldKeys.slice(0, 1) : oldKeys;
}

function moveChoice(state: State, from: string, to: string): void {
  const decision = state.decisions[from];
  const edits = state.edits[from];
  const applied = state.applied[from];
  if (decision && !hasDecision(state, to) && (decision.status !== 'unmatched' || !state.decisions[to])) {
    state.decisions[to] = decision;
  }
  if (edits && !state.edits[to]) {
    state.edits[to] = edits;
  }
  if (applied && !state.applied[to]) {
    state.applied[to] = applied;
  }
  forget(state, from);
}

function hasDecision({ decisions }: State, key: string): boolean {
  const status = decisions[key]?.status;

  return status === 'matched' || status === 'filled';
}

/** Keeps the entries of missing videos for a while: they may return. */
function removeOrphans(state: State, keys: Set<string>, now: Date, isHeld: (key: string) => boolean): void {
  const pathByHistoryKey = new Map(Object.keys(state.history).map((path) => [getHistoryKey(path), path]));
  const known = new Set([
    ...Object.keys(state.decisions),
    ...Object.keys(state.edits),
    ...Object.keys(state.orphans),
    ...pathByHistoryKey.keys(),
  ]);
  for (const key of known) {
    if (keys.has(key) || isHeld(key)) {
      delete state.orphans[key];
      continue;
    }

    state.orphans[key] ??= now.toISOString();
    if (now.getTime() - Date.parse(state.orphans[key]) > ORPHAN_LIFETIME_MS) {
      forget(state, key);
      delete state.history[pathByHistoryKey.get(key) ?? ''];
    }
  }
}

function forget(state: State, key: string): void {
  delete state.decisions[key];
  delete state.edits[key];
  delete state.applied[key];
  delete state.orphans[key];
}
