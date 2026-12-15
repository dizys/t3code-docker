import assert from 'node:assert/strict';
import test from 'node:test';
import { peerTCP, until } from '../scripts/tailnet-readiness.mjs';

test('tailnet acceptance waits for the peer and checks the IP echo independently', async () => {
  const hosts = [];
  await assert.rejects(peerTCP(async host => {
    hosts.push(host);
    if (hosts.length === 1) throw new Error('TCP deadline');
    return host === 'peer' ? 'tcp-roundtrip' : 'wrong response';
  }, 'peer', '100.64.0.2'), /wrong response/);
  assert.deepEqual(hosts, ['peer', 'peer', '100.64.0.2']);
});

test('an unreachable peer still fails at the readiness deadline', async () => {
  await assert.rejects(peerTCP(async () => { throw new Error('TCP deadline'); }, 'peer', '100.64.0.2',
    (label, check) => until(label, check, 1)), /Timed out: tailnet peer TCP connectivity/);
});
