import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createArtifactAuto } from '../docker/setup/files/artifact-auto.mjs';

const at = 1800000000000;
const item = (kind, id = kind) => ({ kind, id, reason:null, wholeWorktree:false });
const plan = { ok:true, partial:false, token:'review', items:[item('builds')] };

async function fixture(t) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-auto-'));
  t.after(() => fs.rm(stateDir, { recursive:true, force:true }));
  const calls = [], events = [];
  const service = {
    preview:async () => plan,
    clean:async ({ids}) => ({ ok:true, count:ids.length, removedBytes:512 }),
    run(action, input) {
      calls.push([action, input]);
      return this[action](input);
    },
  };
  const restart = () => createArtifactAuto({ stateDir, service, now:() => at,
    recordEvent:(...args) => events.push(args) });
  const auto = restart();
  const save = async days => auto.save({ days, revision:(await auto.status()).revision });
  return { auto, save, restart, calls, events, service, file:path.join(stateDir, 'setup/artifact-auto.json') };
}

test('defaults off, persists opt-ins and rejects stale or concurrent replacements', async t => {
  const { auto, calls, restart } = await fixture(t);
  const { revision } = await auto.status();
  assert.deepEqual(await auto.status(), { ok:true, days:{}, revision, last:null });
  await auto.tick();
  const days = { builds:1, worktrees:3650, fixtures:14, benchmarks:7 };
  const [saved, concurrent] = await Promise.all([auto.save({ days, revision }), auto.save({ days:{}, revision })]);
  assert.equal(concurrent.code, 'busy');
  assert.equal(saved.ok, true);
  assert.notEqual(saved.revision, revision);
  assert.deepEqual(await restart().status(), saved);
  assert.equal((await auto.save({ days:{}, revision })).code, 'stale-policy');
  assert.equal((await auto.save({ days:{}, revision:saved.revision })).ok, true);
  await restart().tick();
  assert.deepEqual(calls, []);
});

test('rejects unsupported categories, coercions and out-of-range ages without changing settings', async t => {
  const { auto, save } = await fixture(t);
  const before = await auto.status();
  for (const days of [null, [], 'builds', { browser:1 }, { rust:2 }, { installer:3 }, { constructor:4 },
    { builds:7, unknown:1 }, ...[0, -1, 1.5, 3651, true, '7', NaN].map(builds => ({ builds }))])
    assert.equal((await save(days)).code, 'invalid-options');
  assert.equal((await auto.save({ days:{ builds:1 } })).ok, false);
  assert.deepEqual(await auto.status(), before);
});

test('passes per-kind ages and selects only eligible IDs and clean merged whole worktrees', async t => {
  const { auto, save, service, calls, restart, events } = await fixture(t);
  const days = { builds:2, worktrees:10, fixtures:3 };
  const saved = await save(days);
  service.preview = async () => ({ ...plan, items:[
    item('builds'), item('fixtures'), item('benchmarks'), item('browser'),
    item('worktrees', 'dirty-output'), { ...item('worktrees', 'merged'), wholeWorktree:true },
    { ...item('worktrees', 'locked'), wholeWorktree:true, reason:'Locked' },
    { ...item('worktrees', 'has-dist'), wholeWorktree:true, manualOnly:true },
    { ...item('builds', 'recent'), reason:'Too recent' },
  ] });
  const last = { at, count:3, removedBytes:512, ok:true };
  assert.deepEqual(await auto.tick(), last);
  assert.deepEqual(calls, [['preview', { days }], ['clean', { token:plan.token, ids:['builds','fixtures','merged'] }]]);
  assert.deepEqual(await restart().status(), { ...saved, last });
  assert.equal(events.at(-1)[0], 'files.artifact-auto');
});

test('skips overlapping ticks and honors a disable during preview', async t => {
  const { auto, save, service, calls } = await fixture(t);
  await save({ builds:7 });
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  service.preview = () => { started.resolve(); return finish.promise; };
  const running = auto.tick();
  await started.promise;
  assert.equal((await auto.tick()).code, 'busy');
  assert.equal((await save({})).ok, true);
  finish.resolve(plan);
  await running;
  await auto.tick();
  assert.deepEqual(calls.map(([action]) => action), ['preview']);
  assert.deepEqual((await auto.status()).days, {});
});

test('fails closed on unreadable or invalid persisted policy and rechecks ages even with unchanged revision', async t => {
  const { auto, save, file, calls, service } = await fixture(t);
  const { revision } = await save({ builds:1 });
  service.preview = async () => {
    await fs.writeFile(file, JSON.stringify({ days:{ builds:3650 }, revision }));
    return plan;
  };
  assert.equal((await auto.tick()).ok, false);
  for (const text of ['{', JSON.stringify({ days:{ builds:0 }, revision }), JSON.stringify({ days:{ browser:1 }, revision })]) {
    await fs.writeFile(file, text);
    assert.equal((await auto.tick()).ok, false);
  }
  assert.equal(calls.length, 1);
});

test('incomplete and failed previews never clean, empty reviews succeed and partial removals are retained', async t => {
  const { auto, save, service, calls, restart } = await fixture(t);
  await save({ builds:7 });
  for (const result of [{ ok:false }, { ...plan, partial:true }, { ...plan, token:'' }]) {
    service.preview = async () => result;
    assert.equal((await auto.tick()).ok, false);
  }
  service.preview = async () => { throw new Error('scan failed'); };
  assert.equal((await auto.tick()).ok, false);
  service.preview = async () => ({ ...plan, items:[] });
  assert.deepEqual(await auto.tick(), { at, count:0, removedBytes:0, ok:true });
  assert.ok(calls.every(([action]) => action === 'preview'));
  service.preview = async () => ({ ...plan, items:[item('builds'), item('builds','second')] });
  service.clean = async () => ({ ok:false, count:1, removedBytes:1024 });
  await auto.tick();
  assert.deepEqual((await restart().status()).last, { at, count:1, removedBytes:1024, ok:false });
});

test('a save cannot acknowledge a disable while deletion is underway', async t => {
  const { auto, save, service } = await fixture(t);
  await save({ builds:7 });
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  service.clean = () => { started.resolve(); return finish.promise; };
  const running = auto.tick();
  await started.promise;
  assert.equal((await save({})).code, 'busy');
  finish.resolve({ ok:true, count:1, removedBytes:512 });
  await running;
  assert.equal((await save({})).ok, true);
});
