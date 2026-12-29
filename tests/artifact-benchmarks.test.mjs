import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createBenchmarkScratch, discover } from '../docker/setup/files/artifact-benchmarks.mjs';

const marker = directory => path.join(directory, '.t3-disposable-benchmark');

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 't3-test-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  return tmp;
}

test('CLI creates isolated scratch and discovery leaves all databases intact', async t => {
  const tmp = await fixture(t);
  const script = fileURLToPath(new URL('../docker/setup/files/artifact-benchmarks.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script, 'create'], {
    env: { ...process.env, TMPDIR: tmp },
  });
  const scratch = stdout.trim();
  assert.equal(path.dirname(scratch), tmp);
  const unmarked = await fs.mkdtemp(path.join(tmp, 't3-benchmark-'));
  const nested = await createBenchmarkScratch(unmarked);
  const databases = [tmp, scratch, unmarked, nested].map(root => path.join(root, 'notes20000.db'));
  for (const file of databases) await fs.writeFile(file, 'fixture');
  const result = await discover({ tmp });
  assert.equal(result.partial, false);
  assert.deepEqual(result.items.map(({ path, kind }) => ({ path, kind })), [{ path: scratch, kind: 'benchmarks' }]);
  assert.ok(result.items[0].revision);
  assert.deepEqual(await discover({ tmp }), result);
  for (const file of databases) assert.equal(await fs.readFile(file, 'utf8'), 'fixture');
  const replacement = path.join(scratch, 'replacement');
  await fs.copyFile(marker(scratch), replacement);
  await fs.rename(replacement, marker(scratch));
  const refreshed = await discover({ tmp });
  assert.notEqual(refreshed.items[0].revision, result.items[0].revision);
  await fs.unlink(marker(scratch));
  assert.deepEqual(await discover({ tmp }), { items: [], partial: false });
});

test('copied, linked, malformed and oversized markers do not authorize cleanup', async t => {
  const tmp = await fixture(t);
  const original = await createBenchmarkScratch(tmp);
  const copy = await createBenchmarkScratch(tmp);
  await fs.copyFile(marker(original), marker(copy));
  const linked = await createBenchmarkScratch(tmp);
  await fs.rename(marker(linked), path.join(tmp, 'elsewhere'));
  await fs.symlink(path.join(tmp, 'elsewhere'), marker(linked));
  await fs.link(marker(original), path.join(tmp, 'hardlink'));
  const malformed = await createBenchmarkScratch(tmp);
  const bytes = await fs.readFile(marker(malformed));
  bytes[0] ^= 1;
  await fs.writeFile(marker(malformed), bytes);
  const oversized = await createBenchmarkScratch(tmp);
  await fs.truncate(marker(oversized), 1_000_000);
  assert.deepEqual(await discover({ tmp }), { items: [], partial: false });
});

test('skips symlinks, shared directories, Git repositories and protected roots', async t => {
  const tmp = await fixture(t);
  const workspace = await createBenchmarkScratch(tmp);
  const worktrees = path.join(await createBenchmarkScratch(tmp), 'trees');
  await fs.mkdir(worktrees);
  await fs.symlink(workspace, path.join(tmp, 't3-benchmark-AbCd12'));
  await fs.chmod(await createBenchmarkScratch(tmp), 0o755);
  await fs.writeFile(path.join(await createBenchmarkScratch(tmp), '.git'), 'gitdir: elsewhere');
  assert.deepEqual(await discover({ tmp, workspace, worktrees }), { items: [], partial: false });
  const alias = path.join(tmp, 'alias');
  await fs.symlink(tmp, alias);
  assert.deepEqual(await discover({ tmp: alias }), { items: [], partial: true });
  await assert.rejects(createBenchmarkScratch(alias));
  assert.deepEqual(await discover({ tmp: '/' }), { items: [], partial: true });
});

test('reports partial discovery when the candidate probe budget is exhausted', async t => {
  const tmp = await fixture(t);
  for (let i = 0; i < 257; i++) await fs.mkdtemp(path.join(tmp, 't3-benchmark-'));
  assert.deepEqual(await discover({ tmp }), { items: [], partial: true });
});
