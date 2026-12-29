import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discover } from '../docker/setup/files/artifact-worktrees.mjs';
import { createCommandRunner } from '../docker/setup/files/io.mjs';

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-worktrees-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const workspace = path.join(tmp, 'workspace'), worktrees = path.join(tmp, 'worktrees');
  const root = path.join(workspace, 'repo'), tree = path.join(worktrees, 'project', 'feature one');
  const run = createCommandRunner({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
  const git = async (cwd, ...args) => (await run('git', ['-c', 'user.name=Fixture', '-c',
    'user.email=fixture@example.test', ...args], { cwd })).stdout.trim();
  await fs.mkdir(root, { recursive: true });
  await git(root, 'init', '-b', 'main');
  await fs.mkdir(path.join(root, 'web'));
  await fs.writeFile(path.join(root, '.gitignore'), 'target/\nnode_modules/\ndist/\n.env\n');
  await fs.writeFile(path.join(root, 'Cargo.toml'), '[package]\n');
  await fs.writeFile(path.join(root, 'web/package.json'), '{"scripts":{"build":"vite build"}}');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'base');
  await git(root, 'worktree', 'add', '-b', 'feature', tree);
  const scan = () => discover({ tmp, workspace, worktrees });
  const output = async name => {
    const folder = path.join(tree, name);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, 'generated'), 'output');
    return folder;
  };
  return { tmp, workspace, worktrees, tree, root, scan, git, output };
}

test('registered ancestor with ignored build output is removed through Git, retaining the branch', async t => {
  const { scan, tree, root, git, output } = await fixture(t);
  await output('web/dist');
  await output('target');
  const { items, partial } = await scan();
  assert.equal(partial, false);
  assert.equal(items.length, 1);
  assert.equal(items[0].path, tree);
  assert.equal(items[0].kind, 'worktrees');
  assert.ok(items[0].revision);
  assert.equal(await git(tree, 'branch', '--show-current'), 'feature');
  await items[0].remove();
  await assert.rejects(fs.access(tree), { code: 'ENOENT' });
  assert.equal(await git(root, 'rev-parse', 'feature'), await git(root, 'rev-parse', 'main'));
  assert.ok(!(await git(root, 'worktree', 'list', '--porcelain')).includes(tree));
});

test('unmerged commits keep the worktree until a matching multi-commit squash lands', async t => {
  const { scan, tree, root, git, output } = await fixture(t);
  const target = await output('target');
  for (const file of ['a', 'b']) {
    await fs.writeFile(path.join(tree, file), file);
    await git(tree, 'add', file);
    await git(tree, 'commit', '-m', file);
  }
  const { items } = await scan();
  assert.match(items[0].reason, /merged/);
  assert.equal(items[1].path, target);
  assert.ok(items.every(row => !('remove' in row)));
  await git(root, 'merge', '--squash', 'feature');
  await git(root, 'commit', '-m', 'squash');
  await git(root, 'commit', '--allow-empty', '-m', 'later');
  assert.equal(typeof (await scan()).items[0].remove, 'function');
});

test('an oversized or unrelated history keeps its worktree without making the scan incomplete', async t => {
  const { scan, tree, root, git } = await fixture(t);
  await fs.writeFile(path.join(tree, 'a'), 'a');
  await git(tree, 'add', 'a');
  await git(tree, 'commit', '-m', 'a');
  const unrelated = path.join(path.dirname(tree), 'unrelated');
  await git(root, 'worktree', 'add', '--orphan', '-b', 'unrelated', unrelated);
  await git(unrelated, 'commit', '--allow-empty', '-m', 'separate history');
  // More than the 4 MB the Git runner captures.
  await fs.writeFile(path.join(root, 'large.txt'), 'generated line\n'.repeat(400_000));
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'large');
  const { items, partial } = await scan();
  assert.equal(partial, false);
  assert.deepEqual(items.map(row => row.path).sort(), [tree, unrelated].sort());
  assert.ok(items.every(row => /not known to be merged/.test(row.reason) && !row.remove));
});

test('ignored private data and local edits keep the tree but allow only verified outputs', async t => {
  const { scan, tree, output, git } = await fixture(t);
  await fs.writeFile(path.join(tree, '.env'), 'secret');
  const dist = await output('web/dist');
  await output('dist');
  await output('target');
  await git(tree, 'add', '-f', 'target/generated');
  await git(tree, 'commit', '-m', 'track target');
  const deps = await output('web/node_modules');
  await fs.writeFile(path.join(tree, 'local'), 'new');
  const { items } = await scan();
  assert.match(items[0].reason, /local/);
  assert.deepEqual(items.slice(1).map(row => row.path).sort(), [dist, deps]);
  assert.ok(items.every(row => !('remove' in row)));
  await fs.unlink(path.join(tree, 'local'));
  assert.match((await scan()).items[0].reason, /ignored/);
  await fs.writeFile(path.join(tree, 'web/package.json'), '{}');
  assert.ok(!(await scan()).items.some(row => row.path === dist));
});

test('files Git hides behind core.ignoreCase count as local changes', async t => {
  const { scan, tree, root, git } = await fixture(t);
  await git(root, 'config', 'core.ignoreCase', 'true');
  await fs.writeFile(path.join(tree, 'CARGO.toml'), 'draft');
  assert.match((await scan()).items[0].reason, /local changes/);
});

