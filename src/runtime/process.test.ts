import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { IS_WINDOWS, PATHS } from '../state.ts';
import { loadState } from '../store.ts';
import { RUNTIME } from './manifest.ts';
import { startServer, stopLeftover, writeNetworkPort } from './process.ts';

const NETWORK_FILE = join(PATHS.serverConfig, 'network.xml');
const PORT = 8240;

describe('network.xml', () => {
  test('changes only the ports', async () => {
    const content = '<A><InternalHttpPort>1</InternalHttpPort><PublicHttpPort>2</PublicHttpPort><B>3</B></A>';
    await mkdir(PATHS.serverConfig, { recursive: true });
    await writeFile(NETWORK_FILE, content);
    await writeNetworkPort(PORT);

    expect(await readFile(NETWORK_FILE, 'utf8')).toBe(content.replace('1<', `${PORT}<`).replace('2<', `${PORT}<`));
  });

  test.each(['', '<NetworkConfiguration>', '<InternalHttpPort>1</InternalHttpPort>'])(
    'creates a damaged file again: %p',
    async (content) => {
      await mkdir(PATHS.serverConfig, { recursive: true });
      await writeFile(NETWORK_FILE, content);
      await writeNetworkPort(PORT);
      const text = await readFile(NETWORK_FILE, 'utf8');

      expect(text).toContain(`<InternalHttpPort>${PORT}</InternalHttpPort>`);
      expect(text).toContain(`<PublicHttpPort>${PORT}</PublicHttpPort>`);
      expect(text).toEndWith('</NetworkConfiguration>\n');
    },
  );
});

describe.skipIf(IS_WINDOWS)('server process', () => {
  beforeEach(() => mkdir(dirname(RUNTIME.server), { recursive: true }));
  afterEach(() => rm(RUNTIME.server, { force: true }));

  test('kills a leftover that ignores the stop signal', async () => {
    await copyFile('/bin/sh', RUNTIME.server);
    await chmod(RUNTIME.server, 0o755);
    const leftover = Bun.spawn([RUNTIME.server, '-c', "trap '' TERM; while :; do sleep 1; done"]);
    const other = Bun.spawn(['sleep', '60']);
    await Bun.sleep(200);
    await stopLeftover(500);

    expect(leftover.signalCode).toBe('SIGKILL');
    expect(other.exitCode ?? other.signalCode).toBeNull();
    other.kill();
  });

  test('stops the server if the state cannot be saved', async () => {
    await writeFile(RUNTIME.server, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
    const state = { ...(await loadState(PATHS.state)), port: PORT };
    const draft = `${PATHS.state}.new`;
    await mkdir(draft);

    await expect(startServer(state, new AbortController().signal, () => undefined)).rejects.toThrow('EISDIR');
    await rm(draft, { recursive: true });

    expect(state.serverPid).toBeNumber();
    expect(() => process.kill(state.serverPid!, 0)).toThrow('ESRCH');
  });
});
