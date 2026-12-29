import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discover } from '../docker/setup/files/artifact-builds.mjs';
import { createCommandRunner } from '../docker/setup/files/io.mjs';

const signature = 'Signature: 8a477f597d28d172789f06886806bc55\n';
const tag = signature + '# This file is a cache directory tag created by cargo.\n' +
  '# For information about cache directory tags see https://bford.info/cachedir/\n';

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-builds-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const tmp = path.join(base, 'tmp');
  await fs.mkdir(tmp);
  return tmp;
}

async function build(project, contents = tag) {
  const target = path.join(project, 'target');
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(project, 'Cargo.toml'), '[workspace]\n');
  await fs.writeFile(path.join(target, 'CACHEDIR.TAG'), contents);
  return target;
}

test('only reports target through depth three and leaves the tree intact', async t => {
  const tmp = await fixture(t);
  const targets = [];
  for (const name of ['', 'one', 'one/two']) targets.push(await build(path.join(tmp, name)));
  await build(path.join(tmp, 'one/two/three'));
  await build(path.join(tmp, 'other/.git'));
  await build(path.join(tmp, 'target/nested'));
  const source = path.join(tmp, 'one', 'main.rs');
  await fs.writeFile(source, 'fn main() {}');
  assert.deepEqual(await discover({ tmp }), { items: targets.map(path => ({ path, kind: 'builds' })), partial: false });
  assert.equal(await fs.readFile(source, 'utf8'), 'fn main() {}');
  for (const target of targets) assert.equal(await fs.readFile(path.join(target, 'CACHEDIR.TAG'), 'utf8'), tag);
});

test('requires both Cargo markers and skips repositories and projects inside target', async t => {
  const tmp = await fixture(t);
  await build(path.join(tmp, 'generic'), signature);
  await build(path.join(tmp, 'fake'), tag.slice(signature.length));
  await build(path.join(tmp, 'missing'));
  await fs.unlink(path.join(tmp, 'missing/Cargo.toml'));
  await fs.mkdir(path.join(await build(path.join(tmp, 'repo')), '.git'));
  await fs.writeFile(path.join(await build(path.join(tmp, 'source')), 'Cargo.toml'), '');
  assert.deepEqual(await discover({ tmp }), { items: [], partial: false });
});

test('source whose removal from Git is only staged keeps its folder', async t => {
  const tmp = await fixture(t), project = path.join(tmp, 'project'), target = await build(project);
  const run = createCommandRunner({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
  const git = (...args) => run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { cwd: project });
  await git('init');
  await fs.writeFile(path.join(project, '.gitignore'), 'target/\n');
  await fs.writeFile(path.join(target, 'source.rs'), 'source');
  await git('add', '-f', '.');
  await git('commit', '-m', 'source in target');
  await git('rm', '--cached', '-r', 'target');
  assert.deepEqual(await discover({ tmp }), { items: [], partial: false });
  await git('commit', '-m', 'stop tracking target');
  assert.deepEqual((await discover({ tmp })).items.map(row => row.path), [target]);
});

test('does not follow links at the root, projects, target or either marker', async t => {
  const tmp = await fixture(t), outside = path.join(tmp, '../outside');
  await build(outside);
  await fs.symlink(outside, path.join(tmp, 'linked'));
  for (const name of ['target', 'Cargo.toml', 'target/CACHEDIR.TAG']) {
    const project = path.join(tmp, 'link-' + path.basename(name));
    await build(project);
    await fs.rm(path.join(project, name), { recursive: true });
    await fs.symlink(path.join(outside, name), path.join(project, name));
  }
  assert.deepEqual(await discover({ tmp }), { items: [], partial: false });
  assert.deepEqual((await discover({ tmp: path.join(tmp, 'linked') })).items, []);
});

test('nested crates require an ignored target with no tracked descendants', async t => {
  const tmp = await fixture(t), repo = path.join(tmp, 'repo');
  const target = await build(path.join(repo, 'crate'));
  const git = createCommandRunner();
  await git('git', ['init', '-q', repo]);
  await fs.writeFile(path.join(repo, '.gitignore'), '!crate/target/\n');
  assert.deepEqual((await discover({ tmp })).items, []);
  await fs.writeFile(path.join(repo, '.gitignore'), 'target/\n');
  assert.deepEqual((await discover({ tmp })).items, [{ path: target, kind: 'builds' }]);
  await fs.mkdir(path.join(target, 'src'));
  await fs.writeFile(path.join(target, 'src/lib.rs'), '');
  await git('git', ['-C', repo, 'add', '-f', 'crate/target/src/lib.rs']);
  assert.deepEqual((await discover({ tmp })).items, []);
});

test('unavailable Git checks fail closed and signal partial discovery', async t => {
  const tmp = await fixture(t);
  await build(tmp);
  await fs.writeFile(path.join(tmp, '.git'), 'broken');
  assert.deepEqual(await discover({ tmp }), { items: [], partial: true });
});

test('the candidate limit reports a partial inventory', async t => {
  const tmp = await fixture(t);
  for (let i = 0; i < 129; i++) await build(path.join(tmp, String(i)));
  const result = await discover({ tmp });
  assert.equal(result.partial, true);
  assert.equal(result.items.length, 128);
});

test('workspace and worktree roots cannot overlap a candidate', async t => {
  const tmp = await fixture(t);
  const workspace = path.join(tmp, 'workspace');
  await build(workspace);
  const target = await build(path.join(tmp, 'project'));
  const worktrees = [path.join(target, 'checkout')];
  await fs.mkdir(worktrees[0]);
  assert.deepEqual(await discover({ tmp, workspace, worktrees }), { items: [], partial: false });
});
