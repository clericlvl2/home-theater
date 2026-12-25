import { dirname } from 'node:path';

export const LIBRARY_DIR_NAME = '_HomeTheater';
export const FIRST_NAMING_RULES = 1;
/** Raise it when names are read in another way, to search again. */
export const NAMING_RULES = 2;

export function getFilmKey(relativePath: string): string {
  return `movie:${relativePath}`;
}

/** Marks the date when the video of a history entry was first missing. */
export function getHistoryKey(relativePath: string): string {
  return `history:${relativePath}`;
}

export function getSeriesKey(relativePath: string, title: string): string {
  return `series:${dirname(relativePath)}:${title.toLowerCase()}`;
}
