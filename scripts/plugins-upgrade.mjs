// Run via plugins-upgrade.sh inside each disposable container.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';

const phase = process.argv[2];
assert.ok(['baseline', 'candidate', 'rollback'].includes(phase));
const receipt = '/var/lib/t3code/services/upgrade-receipt.json';
const setup = 'http://127.0.0.1:3774';
const secret = 'plugins-upgrade-disposable-token';
const credential = 'upgrade-token';
const port = 18432;
const url = 'http://127.0.0.1:' + port;
const headers = { 'x-t3-setup-key': process.env.T3_SETUP_KEY, 'content-type': 'application/json' };

async function request(route, body) {
  const response = await fetch(setup + route, {
    headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  assert.ok(!text.includes(secret), route + ' exposed the saved credential');
  assert.equal(response.status, 200, route + ' returned ' + response.status);
  return JSON.parse(text);
}

async function until(label, check, timeout = 90000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await pause(250);
  }
  throw new Error(phase + ' timed out waiting for ' + label);
}

async function apply(domain, input) {
  const plan = await request('/services/plan', { domain, ...input });
  const op = await request('/services/apply', {
    domain, planId: plan.id, expectedRevision: plan.expectedRevision,
    idempotencyKey: randomUUID(), acknowledgeAccessImpact: true,
  });
  const result = await until(input.action, async () => {
    const current = await request('/services/operation', { domain, id: op.id });
    return ['succeeded', 'failed', 'rolled-back', 'cancelled'].includes(current.state) && current;
  }, 300000);
  assert.equal(result.state, 'succeeded', result.error || result.state);
  return plan.target;
}

await until('both service controllers', async () => {
  const snapshot = await request('/services').catch(error => {
    if (error.cause?.code !== 'ECONNREFUSED') throw error;
  });
  return ['user', 'system'].every(domain => snapshot?.domains.some(row => row.domain === domain && !row.error));
});
if (phase === 'candidate') {
  assert.equal((await fetch(setup + '/system-plugins', { signal: AbortSignal.timeout(5000) })).status, 401);
  assert.ok((await request('/system-plugins')).plugins.some(plugin => plugin.id === 'tailscale'));
} else {
  // Setup serves the HTML console for unknown paths.
  const response = await fetch(setup + '/system-plugins', { headers, signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/html/);
  await response.body.cancel();
}

const digest = createHash('sha256').update(secret).digest('hex');
const app = `const hash = require('node:crypto').createHash('sha256').update(process.env.UPGRADE_TOKEN).digest('hex');
  require('node:http').createServer((req, res) => res.end(hash)).listen(${port}, '127.0.0.1');`;
const endpoints = [{ port, protocol: 'http' }];
let expected;
if (phase === 'baseline') {
  await request('/credentials/create', { credential: {
    id: credential, type: 'token', secrets: { token: secret },
    fields: { baseUrl: url + '/api/', authType: 'header', authName: 'X-API-Key', testPath: 'projects' },
  } });
  await apply('system', { action: 'install', id: 'tailscale', expectedRevision: 0,
    configuration: { hostname: 'upgrade-fixture', networkMode: 'userspace', enabled: false } });
  const id = await apply('user', { action: 'add', expectedRevision: 0, configuration: {
    name: 'Upgrade fixture', mode: 'executable', executable: '/usr/local/bin/node', argv: ['-e', app],
    cwd: '/tmp', enabled: true, secrets: { UPGRADE_TOKEN: credential }, endpoints,
    health: { kind: 'http', port, path: '/', intervalMs: 1000 },
  } });
  expected = { id };
} else {
  expected = JSON.parse(await readFile(receipt, 'utf8'));
}

const { user, tail } = await until('automatic HTTP startup and disabled Tailscale', async () => {
  const { services } = await request('/services');
  const user = services.find(row => row.domain === 'user' && row.id === expected.id);
  const tail = services.find(row => row.domain === 'system' && row.id === 'tailscale');
  if (user?.observation.state !== 'ready' || tail?.observation.state !== 'disabled') return;
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (!response) return;
  assert.equal(response.status, 200);
  assert.equal(await response.text(), digest, 'Vault value changed');
  return { user, tail };
});
assert.equal(user.enabled, true);
assert.deepEqual(user.config.endpoints, endpoints);
assert.equal(user.config.secrets.UPGRADE_TOKEN, credential);
assert.equal(tail.enabled, false);
assert.equal(tail.config.hostname, 'upgrade-fixture');
assert.equal(tail.config.networkMode, 'userspace');
assert.ok(tail.artifact.digest);
const saved = { id: user.id, config: user.config, tailscale: tail.config, artifact: tail.artifact.digest };
if (phase === 'baseline') await writeFile(receipt, JSON.stringify(saved), { mode: 0o600, flag: 'wx' });
else assert.deepEqual(saved, expected);
if (phase === 'candidate') {
  await apply('user', { action: 'stop', id: user.id, expectedRevision: user.revision });
  const stopped = (await request('/services')).services.find(row => row.id === user.id);
  assert.equal(stopped.observation.state, 'stopped');
  assert.equal(stopped.enabled, true);
}
console.log('PASS', phase, 'service settings, Tailscale package, Vault injection and loopback HTTP');
