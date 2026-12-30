import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { paths, containerBoot } from '../docker/services/paths.mjs';
import { createUserTools } from '../docker/services/user-tools.mjs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore, ServiceError } from '../docker/services/store.mjs';
import { createController } from '../docker/services/controller.mjs';
import { createSupervision } from '../docker/services/supervision.mjs';
import { createNetwork } from '../docker/services/network.mjs';
import { createServicesAPI } from '../docker/services/client.mjs';
import { customDefinition, systemDefinition } from '../docker/services/definition.mjs';
import { inspectTar } from '../docker/services/archive.mjs';
import { logWriter, readLogs } from '../docker/services/logs.mjs';

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 't3-services-recovery-'));
  const store = openStore(root, { domain: options.domain || 'user' });
  t.after(async () => { store.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { store, root };
}
const connection = { id: 'lan', kind: 'connection', revision: 1, name: 'LAN', provider: 'existing-network', ownership: 'external' };
const service = { id: 'preview', kind: 'service', revision: 1, enabled: true, config: { name: 'Preview', endpoints: [{ port: 8080, protocol: 'http' }] } };
const routeInput = { action: 'route-save', expectedRevision: 0, configuration: { name: 'Preview route', serviceDomain: 'user', serviceId: 'preview', connection: 'lan', endpoint: 8080, host: 'localhost', port: 8080, topology: 'host-mapping' } };
const commit = (store, plan) => store.apply({ planId: plan.id, expectedRevision: plan.expectedRevision, idempotencyKey: randomUUID() });

test('routes recheck dependencies before making any forwarding changes', async t => {
  const { store } = await fixture(t);
  store.put(connection); store.put(service);
  const network = createNetwork({ store });
  const plan = await network.plan(routeInput), op = commit(store, plan);
  store.put({ ...connection, revision: 2 });
  await assert.rejects(network.execute(op), /changed/);
  assert.equal(store.get(plan.target), null);
});
test('disabled service ports remain reserved and routed endpoints cannot silently change', async t => {
  const { store } = await fixture(t);
  const config = customDefinition({ name: 'Preview', mode: 'executable', executable: '/bin/true', cwd: '/tmp', enabled: false, endpoints: [{ port: 8080, protocol: 'http' }] });
  store.put({ ...service, enabled: false, config });
  const controller = createController({ store, supervisor: {}, tools: { resolve: async () => ({ receipt: {} }) }, peerPorts: async () => [{ id: 'openssh', endpoints: [{ port: 2222, protocol: 'ssh' }] }] });
  t.after(() => controller.close());
  for (const port of [8080, 2222]) await assert.rejects(controller.plan({ action: 'add', expectedRevision: 0, configuration: { ...config, endpoints: [{ port, protocol: 'http' }] } }), /declares that port/);
  store.put({ id: 'route', kind: 'route', revision: 1, service: 'preview', serviceDomain: 'user', connection: 'lan', endpoint: { port: 8080, protocol: 'http' } });
  await assert.rejects(controller.plan({ action: 'edit', id: 'preview', expectedRevision: 1, configuration: { ...config, endpoints: [] } }), /before changing their declared endpoints/);
});

test('client evidence becomes stale after edits and can be renewed against the current generation', async t => {
  const { store } = await fixture(t);
  store.put(connection); store.put(service); store.setMeta('observation:preview', { state: 'ready' });
  const network = createNetwork({ store });
  const save = async input => { const op = commit(store, await network.plan(input)); await network.execute(op); op.state = 'succeeded'; store.saveOperation(op); return store.get(op.target); };
  let route = await save(routeInput);
  route = await save({ action: 'client-observed', id: route.id, expectedRevision: route.revision, configuration: { reported: true } });
  assert.equal((await network.snapshot()).routes[0].state, 'client-reported');
  store.put({ ...service, revision: 2 });
  assert.equal((await network.snapshot()).routes[0].verificationStale, true);
  await save({ action: 'client-observed', id: route.id, expectedRevision: route.revision, configuration: { reported: true } });
  assert.equal((await network.snapshot()).routes[0].state, 'client-reported');
});

test('forwarding recovery reuses the exact nested operation and requires maintenance permission', async t => {
  const { store } = await fixture(t);
  store.put({ ...connection, provider: 'tailscale', serviceId: 'tailscale', ownership: 'managed-system' }); store.put(service);
  const connector = { id: 'tailscale', revision: 5, enabled: true, details: { authGeneration: 1 }, observation: { connection: { state: 'Running' } } };
  let attempts = [], lost = true;
  const rootPlan = { id: randomUUID(), expectedRevision: 5, review: { effect: 'Forward TCP' } };
  const systemRequest = async (action, input) => {
    if (action === 'plan') return rootPlan;
    assert.equal(action, 'apply'); attempts.push(input);
    if (lost) { lost = false; throw new ServiceError('controller-unavailable', 'Response lost'); }
    return { id: 'same-root-operation', state: 'succeeded' };
  };
  const network = createNetwork({ store, systemSnapshot: async () => ({ services: [connector] }), systemRequest });
  const plan = await network.plan({ ...routeInput, configuration: { ...routeInput.configuration, topology: 'tailnet' } });
  const controller = createController({ store, supervisor: {}, tools: {} });
  t.after(() => controller.close());
  assert.equal(controller.requiresMaintenance({ planId: plan.id }), true);
  const op = commit(store, plan);
  await assert.rejects(network.execute(op), /Response lost/);
  await network.execute(store.operation(op.id));
  assert.deepEqual(attempts[0], attempts[1]); assert.equal(attempts[0].idempotencyKey, op.id);
  assert.equal(store.get(plan.target).connection, 'lan');
  const api = createServicesAPI({ request: async (domain, action, input) => ({ maintenance: controller.requiresMaintenance(input) }) });
  assert.equal(await api.requiresMaintenance('/services/apply', { domain: 'user', planId: plan.id }), true);
  assert.equal(await api.requiresMaintenance('/services/authentication', { domain: 'system', id: 'tailscale' }), true);
  assert.equal(await api.requiresMaintenance('/services/logs', { domain: 'user', id: 'preview' }), false);
});

test('new cross-domain dependents block system uninstall before the payload is stopped', async t => {
  const { store } = await fixture(t, { domain: 'system' });
  const resource = { ...service, id: 'openssh', config: { ...service.config, shutdownMs: 100, enabled: true } };
  store.put(resource);
  let references = [], stops = 0;
  const controller = createController({ store, supervisor: { stop: async () => { stops++; }, observe: async () => ({ up: true }) }, networkReferences: async () => references });
  t.after(() => controller.close());
  const plan = await controller.plan({ action: 'uninstall', id: 'openssh', expectedRevision: 1 });
  references = [{ service: 'openssh', serviceDomain: 'system', name: 'New route' }];
  assert.throws(() => controller.apply({ planId: plan.id, expectedRevision: 1, idempotencyKey: randomUUID() }), /another way to reach/);
  const op = controller.apply({ planId: plan.id, expectedRevision: 1, idempotencyKey: randomUUID(), acknowledgeAccessImpact: true });
  await controller.reconcile(); while (!controller.idle()) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(controller.operation(op.id).code, 'dependencies'); assert.equal(stops, 0); assert.equal(store.get('openssh').enabled, true);
});
test('uninstall waits for actual software removal and leaves a truthful retryable registration on failure', async t => {
  const { store } = await fixture(t, { domain: 'system' });
  const artifact = { path: '/fixture/installed', manager: 'mise', components: [] };
  store.put({ ...service, id: 'openssh', artifact, config: { ...service.config, shutdownMs: 100, enabled: true } });
  let fail = true, removals = 0;
  const controller = createController({ store, boot: 'fixture', supervisor: { stop: async () => {}, observe: async () => ({ up: false }) },
    artifacts: { remove: async () => { removals++; if (fail) throw new ServiceError('package-manager', 'Removal failed'); return { softwareRemoved: true, settingsRetained: true, identitiesRetained: true }; } } });
  t.after(() => controller.close());
  const apply = async () => {
    const plan = await controller.plan({ action: 'uninstall', id: 'openssh', expectedRevision: store.get('openssh').revision });
    const args = { planId: plan.id, expectedRevision: plan.expectedRevision, idempotencyKey: randomUUID(), acknowledgeAccessImpact: true };
    const op = controller.apply(args); await controller.reconcile(); while (!controller.idle()) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(controller.apply(args).id, op.id); return controller.operation(op.id);
  };
  assert.equal((await apply()).state, 'failed'); assert.deepEqual(store.get('openssh').artifact, artifact); assert.equal(store.get('openssh').uninstalled, undefined); assert.equal(store.get('openssh').enabled, false);
  fail = false; assert.equal((await apply()).state, 'succeeded'); assert.equal(removals, 2);
  assert.equal(store.get('openssh').artifact, null); assert.equal(store.get('openssh').uninstalled, true); assert.equal(store.get('openssh').removal.softwareRemoved, true);
});
test('reviewed Mise migration keeps a temporarily stopped legacy service stopped and retains rollback software', async t => {
  const { store } = await fixture(t, { domain: 'system' });
  const oldArtifact = { path: '/fixture/old', version: '1.0.0' }, nextArtifact = { manager: 'mise', version: '1.0.0', path: '/fixture/mise', payloads: [] };
  const config = { name: 'Tailscale', enabled: true, shutdownMs: 100, endpoints: [] };
  store.put({ id: 'tailscale', kind: 'service', revision: 1, enabled: true, config, artifact: oldArtifact, stoppedBoot: 'fixture' });
  let starts = 0, removals = 0;
  const controller = createController({ store, boot: 'fixture', supervisor: { stop: async () => {}, start: async () => { starts++; }, observe: async () => ({ up: false }) },
    artifacts: { selection: () => nextArtifact, install: async () => nextArtifact, remove: async () => { removals++; } }, system: { configureSystem: async () => ({}), paths: {} } });
  t.after(() => controller.close());
  await controller.reconcile(); assert.equal(store.get('tailscale').artifact.manager, undefined);
  const plan = await controller.plan({ action: 'migrate', id: 'tailscale', expectedRevision: 1 }); assert.match(plan.review.effect, /stopped or disabled service stays stopped/);
  const op = controller.apply({ planId: plan.id, expectedRevision: 1, idempotencyKey: randomUUID(), acknowledgeAccessImpact: true });
  await controller.reconcile(); while (!controller.idle()) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(controller.operation(op.id).state, 'succeeded'); assert.equal(store.get('tailscale').artifact.manager, 'mise');
  assert.equal(store.get('tailscale').stoppedBoot, 'fixture'); assert.equal(starts, 0); assert.equal(removals, 0);
});
test('editing a legacy service does not silently migrate its package ownership', async t => {
  const { store } = await fixture(t, { domain: 'system' });
  const config = systemDefinition('tailscale', { hostname: 'fixture', enabled: false }), artifact = { path: '/fixture/old', version: '1.0.0' };
  store.put({ id: 'tailscale', kind: 'service', revision: 1, enabled: false, config, artifact });
  let installs = 0;
  const controller = createController({ store, supervisor: { stop: async () => {}, observe: async () => ({ up: false }) },
    artifacts: { selection: () => ({ manager: 'mise' }), install: async () => { installs++; } }, system: { configureSystem: async () => ({}), paths: {} } });
  t.after(() => controller.close());
  const plan = await controller.plan({ action: 'edit', id: 'tailscale', expectedRevision: 1, configuration: { hostname: 'fixture-renamed', enabled: false } });
  assert.deepEqual(plan.review.downloads, []);
  const op = controller.apply({ planId: plan.id, expectedRevision: 1, idempotencyKey: randomUUID() });
  await controller.reconcile(); while (!controller.idle()) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(controller.operation(op.id).state, 'succeeded'); assert.equal(installs, 0); assert.deepEqual(store.get('tailscale').artifact, artifact);
});

test('finish preserves each failed launch after a successful run', { skip: process.getuid() === 0 }, async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 't3-launch-'));
  const env = { HOME: home, T3CODE_HOME: home };
  const store = openStore(paths('user', env).root, { domain: 'user' });
  t.after(async () => { store.close(); await fs.rm(home, { recursive: true, force: true }); });
  const cwd = path.join(home, 'project');
  await fs.mkdir(cwd);
  const config = customDefinition({ name: 'Preview', mode: 'executable', executable: '/bin/true', cwd, enabled: true });
  const { receipt } = await createUserTools({ home, stateHome: store.root }).resolve(config);
  store.put({ ...service, config, receipt });
  const invoke = (script, ...args) => spawnSync(process.execPath, [`docker/services/${script}.mjs`, 'user', 'preview', ...args], { env }).status;
  assert.equal(invoke('execute'), 0);
  assert.equal(invoke('finish', '0', '0'), 125);
  await fs.rmdir(cwd);

  const controller = createController({ store, boot: containerBoot(), supervisor: { observe: async () => ({ up: false }) } });
  t.after(() => controller.close());
  for (const count of [1, 2]) {
    assert.equal(invoke('execute'), 126);
    const exit = store.meta('exit:preview');
    assert.match(exit.reason, /Review it before retrying/);
    assert.equal(invoke('finish', '126', '0'), 125);
    assert.deepEqual(store.meta('exit:preview'), exit);
    await controller.reconcile();
    assert.equal(store.get('preview').restart.failures.length, count);
  }
});

