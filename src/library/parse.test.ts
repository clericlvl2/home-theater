import { describe, expect, test } from 'bun:test';

import type { KnownVideos } from './decisions.ts';
import { groupUnits } from './match.ts';
import { parseVideos } from './parse.ts';
import { createVideoFiles, OLD_NAMES, toNative } from './testVideos.ts';

const MATCH = { status: 'matched', match: { tmdbId: '1', name: 'Film', year: 2000 }, isManual: false } as const;

function parse(paths: string[], known: Partial<KnownVideos> = {}): string[] {
  const units = groupUnits(parseVideos(createVideoFiles(paths), { decisions: {}, edits: {}, ...known }));

  return units.map(({ kind, title, year, videos }) => {
    const numbers = videos.map(({ season, episode, part }) =>
      kind === 'series' ? `S${season}E${episode}` : part ? `part${part.number}` : 'film',
    );

    return `${title} (${year}) ${numbers.join(' ')}`;
  });
}

describe('names that v0.1.0 read correctly', () => {
  const unchanged = ['films with a year', 'season and episode marks', 'episodes without a season', 'course'];
  test.each(OLD_NAMES.filter(({ name }) => unchanged.includes(name)))('$name', ({ files, units }) => {
    const current = groupUnits(parseVideos(createVideoFiles(files))).map(({ key, kind, title, year, videos }) => ({
      key,
      kind,
      title,
      year,
      videos: videos.map(({ file, season, episode }) => ({ path: file.relativePath, season, episode })),
    }));

    expect(current).toEqual(units as typeof current);
  });
});

describe('season and episode in words', () => {
  test.each([
    ['Кухня 2 сезон 3 серия.avi', 'Кухня (null) S2E3'],
    ['Кухня 2-й сезон, 3-я серия.avi', 'Кухня (null) S2E3'],
    ['Физрук. Сезон 1. Серия 5.mkv', 'Физрук (null) S1E5'],
    ['Lost Season 2 Episode 4.mkv', 'Lost (null) S2E4'],
    ['Лост 3 серия 2 сезон.mkv', 'Лост (null) S2E3'],
    ['Show/1 сезон 2 серия.avi', 'Show (null) S1E2'],
  ])('%s', (path, expected) => {
    expect(parse([path])).toEqual([expected]);
  });

  test('joins the seasons of one folder', () => {
    expect(parse(['Кухня 1 сезон 1 серия.avi', 'Кухня 2 сезон 1 серия.avi'])).toEqual(['Кухня (null) S1E1 S2E1']);
  });
});

describe('marks without a title', () => {
  test.each([
    ['Show/Season 1/S01E02.mkv', 'Show (null) S1E2'],
    ['Show/1x02.mkv', 'Show (null) S1E2'],
    ['Show (2010)/S02/S02E03.1080p.mkv', 'Show (2010) S2E3'],
    ['S01E02.mkv', 'S01E02 (null) S1E2'],
  ])('%s', (path, expected) => {
    expect(parse([path])).toEqual([expected]);
  });
});

describe('season folders', () => {
  test.each([
    ['Breaking Bad/Season 1/01. Pilot.mkv', 'Breaking Bad (null) S1E1'],
    ['Dark/S02/Episode 7.mkv', 'Dark (null) S2E7'],
    ['Дом (2004)/Сезон 3/Серия 12.avi', 'Дом (2004) S3E12'],
    ['Лост/2 сезон/5.avi', 'Лост (null) S2E5'],
    ['Лост/2 сезон/E05.avi', 'Лост (null) S2E5'],
    ['Season 1/Fargo E03.mkv', 'Fargo (null) S1E3'],
    ['Season 1/03.mkv', '03 (null) film'],
    ['Dark/S02/Making of.mkv', 'Making of (null) film'],
  ])('%s', (path, expected) => {
    expect(parse([path, `${path.slice(0, path.lastIndexOf('/'))}/Other film 1999.mkv`])[0]).toBe(expected);
  });
});

