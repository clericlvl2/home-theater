/** Describes the .deb package. build-deb.ts puts the files there. */
export const PACKAGE = {
  name: 'home-theater',
  executable: '/usr/lib/home-theater/home-theater',
  command: '/usr/bin/home-theater',
  menuFile: '/usr/share/applications/home-theater-package.desktop',
  iconDirectory: '/usr/share/icons/hicolor',
  documents: '/usr/share/doc/home-theater',
};

export const IS_PACKAGED = process.execPath === PACKAGE.executable;