test('commits only this worktree can reach keep it, but amended branch commits do not', async t => {
  const { scan, tree, git } = await fixture(t);
  await git(tree, 'commit', '--allow-empty', '-m', 'first');
  await git(tree, 'commit', '--amend', '--allow-empty', '-m', 'amended');
  await git(tree, 'reset', '--hard', 'main');
  assert.equal(typeof (await scan()).items[0].remove, 'function');
  await git(tree, 'update-ref', 'refs/worktree/private', 'main');
  assert.match((await scan()).items[0].reason, /not on any branch/);
  await git(tree, 'update-ref', '-d', 'refs/worktree/private');
  await git(tree, 'switch', '--detach');
  await git(tree, 'commit', '--allow-empty', '-m', 'detached');
  await git(tree, 'switch', 'feature');
  assert.match((await scan()).items[0].reason, /not on any branch/);
  // Expiring the older entries leaves the detached commit only as a previous ID.
  const file = path.join(await git(tree, 'rev-parse', '--absolute-git-dir'), 'logs/HEAD');
  await fs.writeFile(file, (await fs.readFile(file, 'utf8')).trim().split('\n').at(-1) + '\n');
  assert.match((await scan()).items[0].reason, /not on any branch/);
  await fs.writeFile(file, 'damaged\n');
  assert.match((await scan()).items[0].reason, /not on any branch/);
});

test('removal refuses a checkout that has become manual only', async t => {
  const { scan, tree, output } = await fixture(t);
  const [row] = (await scan()).items;
  await output('web/dist');
  await assert.rejects(row.remove(), /changed/);
  await fs.access(path.join(tree, 'web/dist/generated'));
});

test('only output a build tool vouches for lets a schedule remove the checkout', async t => {
  const { scan, output } = await fixture(t);
  await output('web/node_modules');
  const target = await output('target');
  assert.equal((await scan()).items[0].manualOnly, true);
  await fs.writeFile(path.join(target, 'CACHEDIR.TAG'),
    'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n');
  assert.equal((await scan()).items[0].manualOnly, undefined);
  await output('web/dist');
  const [row] = (await scan()).items;
  assert.equal(row.manualOnly, true);
  assert.equal(typeof row.remove, 'function');
});

test('locked, detached, unregistered and external worktrees stay protected', async t => {
  const { scan, tree, root, git, tmp, worktrees, output } = await fixture(t);
  await output('target');
  await git(root, 'worktree', 'lock', tree);
  assert.match((await scan()).items[0].reason, /locked/);
  await git(root, 'worktree', 'unlock', tree);
  await git(tree, 'switch', '--detach');
  assert.match((await scan()).items[0].reason, /branch/);
  await fs.symlink(tree, path.join(path.dirname(tree), 'alias'));
  await fs.mkdir(path.join(path.dirname(tree), 'fake'));
  await fs.copyFile(path.join(tree, '.git'), path.join(path.dirname(tree), 'fake/.git'));
  const result = await discover({ worktrees, workspace: path.join(tmp, 'elsewhere') });
  assert.equal(result.items.length, 2);
  assert.ok(result.items.every(row => row.reason && !row.remove));
  assert.ok((await scan()).items.every(row => row.reason && !row.remove));
});

test('configured filters and fsmonitor are never executed', async t => {
  const { scan, tree, root, git, tmp } = await fixture(t);
  const marker = path.join(tmp, 'invoked');
  const program = path.join(tmp, 'program');
  await fs.writeFile(program, '#!/bin/sh\ntouch "' + marker + '"\ncat\n', { mode: 0o755 });
  await git(root, 'config', 'core.fsmonitor', program);
  assert.equal(typeof (await scan()).items[0].remove, 'function');
  await git(root, 'config', 'filter.bad.clean', program);
  await fs.writeFile(path.join(tree, '.gitattributes'), '* filter=bad\n');
  await fs.writeFile(path.join(tree, 'Cargo.toml'), 'changed');
  assert.match((await scan()).items[0].reason, /configuration/);
  await assert.rejects(fs.access(marker), { code: 'ENOENT' });
});

test('removal refuses ignored data appearing after inspection', async t => {
  const { scan, tree } = await fixture(t);
  const [row] = (await scan()).items;
  await fs.writeFile(path.join(tree, '.env'), 'private');
  await assert.rejects(row.remove(), /changed/);
  assert.equal(await fs.readFile(path.join(tree, '.env'), 'utf8'), 'private');
});

test('origin HEAD takes precedence over a local main branch and hidden edits block removal', async t => {
  const { scan, root, tree, git } = await fixture(t);
  await git(root, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  await git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  await fs.writeFile(path.join(tree, 'source'), 'one');
  await git(tree, 'add', 'source');
  await git(tree, 'commit', '-m', 'source');
  await git(root, 'merge', '--ff-only', 'feature');
  assert.match((await scan()).items[0].reason, /merged/);
  await git(root, 'update-ref', 'refs/remotes/origin/trunk', 'feature');
  assert.equal(typeof (await scan()).items[0].remove, 'function');
  await git(tree, 'update-index', '--assume-unchanged', 'source');
  await fs.writeFile(path.join(tree, 'source'), 'hidden edit');
  assert.match((await scan()).items[0].reason, /hidden/);
});

test('staged removal of tracked output cannot turn it into a disposable artifact', async t => {
  const { scan, tree, git, output } = await fixture(t);
  await output('target');
  await git(tree, 'add', '-f', 'target/generated');
  await git(tree, 'commit', '-m', 'source in target');
  await git(tree, 'rm', '--cached', 'target/generated');
  const { items } = await scan();
  assert.equal(items.length, 1);
  assert.match(items[0].reason, /local/);
});
