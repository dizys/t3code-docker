import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discover } from '../docker/setup/files/artifact-rust.mjs';

const host = (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-unknown-linux-gnu';
const name = version => version + '-' + host;
const quiet = { complete: true, processes: [] };

async function write(file, text, mode = 0o600) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, { mode });
}

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'rust-review-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const workspace = path.join(home, 'workspace'), worktrees = path.join(home, '.t3/worktrees');
  await fs.mkdir(workspace);
  const options = { home, workspace, worktrees, processes: async () => quiet };
  const settings = path.join(home, '.rustup/settings.toml');
  const tools = path.join(home, '.rustup/toolchains');
  const directory = version => path.join(tools, name(version));
  const hash = version => path.join(home, '.rustup/update-hashes', name(version));
  const log = path.join(home, 'log');
  await write(path.join(home, '.cargo/bin/rustup'), `#!/bin/sh
set -eu
printf '%s\\n' "$@" > "$HOME/log"
mv "$RUSTUP_HOME/toolchains/$3" "$HOME/removed"
`, 0o700);
  await write(settings, `version = "12"
default_toolchain = "${name('1.81.0')}"
[overrides]
"/project" = "1.82.0"
`);
  const managedVersions = ['1.80.0', '1.81.0', '1.82.0', '1.83.0', '1.84.0'];
  const rust = { version: '1.84.0', previousVersion: '1.83.0', managedVersions };
  await write(path.join(home, '.local/state/mise/harness-state.json'), JSON.stringify({ schema: 1, toolchains: { rust } }));
  for (const version of [...managedVersions, 'stable', '1.79.0']) {
    const file = directory(version);
    await write(path.join(file, 'bin/rustc'), 'compiler', 0o700);
    await write(path.join(file, 'lib/rustlib/multirust-config.toml'),
      `config_version = "1"\n[[components]]\npkg = "rustc"\ntarget = "${host}"\n`);
    await write(path.join(file, 'lib/rustlib/multirust-channel-manifest.toml'),
      `manifest-version = "2"\ndate = "2025-01-01"\n\n[pkg.rust]\nversion = "${version} (test)"\n`);
    await write(hash(version), '1234567890abcdef1234');
  }
  const scan = () => discover(options);
  const eligible = async () => (await scan()).items.filter(item => !item.reason);
  return { options, directory, hash, settings, log, scan, eligible, file: directory('1.80.0') };
}

test('only older managed numeric releases can reach rustup uninstall', async t => {
  const f = await fixture(t);
  const { items, partial } = await f.scan();
  assert.equal(partial, false);
  assert.equal(items.length, 5);
  assert.deepEqual(items.filter(item => !item.reason).map(item => item.path), [f.file]);
  await assert.rejects(items.find(item => item.reason).remove());
  await assert.rejects(fs.stat(f.log), { code: 'ENOENT' });
  await items.find(item => !item.reason).remove();
  assert.equal(await fs.readFile(f.log, 'utf8'), 'toolchain\nuninstall\n' + name('1.80.0') + '\n');
  await fs.stat(f.directory('stable'));
  await fs.stat(f.directory('1.79.0'));
});

test('rechecks nested project and worktree pins, overrides and update hashes', async t => {
  const f = await fixture(t);
  const [item] = await f.eligible();
  for (const [root, pin, content] of [
    [f.options.workspace, 'rust-toolchain', '1.80.0\n'],
    [f.options.worktrees, 'rust-toolchain.toml', '[toolchain]\nchannel = "1.80"'],
    [f.options.workspace, 'mise.toml', '[tools]\nrust = {version="1.80.0"}'],
    [f.options.worktrees, '.tool-versions', 'rust 1.80.0'],
  ]) {
    const file = path.join(root, 'project/branch/nested', pin);
    await write(file, content);
    await assert.rejects(item.remove());
    await fs.unlink(file);
  }
  await write(f.hash('1.80.0'), 'a'.repeat(20));
  await assert.rejects(item.remove());
  const [fresh] = await f.eligible();
  await fs.appendFile(f.settings, '"/new" = "1.80.0"\n');
  await assert.rejects(fresh.remove());
  await assert.rejects(fs.stat(f.log), { code: 'ENOENT' });
});

test('incomplete snapshots and Rust tools veto cleanup even after discovery', async t => {
  const f = await fixture(t);
  const [item] = await f.eligible();
  assert.equal(await item.check(quiet), null);
  assert.ok(await item.check({ complete: false }));
  for (const bin of ['cargo', 'rustup', 'rustc', 'rust-analyzer', 'cargo-clippy']) {
    assert.ok(await item.check({ complete: true, processes: [{ executable: '/bin/' + bin }] }));
  }
  f.options.processes = async () => ({ complete: true, processes: [{ args: ['cargo', 'test'] }] });
  await assert.rejects(item.remove());
  await assert.rejects(fs.stat(f.log), { code: 'ENOENT' });
});

test('invalid pins, shared tools, missing metadata and linked directories fail closed', async t => {
  const f = await fixture(t);
  const pin = path.join(f.options.workspace, 'rust-toolchain.toml');
  await write(pin, '[toolchain');
  assert.deepEqual(await f.scan(), { items: [], partial: true });
  await write(pin, 'x'.repeat(65537));
  assert.deepEqual(await f.scan(), { items: [], partial: true });
  await fs.unlink(pin);
  const alias = path.join(path.dirname(f.file), 'linked');
  await fs.symlink(f.file, alias);
  assert.deepEqual(await f.eligible(), []);
  await fs.unlink(alias);
  await fs.link(path.join(f.file, 'bin/rustc'), alias);
  assert.deepEqual(await f.eligible(), []);
  await fs.unlink(alias);
  await fs.unlink(f.hash('1.80.0'));
  assert.deepEqual(await f.eligible(), []);
  await fs.rename(f.file, alias);
  await fs.symlink(alias, f.file);
  assert.deepEqual(await f.eligible(), []);
});