test('restart budget is bounded and temporary stop takes precedence over an expired backoff', async t => {
  const { store } = await fixture(t);
  let now = 10000, starts = 0;
  const config = customDefinition({ name: 'Crash', mode: 'executable', executable: '/bin/true', cwd: '/tmp', enabled: true });
  store.put({ id: 'crash', kind: 'service', revision: 1, enabled: true, config, receipt: {} });
  const supervisor = { observe: async () => ({ up: false }), start: async () => { starts++; }, stop: async () => {} };
  const controller = createController({ store, supervisor, now: () => now, boot: 'boot', tools: { resolve: async () => ({ receipt: {} }) } });
  t.after(() => controller.close());
  for (let i = 0; i < 6; i++) { store.setMeta('exit:crash', { runId: String(i), boot: 'boot', exitCode: 1 }); await controller.reconcile(); now += 1000; }
  assert.equal(store.get('crash').restart.exhausted, true); assert.equal(starts, 0);
  store.put({ ...store.get('crash'), restart: { nextAt: 1 }, stoppedBoot: 'boot' }); now += 60000;
  await controller.reconcile(); assert.equal(starts, 0); assert.equal(store.meta('observation:crash').state, 'stopped');
});

test('an unexpected start error is retried within the restart limit, while a review error is not', async t => {
  const { store } = await fixture(t);
  let now = 10000, starts = 0, failing = Infinity, failure;
  const config = customDefinition({ name: 'Boot', mode: 'executable', executable: '/bin/true', cwd: '/tmp', enabled: true });
  const reset = () => store.put({ id: 'boot', kind: 'service', revision: 1, enabled: true, config, receipt: {} });
  const supervisor = { observe: async () => ({ up: false }), stop: async () => {}, start: async () => { starts++; if (starts <= failing) throw failure; } };
  const controller = createController({ store, supervisor, now: () => now, boot: 'boot', tools: { resolve: async () => ({ receipt: {} }) } });
  t.after(() => controller.close());
  const logged = t.mock.method(console, 'error', () => {});
  failure = Object.assign(new Error('Command failed'), { cmd: '/usr/bin/s6-svc -u /secret/path', code: 111, stderr: 'secret output' });

  reset(); failing = 1; await controller.reconcile();
  assert.equal(store.get('boot').restart.exhausted, undefined); assert.equal(starts, 1);
  await controller.reconcile(); assert.equal(starts, 1, 'the retry waits for its delay');
  assert.equal(store.meta('observation:boot').state, 'restarting');
  now += 5000; await controller.reconcile();
  assert.equal(starts, 2); assert.equal(store.get('boot').restart.nextAt, null);
  assert.deepEqual(logged.mock.calls.map(call => call.arguments), [['[services] boot could not start: s6-svc 111']]);

  reset(); starts = 0; failing = Infinity; now += 600000;
  for (let i = 0; i < 20; i++) { await controller.reconcile(); now += 30000; }
  assert.equal(starts, 6); assert.equal(store.get('boot').restart.exhausted, true);
  assert.equal(store.meta('observation:boot').state, 'failed');

  reset(); starts = 0; failure = new ServiceError('network-conflict', 'Review this.');
  for (let i = 0; i < 3; i++) { await controller.reconcile(); now += 60000; }
  assert.equal(starts, 1); assert.equal(store.get('boot').restart.reason, 'Review this.');
});

