import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { treeRevision } from '../docker/setup/files/entries.mjs';

const scratch = async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tree-revision-')));
  // Node's own recursive delete can't reach paths this long.
  t.after(() => execFileSync('rm', ['-rf', root]));
  return root;
};

test('a tree too deep to delete by path is refused in review, before anything is removed', async t => {
  const root = await scratch(t), top = path.join(root, 'deep');
  // Each level is made through its parent's handle, since the full path is too long to use.
  let handle = await fs.open(root);
  const down = async name => {
    const next = `/proc/self/fd/${handle.fd}/${name}`;
    await fs.mkdir(next);
    const opened = await fs.open(next);
    await handle.close();
    handle = opened;
  };
  t.after(() => handle.close());
  await down('deep');
  for (let level = 0; level < 15; level++) await down('d'.repeat(250));
  assert.equal((await treeRevision(top)).entries, 16, 'A deep tree that still fits is reviewed');
  for (let level = 0; level < 2; level++) await down('d'.repeat(250));
  await fs.writeFile(`/proc/self/fd/${handle.fd}/leaf`, 'x');
  await assert.rejects(treeRevision(top), { code: 'too-large' });
});

test('a folder moved or replaced during a review is noticed, and no handle is left open', async t => {
  const root = await scratch(t), top = path.join(root, 'top'), inner = path.join(top, 'inner');
  const open = async () => (await fs.readdir('/proc/self/fd')).length;
  for (const replace of [false, true]) {
    await fs.mkdir(inner, { recursive: true });
    await fs.writeFile(path.join(inner, 'file'), 'x');
    const before = await open();
    let moved = false;
    await assert.rejects(treeRevision(top, { onEntry: async ({ relative }) => {
      if (moved || relative !== '/inner/file') return;
      moved = true;
      await fs.rename(inner, path.join(top, 'moved'));
      if (replace) await fs.mkdir(inner);
    } }), { code: 'changed' });
    assert.equal(await open(), before);
    await fs.rm(top, { recursive: true });
  }
});
