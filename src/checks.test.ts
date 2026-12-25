import { expect, test } from 'bun:test';
import type { NetworkInterfaceInfo } from 'node:os';

import { getLocalAddress } from './checks.ts';

function createInterface(address: string, changes: Partial<NetworkInterfaceInfo> = {}): NetworkInterfaceInfo[] {
  return [
    { address, netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: null, ...changes },
  ] as NetworkInterfaceInfo[];
}

test.each([
  [['172.16.0.2', '10.0.0.2', '192.168.1.2'], '192.168.1.2'],
  [['172.20.0.2', '10.0.0.2'], '10.0.0.2'],
  [['192.168.56.1', '172.16.0.2'], '172.16.0.2'],
  [['192.168.56.1'], '192.168.56.1'],
  [['8.8.8.8', '172.32.0.1'], null],
])('picks from %p', (addresses, expected) => {
  const interfaces = Object.fromEntries(addresses.map((address, index) => [`eth${index}`, createInterface(address)]));

  expect(getLocalAddress(interfaces)).toBe(expected);
});

test('leaves out virtual, internal and single host interfaces', () => {
  expect(
    getLocalAddress({
      docker0: createInterface('192.168.1.2'),
      lo: createInterface('192.168.1.3', { internal: true }),
      vpn: createInterface('192.168.1.4', { netmask: '255.255.255.255' }),
      eth0: createInterface('10.0.0.5'),
    }),
  ).toBe('10.0.0.5');
});

test('uses a virtual interface only without a better one', () => {
  const external = { 'vEthernet (External)': createInterface('192.168.1.7') };

  expect(getLocalAddress(external)).toBe('192.168.1.7');
  expect(getLocalAddress({ ...external, eth0: createInterface('172.16.0.2') })).toBe('172.16.0.2');
});
