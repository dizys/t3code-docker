import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discover } from '../docker/setup/files/artifact-browser.mjs';

const idle = { complete: true, processes: [] };
async function fixture(t) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-browser-'));
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  const root = path.join(stateDir, 'userdata/server-browser');
  const profile = path.join(root, 'profiles/default');
  const cache = path.join(profile, 'Default/Cache');
  await fs.mkdir(cache, { recursive: true });
  const scan = (processes = async () => idle) => discover({ stateDir, processes });
  return { stateDir, root, profile, cache, scan };
}

test('only offers the two exact cache paths in each server browser profile', async t => {
  const { root, profile, cache, scan } = await fixture(t);
  const code = path.join(profile, 'Default/Code Cache');
  const other = path.join(root, 'profiles/second/Default/Cache');
  for (const dir of [code, other, path.join(profile, 'Default/GPUCache'), path.join(profile, 'Profile 1/Cache'),
    path.join(root, 'Default/Cache'), path.join(cache, 'Cache_Data')]) await fs.mkdir(dir, { recursive: true });
  let calls = 0;
  const { items, partial } = await scan(async options => {
    assert.equal(options.includeOpenFiles, true);
    calls++;
    return idle;
  });
  assert.equal(calls, 1);
  assert.equal(partial, false);
  assert.deepEqual(items.map(item => item.path).sort(), [cache, code, other].sort());
  for (const item of items) {
    assert.equal(item.kind, 'browser');
    assert.equal(item.remove, undefined);
    assert.equal(item.reason, undefined);
    assert.equal(await item.check(idle), null);
  }
  assert.deepEqual(await fs.readdir(cache), ['Cache_Data']);
});

test('blocks activity and uncertain snapshots at discovery and on a fresh check', async t => {
  const { profile, scan } = await fixture(t);
  const { items: [item] } = await scan();
  for (const process of [
    { args: ['chromium-browser'] }, { executable: '/opt/chrome', args: ['worker'] },
    { args: ['wrapper', '--user-data-dir=' + profile] }, { args: ['wrapper', '--user-data-dir', profile] },
    { args: ['tool'], cwd: profile }, { args: ['tool'], openFiles: [path.join(profile, 'Default/file')] },
    { args: [] },
  ]) {
    const snapshot = { complete: true, processes: [process] };
    assert.ok(await item.check(snapshot));
    assert.ok((await scan(async () => snapshot)).items[0].reason);
  }
  assert.ok(await item.check({ ...idle, complete: false }));
  assert.ok(await item.check(null));
  assert.ok((await scan(async () => { throw new Error(); })).items[0].reason);
  assert.equal(await item.check({ complete: true, processes: [{ args: ['node'], cwd: profile + '-other' }] }), null);
});

test('recognizes dangling singleton locks and launchers created after discovery', async t => {
  const { root, profile, scan } = await fixture(t);
  const { items: [item] } = await scan();
  await fs.mkdir(path.join(root, 'launchers'));
  assert.equal(await item.check(idle), null);
  for (const lock of [path.join(profile, 'SingletonLock'), path.join(profile, 'SingletonSocket'),
    path.join(root, 'launchers/uuid'), path.join(root, 'launch.lock')]) {
    await fs.symlink('missing', lock);
    assert.ok(await item.check(idle));
    assert.ok((await scan()).items[0].reason);
    await fs.unlink(lock);
  }
});

test('rejects linked cache directories and ancestors, including replacements', async t => {
  const { stateDir, profile, cache, scan } = await fixture(t);
  const { items: [item] } = await scan();
  for (const file of [cache, path.dirname(cache), profile, path.dirname(profile), path.join(stateDir, 'userdata')]) {
    const moved = file + '-moved';
    await fs.rename(file, moved);
    await fs.symlink(moved, file);
    assert.ok(await item.check(idle));
    const result = await scan();
    assert.equal(result.partial, true);
    assert.ok(!result.items.some(candidate => candidate.path === cache));
    await fs.unlink(file);
    await fs.rename(moved, file);
  }
});

test('missing browser data is empty and a linked launcher directory fails closed', async t => {
  const { root, scan } = await fixture(t);
  await fs.symlink('missing', path.join(root, 'launchers'));
  const { items: [item] } = await scan();
  assert.ok(item.reason);
  assert.ok(await item.check(idle));
  await fs.rename(root, root + '-offline');
  assert.deepEqual(await scan(), { items: [], partial: false });
  assert.ok(await item.check(idle));
});
