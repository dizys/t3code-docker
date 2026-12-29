import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPolicyFixture, discover } from '../docker/setup/files/artifact-fixtures.mjs';

async function temporary(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fixture-discovery-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  return tmp;
}

async function write(root, name, content = '') {
  const file = path.join(root, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

test('discovers only the original marked home and leaves it intact', async t => {
  const tmp = await temporary(t), home = await createPolicyFixture(tmp);
  await write(home, '.claude/skills/review/SKILL.md', 'Fixture.');
  await fs.cp(home, path.join(tmp, 't3-skill-policies-copy00'), { recursive: true });
  await fs.symlink(home, path.join(tmp, 't3-skill-policies-link00'));
  const result = await discover({ tmp });
  assert.equal(result.partial, false);
  assert.deepEqual(result.items.map(row => [row.kind, row.path]), [['fixtures', home]]);
  assert.equal(await fs.readFile(path.join(home, '.claude/skills/review/SKILL.md'), 'utf8'), 'Fixture.');
  for (const roots of [{ workspace: tmp }, { worktrees: path.join(home, 'trees') }]) {
    assert.deepEqual((await discover({ tmp, ...roots })).items, []);
  }
  await write(home, '.claude/skills/review/notes.txt');
  assert.deepEqual((await discover({ tmp })).items, []);
});

test('rejects unsafe paths, links and unrelated fixture lookalikes', async t => {
  const tmp = await temporary(t);
  const first = await createPolicyFixture(tmp), second = await createPolicyFixture(tmp);
  await write(tmp, 'outside');
  await fs.symlink('../outside', path.join(first, 'request.json'));
  await fs.link(path.join(tmp, 'outside'), path.join(second, 'request.json'));
  await write(tmp, 't3-skill-policies-a12345/.rustup/toolchains/1.90.0-x86_64-unknown-linux-gnu/bin/rustc');
  await fs.symlink(tmp, path.join(tmp, 'alias'));
  for (const root of [tmp, path.join(tmp, 'alias'), '/', '.']) {
    assert.deepEqual((await discover({ tmp: root })).items, []);
  }
});

test('legacy installers require an exact file inventory and reject opaque directories', async t => {
  const tmp = await temporary(t), home = await fs.mkdtemp(path.join(tmp, 't3-skill-policies-'));
  const target = 'aarch64-unknown-linux-gnu', version = '1.92.0-' + target;
  const toolchain = path.join(home, '.rustup/toolchains', version), lib = path.join(toolchain, 'lib/rustlib');
  await write(home, '.rustup/update-hashes/' + version, 'a'.repeat(20));
  await write(lib, 'rust-installer-version', '3');
  await write(lib, 'multirust-config.toml', 'config_version = "1"');
  await write(lib, 'multirust-channel-manifest.toml', 'manifest-version = "2"');
  await write(lib, 'components', 'rustc-' + target + '\ncargo-' + target + '\n');
  for (const name of ['rustc', 'cargo']) {
    await write(lib, 'manifest-' + name + '-' + target, 'file:bin/' + name + '\n');
    await write(toolchain, 'bin/' + name);
  }
  assert.deepEqual((await discover({ tmp })).items.map(row => row.path), [home]);
  await write(toolchain, 'bin/notes');
  assert.deepEqual((await discover({ tmp })).items, []);
  await fs.unlink(path.join(toolchain, 'bin/notes'));
  await fs.appendFile(path.join(lib, 'manifest-rustc-' + target), 'dir:share/doc/rust/html\n');
  assert.deepEqual((await discover({ tmp })).items, []);
  await write(toolchain, 'share/doc/rust/html/notes.html');
  assert.deepEqual(await discover({ tmp }), { items: [], partial: false });
});

test('reports incomplete discovery at the candidate cap', async t => {
  const tmp = await temporary(t);
  for (let i = 0; i < 65; i++) await createPolicyFixture(tmp);
  const result = await discover({ tmp });
  assert.equal(result.partial, true);
  assert.equal(result.items.length, 64);
});
