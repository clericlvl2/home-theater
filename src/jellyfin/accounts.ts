import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { logError } from '../log.ts';
import { PATHS, type State } from '../state.ts';
import { saveState } from '../store.ts';
import { callJellyfin, isUnauthorized, type Session, signIn, VIEWER_NAME } from './client.ts';

export const ADMIN_NAME = 'admin';

const RESET_FILE = /^passwordreset.*\.json$/i;

type User = { Id: string; Name: string; Policy: { IsHidden: boolean } & Record<string, unknown> };
type ResetRequest = { Pin?: string; UserName?: string };

/** Signs in. If the password was lost, sets it again through a PIN. */
export async function signInAsAdmin(state: State, baseUrl: string): Promise<Session> {
  try {
    return await signIn(baseUrl, ADMIN_NAME, state.adminPassword);
  } catch (error) {
    if (!isUnauthorized(error)) {
      throw error;
    }
  }

  logError('The admin password does not match, resetting it');
  const guest: Session = { baseUrl, token: null };
  await callJellyfin<unknown>(guest, 'POST', '/Users/ForgotPassword', { EnteredUsername: ADMIN_NAME });
  const pin = await readResetPin();
  await callJellyfin<unknown>(guest, 'POST', '/Users/ForgotPassword/Pin', { Pin: pin });

  await saveState(state, PATHS.state);
  const session = await signIn(baseUrl, ADMIN_NAME, pin);
  await callJellyfin(session, 'POST', '/Users/Password', { CurrentPw: pin, NewPw: state.adminPassword });

  return signIn(baseUrl, ADMIN_NAME, state.adminPassword);
}

/** Finds or creates the viewer. Touches the password only if it is set. */
export async function setUpViewer(session: Session): Promise<void> {
  const users = await callJellyfin<User[]>(session, 'GET', '/Users');
  const viewer =
    users.find(({ Name }) => Name.toLowerCase() === VIEWER_NAME) ??
    (await callJellyfin<User>(session, 'POST', '/Users/New', { Name: VIEWER_NAME }));
  if (viewer.Policy.IsHidden) {
    await callJellyfin(session, 'POST', `/Users/${viewer.Id}/Policy`, { ...viewer.Policy, IsHidden: false });
  }

  try {
    const viewerSession = await signIn(session.baseUrl, VIEWER_NAME, '');
    await callJellyfin(viewerSession, 'POST', '/Sessions/Logout');
  } catch (error) {
    if (!isUnauthorized(error)) {
      throw error;
    }
    const query = new URLSearchParams({ userId: viewer.Id });
    await callJellyfin(session, 'POST', `/Users/Password?${query}`, { ResetPassword: true });
  }
}

async function readResetPin(): Promise<string> {
  const names = await readdir(PATHS.serverData);
  for (const name of names.filter((item) => RESET_FILE.test(item))) {
    const { Pin, UserName } = JSON.parse(await readFile(join(PATHS.serverData, name), 'utf8')) as ResetRequest;
    if (Pin && UserName?.toLowerCase() === ADMIN_NAME) {
      return Pin;
    }
  }

  throw new Error('Jellyfin did not create a password reset file');
}