test('a lost scan request during a start is sent again before the service starts', async t => {
  const { store, root } = await fixture(t);
  let now = 10000, scans = 0, registered = false, up = false;
  const config = customDefinition({ name: 'Boot', mode: 'executable', executable: '/bin/true', cwd: '/tmp', enabled: true });
  store.put({ id: 'boot', kind: 'service', revision: 1, enabled: true, config, receipt: {} });
  const timeouts = [];
  const run = async (file, args, options) => {
    const name = path.basename(file), failed = Object.assign(new Error('Command failed'), { cmd: file, code: 111 });
    if (name === 's6-svscanctl') { timeouts.push(options.timeout); if (++scans === 1) throw failed; registered = true; }
    else if (!registered) throw failed;
    else if (name === 's6-svc') up = args[0] === '-u';
    return { stdout: args.includes('up,pid,exitcode,signal') ? `${up} 7 0 NA\n` : `${up}\n` };
  };
  const supervisor = createSupervision({ scan: path.join(root, 'scan'), domain: 'user', run });
  const controller = createController({ store, supervisor, now: () => now, boot: 'boot', tools: { resolve: async () => ({ receipt: {} }) } });
  t.after(() => controller.close());
  t.mock.method(console, 'error', () => {});
  await controller.reconcile(); assert.equal(up, false);
  for (let i = 0; i < 4 && !up; i++) { now += 61000; await controller.reconcile(); }
  assert.equal(up, true); assert.equal(store.get('boot').restart.exhausted, undefined);
  assert.equal(timeouts[1], 2000, 'a stuck supervisor cannot hold up status checks');
});

