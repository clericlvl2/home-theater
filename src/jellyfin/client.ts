const CLIENT_HEADER = 'MediaBrowser Client="Home Theater", Device="Server", DeviceId="home-theater", Version="0.1.0"';
const REQUEST_TIMEOUT_MS = 30_000;

/** An error answer of the Jellyfin API. */
export class JellyfinError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export type Session = { baseUrl: string; token: string | null };

/** Calls the Jellyfin API and returns the parsed body, or null when there is none. */
export async function callJellyfin<Result = null>(
  session: Session,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<Result> {
  const authorization = session.token ? `${CLIENT_HEADER}, Token="${session.token}"` : CLIENT_HEADER;
  const response = await fetch(`${session.baseUrl}${path}`, {
    method,
    headers: { Authorization: authorization, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();

  if (!response.ok) {
    throw new JellyfinError(`Jellyfin ${method} ${path}: HTTP ${response.status} ${text.slice(0, 200)}`, response.status);
  }

  return (text ? JSON.parse(text) : null) as Result;
}

/** Signs in and returns a session with the user's token. */
export async function signIn(baseUrl: string, name: string, password: string): Promise<Session> {
  const result = await callJellyfin<{ AccessToken: string }>(
    { baseUrl, token: null },
    'POST',
    '/Users/AuthenticateByName',
    { Username: name, Pw: password },
  );

  return { baseUrl, token: result.AccessToken };
}
