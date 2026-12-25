import { dirname } from 'node:path';

export const FIRST_NAMING_RULES = 1;
/** Raise it when names are read in another way, to search again. */
export const NAMING_RULES = 2;

export function getFilmKey(relativePath: string): string {
  return `movie:${relativePath}`;
}

export function getSeriesKey(relativePath: string, title: string): string {
  return `series:${dirname(relativePath)}:${title.toLowerCase()}`;
}
