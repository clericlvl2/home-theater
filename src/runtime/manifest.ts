import { join } from 'node:path';

import { IS_WINDOWS, PATHS } from '../state.ts';

const REPOSITORY = 'https://repo.jellyfin.org/files';

export type Archive = { url: string; sha256: string; bytes: number; directory: string };

type Runtime = { archives: Archive[]; server: string; ffmpeg: string; ffprobe: string };

const SERVER_DIR = join(PATHS.runtime, 'server-12.4');
const FFMPEG_DIR = join(PATHS.runtime, 'ffmpeg-7.1.4-3');
const DRIVERS_DIR = join(PATHS.runtime, 'drivers-7.1.4-3');
const WRAPPERS_DIR = join(PATHS.runtime, 'bin');

export const LINUX_WRAPPERS = {
  directory: WRAPPERS_DIR,
  tools: ['ffmpeg', 'ffprobe'],
  toolsDirectory: FFMPEG_DIR,
  libraries: join(DRIVERS_DIR, 'usr', 'lib', 'jellyfin-ffmpeg', 'lib'),
};

const LINUX: Runtime = {
  archives: [
    {
      url: `${REPOSITORY}/server/linux/stable/v12.4/amd64/jellyfin_12.4-amd64.tar.xz`,
      sha256: '29831bfda5699018d1d3058085c6b837fb31da34b5eab3c98259aa12da80375f',
      bytes: 88646976,
      directory: SERVER_DIR,
    },
    {
      url: `${REPOSITORY}/ffmpeg/linux/7.x/7.1.4-3/amd64/jellyfin-ffmpeg_7.1.4-3_portable_linux64-gpl.tar.xz`,
      sha256: 'cab9ff40a47e4232d231e4eb7e4e85fabfeec56c6905266bc94291fc0881f83f',
      bytes: 58599712,
      directory: FFMPEG_DIR,
    },
    {
      url: `${REPOSITORY}/ffmpeg/debian/7.x/7.1.4-3/amd64/jellyfin-ffmpeg7_7.1.4-3-bookworm_amd64.deb`,
      sha256: '0cf62bc2423822c9ec7a38dbc8f526d9a58671bd01843daa7817ece35619fc1c',
      bytes: 45455084,
      directory: DRIVERS_DIR,
    },
  ],
  server: join(SERVER_DIR, 'jellyfin', 'jellyfin'),
  ffmpeg: join(WRAPPERS_DIR, 'ffmpeg'),
  ffprobe: join(WRAPPERS_DIR, 'ffprobe'),
};

const WINDOWS: Runtime = {
  archives: [
    {
      url: `${REPOSITORY}/server/windows/stable/v12.4/amd64/jellyfin_12.4-amd64.zip`,
      sha256: 'd62b5b30390213680fd1fae5484082ae27b2a778cfd40a473ad7b1e4147d75a6',
      bytes: 208872165,
      directory: SERVER_DIR,
    },
  ],
  server: join(SERVER_DIR, 'jellyfin', 'jellyfin.exe'),
  ffmpeg: join(SERVER_DIR, 'jellyfin', 'ffmpeg.exe'),
  ffprobe: join(SERVER_DIR, 'jellyfin', 'ffprobe.exe'),
};

export const RUNTIME = IS_WINDOWS ? WINDOWS : LINUX;