test('a restart during configuration recovery resumes the saved previous configuration', async t => {
  const { store } = await fixture(t);
  const config = customDefinition({ name: 'Original', mode: 'executable', executable: '/bin/true', cwd: '/tmp', enabled: false });
  const previous = { id: 'preview', kind: 'service', revision: 1, enabled: false, config, receipt: {} };
  store.put(previous);
  const plan = store.plan({ target: previous.id, action: 'edit', expectedRevision: 1, previous, candidate: { config: { ...config, name: 'Bad candidate' } }, review: {} });
  const op = commit(store, plan);
  store.put({ ...previous, revision: 2, config: { ...config, name: 'Bad candidate' } });
  store.saveOperation({ ...op, state: 'working', phase: 'restore', activated: true });
  const controller = createController({ store, supervisor: { observe: async () => ({ up: false }), stop: async () => {} } });
  t.after(() => controller.close());
  await controller.reconcile(); assert.equal(store.get('preview').config.name, 'Original');
  assert.equal(controller.operation(op.id).state, 'rolled-back'); assert.equal(store.get('preview').revision, 3);
});

function tar(members) {
  const buffers = [];
  for (const [name, kind = '0', link = ''] of members) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100); header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116); header.write('00000000000\0', 124); header.write('00000000000\0', 136);
    header.fill(32, 148, 156); header.write(kind, 156); header.write(link, 157, 100); header.write('ustar\0', 257);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    buffers.push(header);
  }
  return Buffer.concat([...buffers, Buffer.alloc(1024)]);
}
test('archive inspection rejects traversal, link ancestry, hardlinks, devices and corrupt headers', () => {
  assert.equal(inspectTar(tar([['usr/bin/service']])).length, 1);
  for (const entries of [[['../escape']], [['/absolute']], [['usr', '2', '../outside'], ['usr/bin/payload']], [['link', '2', '../../outside']], [['hard', '1']], [['device', '3']], [['receipt.json']]]) assert.throws(() => inspectTar(tar(entries)), /unsafe layout/);
  const corrupt = tar([['okay']]); corrupt[0] ^= 1; assert.throws(() => inspectTar(corrupt), /unsafe layout/);
});

