import { beforeEach, describe, expect, test } from 'bun:test';

import type { Decision, State } from '../state.ts';
import { loadState } from '../store.ts';
import { NOTHING_WATCHED } from '../watchData.ts';
import { forgetFailedSearches, upgradeDecisions } from './decisions.ts';
import { groupUnits, type Unit } from './match.ts';
import { parseVideos } from './parse.ts';
import { createVideoFiles, OLD_NAMES, toNative } from './testVideos.ts';

const TODAY = new Date('2026-12-25');
const DAY_MS = 24 * 60 * 60 * 1000;

let state: State;

beforeEach(async () => {
  state = await loadState('/missing/state.json');
});

function createMatch(tmdbId: string): Decision {
  return { status: 'matched', match: { tmdbId, name: 'Name', year: 2000 }, isManual: true };
}

function upgrade(paths: string[], now = TODAY, isHeld = (_: string) => false): Unit[] {
  const units = groupUnits(parseVideos(createVideoFiles(paths), state));
  upgradeDecisions(state, units, now, isHeld);

  return units;
}

describe('every key of v0.1.0 keeps its match and edits', () => {
  const cases = OLD_NAMES.flatMap(({ files, units }) => units.map(({ key }) => [key, files] as const));
  test.each(cases)('%s', (key, files) => {
    state.decisions[key] = createMatch('7');
    state.edits[key] = { title: 'Mine' };
    const units = upgrade(files);
    const owner = units.find((unit) => state.edits[unit.key]?.title === 'Mine');

    expect(owner).toBeDefined();
    expect(state.decisions[owner!.key]).toEqual(createMatch('7'));
    expect(state.orphans).toEqual({});
  });
});

test('takes the match of one of the old seasons', () => {
  state.decisions['series:.:кухня 1 сезон'] = createMatch('5');
  state.decisions['series:.:кухня 2 сезон'] = createMatch('5');
  upgrade(['Кухня 1 сезон 1 серия.avi', 'Кухня 2 сезон 1 серия.avi']);

  expect(state.decisions).toEqual({ 'series:.:кухня': createMatch('5') });
});

test('does not take the match of a series that is still there', () => {
  state.decisions['series:.:lost girl'] = createMatch('5');
  upgrade(['Lost S01E01.mkv', 'Lost Girl S01E01.mkv']);

  expect(state.decisions['series:.:lost']).toBeUndefined();
});

test('moves the match of a second part to the first one', () => {
  state.decisions['movie:Heat cd2.avi'] = createMatch('5');
  state.decisions['movie:Heat cd1.avi'] = { status: 'unmatched', candidates: [], isManual: false };
  upgrade(['Heat cd1.avi', 'Heat cd2.avi']);

  expect(state.decisions).toEqual({ 'movie:Heat cd1.avi': createMatch('5') });
});

test('forgets missing videos after 30 days', () => {
  state.decisions['movie:Heat.mkv'] = createMatch('5');
  upgrade([]);
  upgrade([], new Date(TODAY.getTime() + 29 * DAY_MS));
  expect(state.decisions['movie:Heat.mkv']).toBeDefined();

  upgrade(['Heat.mkv']);
  expect(state.orphans).toEqual({});

  upgrade([]);
  upgrade([], new Date(TODAY.getTime() + 31 * DAY_MS));
  expect(state.decisions).toEqual({});
  expect(state.orphans).toEqual({});
});

test('forgets the history of missing videos after 30 days', () => {
  const watched = { ...NOTHING_WATCHED, isPlayed: true };
  state.history = { 'Heat.mkv': watched, 'Alien.mkv': watched };
  upgrade(['Alien.mkv']);
  expect(Object.keys(state.history)).toHaveLength(2);

  upgrade(['Alien.mkv'], new Date(TODAY.getTime() + 31 * DAY_MS));
  expect(state.history).toEqual({ 'Alien.mkv': watched });
});

test('does not count the days of unreadable folders', () => {
  state.decisions[toNative('movie:Closed/Heat.mkv')] = createMatch('5');
  upgrade([], TODAY, () => true);

  expect(state.orphans).toEqual({});
});

test('searches again once after a change of the naming rules', () => {
  const failed: Decision = { status: 'unmatched', candidates: [], isManual: false };
  const kept = { matched: createMatch('5'), filled: { status: 'filled', isManual: true } } as const;
  state.namingRules = 1;
  state.decisions = { ...kept, failed };
  forgetFailedSearches(state);
  expect(state.decisions).toEqual(kept);

  state.decisions = { failed };
  forgetFailedSearches(state);
  expect(state.decisions).toEqual({ failed });
});

test('takes the match of files without a title', () => {
  state.decisions[toNative('series:Show/Season 1:s01e02')] = createMatch('5');
  const [unit] = upgrade(['Show/Season 1/S01E01.mkv', 'Show/Season 1/S01E02.mkv']);

  expect(state.decisions).toEqual({ [unit!.key]: createMatch('5') });
});
