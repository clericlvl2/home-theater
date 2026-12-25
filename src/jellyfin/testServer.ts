import { spyOn } from 'bun:test';
import { type Dirent, readdirSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';

import { VIEWER_NAME, type Session } from './client.ts';

type UserData = Record<string, unknown>;
type Item = { Id: string; Type: string; Name: string; Path: string; UserData: UserData };
type Folder = { Name: string; Locations: string[] };

const BASE_URL = 'http://jellyfin.test';
const NOTHING = { Played: false, PlayCount: 0, PlaybackPositionTicks: 0, LastPlayedDate: null, IsFavorite: false };

/** Imitates Jellyfin: an item with another path loses its user data. */
export class TestServer {
  readonly session: Session = { baseUrl: BASE_URL, token: 'token' };
  readonly requests: string[] = [];
  readonly failingItems = new Set<string>();
  items: Item[] = [];
  libraries: Folder[] = [];
  onRequest: (request: string) => void = () => undefined;

  private readonly fetchSpy = spyOn(globalThis, 'fetch');

  constructor() {
    this.fetchSpy.mockImplementation(((url: string, init?: RequestInit) => this.answer(new URL(url), init)) as typeof fetch);
  }

  close(): void {
    this.fetchSpy.mockRestore();
  }

  scan(): void {
    const paths = this.libraries.flatMap(({ Locations }) => Locations.flatMap(listVideos));
    const shows = [...new Set(paths.flatMap(getSeriesPath))];
    this.items = [...paths, ...shows].map(
      (path) =>
        this.items.find(({ Path }) => Path === path) ?? {
          Id: Bun.hash(path).toString(36),
          Type: getType(path),
          Name: basename(path),
          Path: path,
          UserData: { ...NOTHING },
        },
    );
  }

  getItem(name: string): Item | undefined {
    return this.items.find(({ Path }) => basename(Path).includes(name));
  }

  private async answer(url: URL, { method = 'GET', body }: RequestInit = {}): Promise<Response> {
    const request = `${method} ${url.pathname}`;
    if (url.origin !== BASE_URL) {
      return new Response('{}');
    }

    this.requests.push(request);
    this.onRequest(request);
    const itemId = /^\/UserItems\/(.+)\/UserData$/.exec(url.pathname)?.[1];
    const item = this.items.find(({ Id }) => Id === itemId);
    if (item) {
      if (this.failingItems.has(item.Id)) {
        return new Response('failure', { status: 500 });
      }
      Object.assign(item.UserData, JSON.parse(String(body)));
    }

    return Response.json(this.getResult(request, url, body) ?? null);
  }

  private getResult(request: string, url: URL, body: unknown): unknown {
    const name = url.searchParams.get('name') ?? '';
    switch (request) {
      case 'GET /Users':
        return [{ Id: 'viewer', Name: VIEWER_NAME }];
      case 'GET /Items':
        return { Items: this.items };
      case 'GET /Library/VirtualFolders':
        return this.libraries;
      case 'POST /Library/VirtualFolders': {
        const { LibraryOptions } = JSON.parse(String(body)) as { LibraryOptions: { PathInfos: { Path: string }[] } };
        this.libraries.push({ Name: name, Locations: LibraryOptions.PathInfos.map(({ Path }) => Path) });
        return null;
      }
      case 'DELETE /Library/VirtualFolders':
        this.libraries = this.libraries.filter(({ Name }) => Name !== name);
        this.scan();
        return null;
      case 'POST /Items/RemoteSearch/Movie':
      case 'POST /Items/RemoteSearch/Series':
        return [];
      default:
        return null;
    }
  }
}

function listVideos(directory: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  return entries.flatMap((entry) => {
    const path = join(directory, entry.name);

    return entry.isDirectory() ? listVideos(path) : entry.name.endsWith('.mkv') ? [path] : [];
  });
}

function getSeriesPath(path: string): string[] {
  return path.includes(`${sep}Shows${sep}`) ? [dirname(dirname(path))] : [];
}

function getType(path: string): string {
  if (path.includes(`${sep}Movies${sep}`)) {
    return 'Movie';
  }
  if (!path.includes(`${sep}Shows${sep}`)) {
    return 'Video';
  }

  return path.endsWith('.mkv') ? 'Episode' : 'Series';
}