test('logs redact multiline and long-line boundaries and cursors retain equal-time stream entries', async t => {
  const { root } = await fixture(t), originalNow = Date.now;
  Date.now = () => 123456;
  try {
    const out = logWriter(root, 'preview', 'run', 'stdout', ['canary-secret', 'multi\nline']);
    const err = logWriter(root, 'preview', 'run', 'stderr');
    err.write(Buffer.from('first\n')); err.end(); const first = readLogs(root, 'preview');
    out.write(Buffer.from('x'.repeat(8190) + 'canary-')); out.write(Buffer.from('secret\nmulti\n')); out.write(Buffer.from('line\n')); out.end();
    const next = readLogs(root, 'preview', first.cursor);
    assert.ok(next.entries.length); assert.ok(next.entries.every(entry => entry.stream === 'stdout'));
    assert.ok(!JSON.stringify(next).includes('canary-secret')); assert.ok(!JSON.stringify(next).includes('multi')); assert.ok(next.entries.some(entry => entry.text.includes('[redacted]')));
    assert.equal(readLogs(root, 'preview', next.cursor).entries.length, 0);
  } finally { Date.now = originalNow; }
});
test('concurrent system installs serialize on one installer mutex', async t => {
  const { store } = await fixture(t, { domain: 'system' });
  const seed = id => store.put({ id, kind: 'service', revision: 1, enabled: true, stoppedBoot: 'fixture',
    config: { name: id, enabled: true, shutdownMs: 100, endpoints: [] }, artifact: { path: '/fixture/old', version: '1.0.0' } });
  seed('openssh'); seed('tailscale');
  let active = 0, maxActive = 0, installs = 0;
  const selection = id => ({ manager: 'mise', version: '2.0.0', digest: 'digest-' + id, payloads: [] });
  const controller = createController({ store, boot: 'fixture',
    supervisor: { stop: async () => {}, start: async () => {}, observe: async () => ({ up: false }) },
    artifacts: { selection, install: async id => {
      installs++; active++; maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 30));
      active--;
      return { ...selection(id), path: '/fixture/mise-' + id, components: [], recordPath: '/fixture/' + id, complete: true };
    } },
    system: { configureSystem: async () => ({}), paths: {} } });
  t.after(() => controller.close());
  const ops = [];
  for (const id of ['openssh', 'tailscale']) {
    const plan = await controller.plan({ action: 'update', id, expectedRevision: 1 });
    ops.push(controller.apply({ planId: plan.id, expectedRevision: 1, idempotencyKey: randomUUID(), acknowledgeAccessImpact: true }));
  }
  await controller.reconcile();
  for (let i = 0; i < 10 && store.pending().length; i++) {
    await controller.reconcile();
    while (!controller.idle()) await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(store.pending().length, 0);
  for (const op of ops) assert.equal(controller.operation(op.id).state, 'succeeded');
  assert.equal(installs, 2);
  assert.equal(maxActive, 1, 'prepare->mise->receipt never interleaves on the shared tree');
  assert.equal(store.get('openssh').stoppedBoot, 'fixture');
  assert.equal(store.get('tailscale').stoppedBoot, 'fixture');
});
test('a failed uninstall stays retryable and never exhausts', async t => {
  const { store } = await fixture(t, { domain: 'system' });
  const artifact = { path: '/fixture/installed', manager: 'mise', components: [] };
  store.put({ ...service, id: 'openssh', artifact, config: { ...service.config, shutdownMs: 100, enabled: true } });
  // Simulate a crash between the intent commit and the removal: the retry
  // must not mark the stop path exhausted.
  const controller = createController({ store, boot: 'fixture',
    supervisor: { stop: async () => { throw new Error('s6 busy'); }, observe: async () => ({ up: true }) },
    artifacts: { remove: async () => { throw new Error('unreachable'); } } });
  t.after(() => controller.close());
  const plan = await controller.plan({ action: 'uninstall', id: 'openssh', expectedRevision: 1 });
  const committed = controller.apply({ planId: plan.id, expectedRevision: 1, idempotencyKey: randomUUID(), acknowledgeAccessImpact: true });
  // Simulate a crash between the intent commit and the removal: the retry
  // must not mark the stop path exhausted.
  const saved = store.operation(committed.id), current = store.get('openssh');
  store.transaction(() => {
    store.put({ ...current, revision: current.revision + 1, enabled: false, restart: {}, config: { ...current.config, enabled: false }, lastOperationId: committed.id });
    store.saveOperation({ ...saved, activated: true });
  });
  await controller.reconcile(); while (!controller.idle()) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(controller.operation(committed.id).state, 'failed');
  assert.equal(store.get('openssh').restart?.exhausted, undefined);
  assert.equal(store.get('openssh').enabled, false);
});
test('unavailable observations back off instead of hammering the supervisor', async t => {
  const { store } = await fixture(t);
  const config = customDefinition({ name: 'Flaky', mode: 'executable', executable: '/bin/true', cwd: '/tmp', enabled: true });
  store.put({ id: 'flaky', kind: 'service', revision: 1, enabled: true, config, receipt: {} });
  let mode = 'unavailable', starts = 0, observations = 0;
  const supervisor = {
    observe: async () => { observations++; return mode === 'unavailable' ? { up: false, unavailable: true } : { up: false }; },
    start: async () => { starts++; },
    stop: async () => {},
  };
  const controller = createController({ store, supervisor, tools: { resolve: async () => ({ receipt: {} }) } });
  t.after(() => controller.close());
  await controller.reconcile();
  assert.equal(starts, 0);
  assert.equal(store.get('flaky').restart.unavailable, 1);
  const firstBackoff = store.get('flaky').restart.nextAt;
  assert.ok(firstBackoff > Date.now());
  assert.equal(store.meta('observation:flaky').state, 'unavailable');
  await controller.reconcile(); await controller.reconcile();
  assert.equal(starts, 0, 'consecutive unavailable observations back off');
  assert.equal(observations, 1, 'backoff skips the actual supervisor query');
  assert.equal(store.get('flaky').restart.unavailable, 1, 'backoff does not escalate while waiting');
  store.put({ ...store.get('flaky'), restart: { ...store.get('flaky').restart, nextAt: 0 } });
  await controller.reconcile();
  assert.equal(store.get('flaky').restart.unavailable, 2);
  assert.ok(store.get('flaky').restart.nextAt > firstBackoff, 'backoff escalates while the scan stays silent');
  mode = 'down';
  store.put({ ...store.get('flaky'), restart: { ...store.get('flaky').restart, nextAt: 0 } });
  await controller.reconcile();
  assert.equal(store.get('flaky').restart.unavailable, 0, 'the count resets once the scan reports again');
});
test('a missing scan directory reads as down, not unavailable', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 't3-supervision-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const supervision = createSupervision({ scan: root, domain: 'user' });
  const missing = await supervision.observe('ghost');
  assert.equal(missing.up, false);
  assert.equal(missing.unavailable, undefined);
  await fs.mkdir(path.join(root, 'ghost'), { recursive: true });
  await fs.writeFile(path.join(root, 'ghost', 'run'), '#!/bin/sh\nexec true\n');
  const prepared = await supervision.observe('ghost');
  assert.equal(prepared.up, false);
  assert.equal(prepared.unavailable, true);
});

