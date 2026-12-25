import type { Session } from '../jellyfin/client.ts';
import { keepAllHistory } from '../jellyfin/history.ts';
import { removeLibraries } from '../jellyfin/libraries.ts';
import { logError } from '../log.ts';
import { PATHS, type State } from '../state.ts';
import { saveState } from '../store.ts';
import { removeAllLinks } from './links.ts';

/** Clears the library of a folder. Saves each step: a crash may follow. */
export async function leaveFolder(state: State, folder: string, session: Session | null): Promise<void> {
  if (session) {
    await keepAllHistory(session, state, folder);
    await saveState(state, PATHS.state);
  }

  await removeAllLinks(state, folder);
  if (state.staleLinks.length > 0) {
    logError(`Links that could not be removed yet: ${state.staleLinks.length}`);
  }
  state.unreadable = {};
  await removeLibraries(state, folder, session);
}
