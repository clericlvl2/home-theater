import type { State } from '../state.ts';
import { callJellyfin, JellyfinError, type Session } from './client.ts';

const PLUGIN_NAME = 'Open Subtitles';
const PLUGIN_ID = '4b9ed42f-5185-48b5-9803-6ff2989014c4';
const INSTALL_TIMEOUT_MS = 60_000;
const POLL_MS = 1000;
const UNAUTHORIZED = 401;

type Plugin = { Id: string };
type Library = { ItemId: string; LibraryOptions: Record<string, unknown> };
type Culture = { TwoLetterISOLanguageName: string; ThreeLetterISOLanguageName: string };

/** Installs the OpenSubtitles plugin; Jellyfin loads it after a restart. */
export async function installSubtitlePlugin(session: Session): Promise<boolean> {
  if (await hasPlugin(session)) {
    return false;
  }

  const query = new URLSearchParams({ assemblyGuid: PLUGIN_ID });
  await callJellyfin(session, 'POST', `/Packages/Installed/${encodeURIComponent(PLUGIN_NAME)}?${query}`);

  const deadline = Date.now() + INSTALL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await hasPlugin(session)) {
      return true;
    }
    await Bun.sleep(POLL_MS);
  }

  throw new Error('OpenSubtitles plugin was not installed in time');
}

/** Checks an account through the plugin, which signs in to OpenSubtitles.com. */
export async function checkSubtitleAccount(
  session: Session,
  account: { username: string; password: string },
): Promise<boolean> {
  try {
    await callJellyfin(session, 'POST', '/Jellyfin.Plugin.OpenSubtitles/ValidateLoginInfo', {
      Username: account.username,
      Password: account.password,
    });

    return true;
  } catch (error) {
    if (error instanceof JellyfinError && error.status === UNAUTHORIZED) {
      return false;
    }
    throw error;
  }
}

/** Saves the OpenSubtitles account and turns on subtitle downloads. */
export async function enableSubtitles(
  session: Session,
  state: State,
  account: { username: string; password: string },
): Promise<void> {
  const settings = await callJellyfin<Record<string, unknown>>(session, 'GET', `/Plugins/${PLUGIN_ID}/Configuration`);
  await callJellyfin(session, 'POST', `/Plugins/${PLUGIN_ID}/Configuration`, {
    ...settings,
    Username: account.username,
    Password: account.password,
    CredentialsInvalid: false,
  });
  await enableSubtitleDownloads(session, state.language);
}

/** Turns on subtitle downloads in the given language in every library. */
export async function enableSubtitleDownloads(session: Session, languageCode: string): Promise<void> {
  const cultures = await callJellyfin<Culture[]>(session, 'GET', '/Localization/Cultures');
  const language = cultures.find((culture) => culture.TwoLetterISOLanguageName === languageCode);
  const libraries = await callJellyfin<Library[]>(session, 'GET', '/Library/VirtualFolders');

  for (const library of libraries) {
    await callJellyfin(session, 'POST', '/Library/VirtualFolders/LibraryOptions', {
      Id: library.ItemId,
      LibraryOptions: {
        ...library.LibraryOptions,
        SubtitleDownloadLanguages: [language?.ThreeLetterISOLanguageName ?? 'eng'],
        SkipSubtitlesIfEmbeddedSubtitlesPresent: true,
      },
    });
  }
}

async function hasPlugin(session: Session): Promise<boolean> {
  const plugins = await callJellyfin<Plugin[]>(session, 'GET', '/Plugins');

  return plugins.some(({ Id }) => Id.replaceAll('-', '') === PLUGIN_ID.replaceAll('-', ''));
}
