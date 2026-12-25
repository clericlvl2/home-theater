import { describe, expect, test } from 'bun:test';

import { getShorterTitles, pickMatch, type ScoredCandidate, type Unit } from './match.ts';

function createUnit(kind: Unit['kind'], year: number | null): Unit {
  return { key: 'key', kind, title: 'Solaris', year, folderTitle: null, videos: [] };
}

function createCandidate(tmdbId: string, year: number | null, similarity = 1): ScoredCandidate {
  return { tmdbId, name: 'Solaris', year, similarity };
}

describe('with a year', () => {
  test('prefers the same year to the next one', () => {
    const candidates = [createCandidate('1', 2003), createCandidate('2', 2002)];

    expect(pickMatch(candidates, 'Solaris', createUnit('movie', 2002))?.tmdbId).toBe('2');
  });

  test('accepts a neighbour year', () => {
    expect(pickMatch([createCandidate('1', 2003)], 'Solaris', createUnit('movie', 2002))?.tmdbId).toBe('1');
  });

  test('refuses two similar names of one year', () => {
    const candidates = [createCandidate('1', 2002), createCandidate('2', 2002, 0.95)];

    expect(pickMatch(candidates, 'Solaris', createUnit('movie', 2002))).toBeNull();
  });

  test('accepts another name only if it is the only result', () => {
    const translated = createCandidate('1', 2002, 0.1);

    expect(pickMatch([translated], 'Solaris', createUnit('movie', 2002))?.tmdbId).toBe('1');
    expect(pickMatch([translated, createCandidate('2', 1972, 0.1)], 'Solaris', createUnit('movie', 2002))).toBeNull();
  });
});

describe('without a year', () => {
  test('refuses two films with one name, but takes the first series', () => {
    const candidates = [createCandidate('1', 1972), createCandidate('2', 2002)];

    expect(pickMatch(candidates, 'Solaris', createUnit('movie', null))).toBeNull();
    expect(pickMatch(candidates, 'Solaris', createUnit('series', null))?.tmdbId).toBe('1');
  });

  test('refuses short titles', () => {
    expect(pickMatch([createCandidate('1', 2002)], 'Her', createUnit('movie', null))).toBeNull();
  });
});

test('shortens titles for the search', () => {
  expect(getShorterTitles('Мастер и Маргарита 2024')).toEqual([
    'Мастер и Маргарита 2024',
    'Мастер и Маргарита',
    'Мастер и',
  ]);
});