test('supervisor permission errors remain unavailable and cannot acknowledge a stop', async () => {
  for (const code of ['EACCES', 'EIO', 'ENOTDIR']) {
    const supervision = createSupervision({ scan: '/fixture', domain: 'user', run: async () => { throw new Error('s6 not available'); }, io: { access: async () => { throw Object.assign(new Error(code), { code }); } } });
    assert.equal((await supervision.observe('preview')).unavailable, true, code);
    await assert.rejects(supervision.stop('preview'), { code: 'controller-unavailable' });
  }
});

test('stopped Tailscale intent retries cleanup after a failed stop acknowledgement', async t => {
  const { store } = await fixture(t, { domain: 'system' });
  store.put({ id: 'tailscale', kind: 'service', revision: 1, enabled: false, config: { enabled: false, shutdownMs: 100, endpoints: [] }, restart: { stopPending: true } });
  let cleanups = 0, fail = true;
  const controller = createController({ store, supervisor: { observe: async () => ({ up: false }), stop: async () => {} }, networking: {
    orphaned: async () => {}, stopped: async () => { cleanups++; if (fail) throw new Error('cleanup busy'); },
    observe: async () => ({ mode: 'kernel', state: 'inactive' }),
  } });
  t.after(() => controller.close());
  await controller.reconcile(); assert.equal(cleanups, 1); assert.equal(store.get('tailscale').restart.stopPending, true);
  await controller.reconcile(); assert.equal(cleanups, 1, 'cleanup attempts back off');
  fail = false; store.put({ ...store.get('tailscale'), restart: { ...store.get('tailscale').restart, nextAt: 0 } });
  await controller.reconcile(); assert.equal(cleanups, 2); assert.deepEqual(store.get('tailscale').restart, {});
});
