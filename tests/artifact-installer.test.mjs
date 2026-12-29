import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discover } from '../docker/setup/files/artifact-installer.mjs';
import { createCommandRunner } from '../docker/setup/files/io.mjs';

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-installer-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const root = path.join(home, '.local/share/t3-harness/launchers/opencode/.rustup');
  const downloads = path.join(root, 'downloads'), tmp = path.join(root, 'tmp');
  const folder = path.join(tmp, 'n79hf3018l_ikx2v_dir');
  const name = 'rust-docs-1.100.0-x86_64-unknown-linux-gnu';
  const source = path.join(home, name), page = 'rust-docs/share/doc/rust/html/index.html';
  await fs.mkdir(downloads, { recursive: true });
  await fs.mkdir(path.dirname(path.join(source, page)), { recursive: true });
  await fs.writeFile(path.join(source, page), 'Rust');
  await fs.writeFile(path.join(source, 'install.sh'), '#!/bin/bash');
  await fs.writeFile(path.join(source, 'git-commit-hash'), 'a'.repeat(40));
  await fs.cp(source, folder, { recursive: true });
  await fs.cp(source, path.join(root, 'toolchains', name), { recursive: true });
  await createCommandRunner()('tar', ['-cJf', 'archive', name], { cwd: home });
  const bytes = await fs.readFile(path.join(home, 'archive'));
  const archive = path.join(downloads, createHash('sha256').update(bytes).digest('hex'));
  await fs.writeFile(archive, bytes);
  return { home, root, downloads, tmp, folder, archive, page: path.join(folder, page) };
}

test('only the launcher downloads and matching interrupted extraction are offered, without changes', async t => {
  const { home, downloads, folder, tmp, archive } = await fixture(t);
  await fs.copyFile(archive, path.join(downloads, 'b'.repeat(64) + '.partial'));
  await fs.writeFile(path.join(tmp, 'notes'), 'keep');
  await fs.cp(folder, path.join(tmp, 'other'), { recursive: true });
  const { items, partial } = await discover({ home });
  assert.equal(partial, false);
  assert.deepEqual(items.map(item => item.path).sort(), [downloads, folder]);
  assert.ok(items.every(item => item.kind === 'installer' && !item.remove));
  assert.equal(await fs.readFile(path.join(tmp, 'notes'), 'utf8'), 'keep');
  assert.ok((await fs.stat(archive)).size > 0);
});

test('unrecognized downloads, incorrect checksums and unrelated temporary contents stay protected', async t => {
  const { home, folder, downloads, archive, page } = await fixture(t);
  const unknown = path.join(downloads, 'notes');
  await fs.writeFile(unknown, 'keep');
  await fs.writeFile(path.join(folder, 'notes'), 'keep');
  assert.deepEqual((await discover({ home })).items, []);
  await fs.unlink(path.join(folder, 'notes'));
  await fs.appendFile(page, 'changed');
  assert.deepEqual((await discover({ home })).items, []);
  await fs.unlink(unknown);
  await fs.writeFile(page, 'Rust');
  await fs.rename(archive, path.join(downloads, 'c'.repeat(64)));
  assert.deepEqual((await discover({ home })).items, []);
});

test('rejects linked archives, nested links and redirected launcher paths', async t => {
  const { home, root, archive, page } = await fixture(t);
  await fs.unlink(page);
  await fs.symlink(archive, page);
  assert.equal((await discover({ home })).items.length, 1);
  await fs.link(archive, path.join(home, 'duplicate'));
  assert.deepEqual((await discover({ home })).items, []);
  await fs.unlink(path.join(home, 'duplicate'));
  await fs.rename(root, root + '-elsewhere');
  await fs.symlink(root + '-elsewhere', root);
  assert.deepEqual((await discover({ home })).items, []);
});

test('rechecks fresh process activity across the entire rustup home', async t => {
  const { home, root } = await fixture(t);
  const { items } = await discover({ home });
  assert.equal(items.length, 2);
  for (const { check } of items) {
    assert.equal(await check({ complete: true, processes: [] }), null);
    assert.ok(await check({ complete: false, processes: [] }));
    for (const proc of [{ args: ['rustup', 'update'] }, { executable: '/tmp/rustup-init' },
      { args: ['mise', 'install', 'rust'] }, { openFiles: [path.join(root, 'toolchains', 'lock')] }]) {
      assert.ok(await check({ complete: true, processes: [proc] }));
    }
  }
});