describe('episodes without a season', () => {
  test('needs two files with the same title', () => {
    expect(parse(['Naruto E01.mkv', 'Naruto E02.mkv'])).toEqual(['Naruto (null) S1E1 S1E2']);
    expect(parse(['Naruto E01.mkv', 'Bleach E02.mkv'])).toEqual(['Naruto E01 (null) film', 'Bleach E02 (null) film']);
  });

  test('takes a mark before a year for a film', () => {
    expect(parse(['Star Wars Episode 4 1977.mkv', 'Star Wars Episode 5 1980.mkv'])).toEqual([
      'Star Wars Episode 4 (1977) film',
      'Star Wars Episode 5 (1980) film',
    ]);
  });
});

describe('numbers after a group name', () => {
  test('needs a group and two files', () => {
    expect(parse(['[Group] Bebop - 01 [1080p].mkv', '[Group] Bebop - 02v2.mkv'])).toEqual(['Bebop (null) S1E1 S1E2']);
    expect(parse(['[Group] Akira - 01.mkv'])).toEqual(['Akira - 01 (null) film']);
    expect(parse(['Bebop - 01.mkv', 'Bebop - 02.mkv'])).toHaveLength(2);
  });
});

describe('parts of a film', () => {
  test('joins discs and parts in the order of their numbers', () => {
    expect(parse(['Идиот cd2.avi', 'Идиот cd1.avi'])).toEqual(['Идиот (null) part1 part2']);
    expect(parse(['Stalker.1979.Part2.avi', 'Stalker.1979.Part1.avi'])).toEqual(['Stalker (1979) part1 part2']);
  });

  test.each([
    ['parts before the year', ['Dune Part 1 2021.mkv', 'Dune Part 2 2024.mkv']],
    ['disc sizes', ['Heat.1995.DVD5.mkv', 'Heat.1995.DVD9.mkv']],
    ['different years', ['Solaris 1972 cd1.avi', 'Solaris 2002 cd2.avi']],
    ['different folders', ['a/Heat cd1.avi', 'b/Heat cd2.avi']],
    ['the same number twice', ['Heat cd1.avi', 'Heat cd1.mkv']],
  ])('leaves %s apart', (_, paths) => {
    expect(parse(paths)).toHaveLength(2);
  });

  test('joins files with one match, but not with different ones', () => {
    const paths = ['Heat cd1.avi', 'Heat cd2.avi'];
    const other = { ...MATCH, match: { ...MATCH.match, tmdbId: '2' } };

    expect(parse(paths, { decisions: { 'movie:Heat cd1.avi': MATCH, 'movie:Heat cd2.avi': MATCH } })).toHaveLength(1);
    expect(parse(paths, { decisions: { 'movie:Heat cd1.avi': MATCH, 'movie:Heat cd2.avi': other } })).toHaveLength(2);
  });
});

describe('names from the folder', () => {
  test.each([
    ['Alien (1979)/video.mkv', 'Alien (1979) film'],
    ['Heat (1995)/1.mkv', 'Heat (1995) film'],
    ['Films/12.(2007).mkv', '12 (2007) film'],
    ['video.mkv', 'video (null) film'],
  ])('%s', (path, expected) => {
    expect(parse([path])).toEqual([expected]);
  });

  test('needs one video in the folder', () => {
    expect(parse(['Alien (1979)/video.mkv', 'Alien (1979)/movie.mkv'])).toEqual([
      'video (null) film',
      'movie (null) film',
    ]);
  });
});

test('keeps a film that the user matched or edited', () => {
  const path = toNative('Dark/Season 2/01.mkv');
  const key = `movie:${path}`;

  expect(parse([path], { decisions: { [key]: { ...MATCH, isManual: true } } })).toEqual(['01 (null) film']);
  expect(parse([path], { edits: { [key]: { title: 'Mine' } } })).toEqual(['01 (null) film']);
});

test('reads an episode again if v0.1.0 matched it as a film by itself', () => {
  const paths = [1, 2].map((number) => toNative(`Dark/S02/Episode ${number}.mkv`));

  expect(parse(paths, { decisions: { [`movie:${paths[0]}`]: MATCH } })).toEqual(['Dark (null) S2E1 S2E2']);
});
