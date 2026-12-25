import { logError } from '../log.ts';
import { CONTROL_PORT, PATHS, type State } from '../state.ts';
import { saveState } from '../store.ts';
import { detectAcceleration } from './acceleration.ts';
import { ADMIN_NAME, signInAsAdmin, setUpViewer } from './accounts.ts';
import { callJellyfin, JellyfinError, type Session } from './client.ts';
import { addLibraries, findOwnLibraries } from './libraries.ts';

const SERVER_NAME = 'Home Theater';
const FORBIDDEN = 403;
const CONTROL_ORIGIN = `http://127.0.0.1:${CONTROL_PORT}`;

export async function setUpServer(state: State, folder: string, baseUrl: string): Promise<Session> {
  const guest: Session = { baseUrl, token: null };
  const { StartupWizardCompleted } = await callJellyfin<{ StartupWizardCompleted: boolean }>(
    guest,
    'GET',
    '/System/Info/Public',
  );
  if (!StartupWizardCompleted) {
    state.completedSteps = [];
    state.libraries = [];
    await completeWizard(state, guest);
  }

  const session = await signInAsAdmin(state, baseUrl);
  await setUpViewer(session).catch(logError);
  await updateAcceleration(state, session).catch(logError);
  await limitOrigins(session).catch(logError);

  await findOwnLibraries(state, folder, session);
  if (!state.completedSteps.includes('libraries')) {
    await addLibraries(state, folder, session);
    state.completedSteps.push('libraries');
  }
  await saveState(state, PATHS.state);

  return session;
}

async function completeWizard(state: State, guest: Session): Promise<void> {
  await callJellyfin(guest, 'POST', '/Startup/Configuration', {
    ServerName: SERVER_NAME,
    UICulture: state.language,
    MetadataCountryCode: state.country,
    PreferredMetadataLanguage: state.language,
  });
  await callJellyfin<unknown>(guest, 'GET', '/Startup/User');
  await callJellyfin(guest, 'POST', '/Startup/User', { Name: ADMIN_NAME, Password: state.adminPassword }).catch(
    (error: unknown) => {
      const hasPassword = error instanceof JellyfinError && error.status === FORBIDDEN;
      if (!hasPassword) {
        throw error;
      }
    },
  );
  await callJellyfin(guest, 'POST', '/Startup/RemoteAccess', { EnableRemoteAccess: false });
  await callJellyfin(guest, 'POST', '/Startup/Complete');
}

/** Checks the encoder at each start: the graphics card may change. */
async function updateAcceleration(state: State, session: Session): Promise<void> {
  const acceleration = await detectAcceleration();
  const encoding = await callJellyfin<Record<string, unknown>>(session, 'GET', '/System/Configuration/encoding');
  if (encoding.HardwareAccelerationType !== acceleration) {
    await callJellyfin(session, 'POST', '/System/Configuration/encoding', {
      ...encoding,
      HardwareAccelerationType: acceleration,
    });
  }
  state.acceleration = acceleration;
}

/** Sets one origin, because an empty list allows every site. */
async function limitOrigins(session: Session): Promise<void> {
  const configuration = await callJellyfin<{ CorsHosts?: string[] }>(session, 'GET', '/System/Configuration');
  const { CorsHosts: hosts = [] } = configuration;
  if (hosts.length !== 1 || hosts[0] !== CONTROL_ORIGIN) {
    await callJellyfin(session, 'POST', '/System/Configuration', { ...configuration, CorsHosts: [CONTROL_ORIGIN] });
  }
}
