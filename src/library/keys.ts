import { dirname } from 'node:path';

export function getFilmKey(relativePath: string): string {
  return `movie:${relativePath}`;
}

export function getSeriesKey(relativePath: string, title: string): string {
  return `series:${dirname(relativePath)}:${title.toLowerCase()}`;
}
