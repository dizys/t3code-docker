import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { createCommandRunner } from './io.mjs';
import { inside } from './paths.mjs';
import { isCargoTarget } from './artifact-builds.mjs';
import rules from './rebuildable-folders.json' with { type: 'json' };

const run = createCommandRunner({
  PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '',
  GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
});
const options = ['core.fsmonitor=false', 'core.hooksPath=/dev/null', 'core.untrackedCache=false',
  'core.filemode=true', 'core.ignorecase=false', 'log.showSignature=false', 'color.ui=never', 'gc.auto=0', 'maintenance.auto=false']
  .flatMap(value => ['-c', value]);

async function git(cwd, args, input, timeout = 3000) {
  const { stdout, stderr } = await run('git', [...options, ...args], { cwd, input, timeout });
  if (stderr || stdout.includes('\uFFFD')) throw new Error('Incomplete Git inspection');
  return stdout;
}

async function readSmall(file, limit = 4096) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('Invalid metadata');
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(stat.size + 1));
    if (bytesRead !== stat.size) throw new Error('Metadata changed');
    return buffer.toString('utf8', 0, bytesRead).replace(/\n$/, '');
  } finally { await handle.close(); }
}

async function repository(tree, workspace) {
  const marker = path.join(tree, '.git');
  const link = await readSmall(marker);
  if (!link.startsWith('gitdir: ')) return;
  const admin = path.resolve(tree, link.slice(8));
  const common = path.dirname(path.dirname(admin));
  if (!inside(workspace, common) || path.basename(common) !== '.git' ||
      path.basename(path.dirname(admin)) !== 'worktrees' || await fs.realpath(admin) !== admin ||
      path.resolve(admin, await readSmall(path.join(admin, 'commondir'))) !== common ||
      path.resolve(admin, await readSmall(path.join(admin, 'gitdir'))) !== marker) return;
  return { root: path.dirname(common), admin };
}

async function defaultBranch(tree) {
  const refs = new Map((await git(tree, ['for-each-ref', '--format=%(refname) %(objectname)',
    'refs/remotes/origin/HEAD', 'refs/heads/main', 'refs/heads/master'])).trim().split('\n').map(line => line.split(' ')));
  return refs.get('refs/remotes/origin/HEAD') || refs.get('refs/heads/main') || refs.get('refs/heads/master');
}

// Unrelated histories and patches too large to compare are unproven merges, not
// failed scans. One such checkout must not make every scheduled scan incomplete.
const unproven = error => {
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error.killed) return null;
  throw error;
};

async function merged(tree, head, tip) {
  const base = (await git(tree, ['merge-base', head, tip]).catch(error => {
    if (error.code === 1 && !error.stderr) return '';
    throw error;
  })).trim();
  if (!base) return false;
  if (base === head) return true;
  // Compare the combined branch patch with individual first-parent commits after the fork.
  const flags = ['--no-ext-diff', '--no-textconv', '--no-renames', '--binary', '--full-index'];
  const patch = await git(tree, ['diff', ...flags, base, head, '--']).catch(unproven);
  if (!patch) return false;
  const id = (await git(tree, ['patch-id', '--verbatim'], patch)).split(' ')[0];
  if (!id) return false;
  const log = await git(tree, ['log', '--first-parent', '-256', '--format=commit %H', '-p', ...flags, base + '..' + tip, '--']).catch(unproven);
  if (log === null) return false;
  return (await git(tree, ['patch-id', '--verbatim'], log)).split('\n').some(line => line.startsWith(id + ' '));
}

// Removing a worktree also removes its own refs and HEAD log. Shared branches,
// tags, remotes and the branch's log survive, so anything else would be lost.
async function hasPrivateCommits(tree, { root, admin }, branch) {
  if (await git(tree, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/worktree', 'refs/bisect', 'refs/rewritten'])) return true;
  if ((await git(tree, ['rev-parse', '--show-ref-format'])).trim() !== 'files') return true;
  // Read both IDs of each entry. Once older entries expire, the previous ID can be
  // all that keeps a commit, and git log doesn't show it.
  const log = async file => {
    const text = await readSmall(file, 4 * 1024 * 1024).catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    return [...new Set(text.split('\n').filter(Boolean).flatMap(line => {
      const ids = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) /.exec(line);
      if (!ids) throw new Error('Invalid reference log');
      return ids.slice(1);
    }))].filter(id => !/^0+$/.test(id));
  };
  let heads, kept;
  try { [heads, kept] = [await log(path.join(admin, 'logs/HEAD')), await log(path.join(root, '.git/logs', branch))]; }
  catch { return true; }
  if (!heads.length) return false;
  return !!await git(tree, ['rev-list', '--ignore-missing', '--max-count=1', '--stdin'],
    [...heads, ...kept.map(id => '^' + id), '--not', '--branches', '--tags', '--remotes', ''].join('\n'));
}

const outputs = new Set(['target', 'node_modules', '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache']);
const markers = rules.rules.filter(rule => outputs.has(rule.name));

async function rebuildable(tree, name, tracked) {
  if (!name.endsWith('/') || !(outputs.has(path.basename(name)) || path.basename(name) === 'dist')) return false;
  const directory = path.resolve(tree, name);
  if (directory === tree || !inside(tree, directory) || await fs.realpath(directory) !== directory) return false;
  const parent = path.dirname(name);
  if (path.basename(name) === 'dist') {
    const manifest = path.join(parent, 'package.json');
    if (!tracked.has(manifest)) return false;
    const build = JSON.parse(await readSmall(path.join(tree, manifest), 256 * 1024))?.scripts?.build;
    if (typeof build !== 'string' || !build.trim()) return false;
  } else {
    const marker = markers.filter(rule => rule.name === path.basename(name))
      .flatMap(rule => rule.marker).map(file => path.join(parent, file)).find(file => tracked.has(file));
    if (!marker || !(await fs.lstat(path.join(tree, marker))).isFile()) return false;
  }
  for (const file of tracked) if (file.startsWith(name)) return false;
  return fs.lstat(path.join(directory, '.git')).then(() => false, error => error.code === 'ENOENT');
}

async function inspect(tree, workspace) {
  const row = { path: tree, kind: 'worktrees' };
  const blocked = reason => [{ ...row, reason }];
  const repo = await repository(tree, workspace);
  if (!repo) return blocked('Could not verify the workspace repository.');
  for (const state of ['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START',
    'rebase-merge', 'rebase-apply', 'sequencer']) {
    if (await fs.lstat(path.join(repo.admin, state)).catch(error => { if (error.code !== 'ENOENT') throw error; }))
      return blocked('A Git operation is in progress.');
  }
  const command = args => git(tree, args);
  // Status and worktree remove can invoke clean filters, including through per-worktree config.
  const keys = await command(['config', '--no-includes', '--null', '--name-only', '--list']);
  if (keys.split('\0').some(key => /^(filter\.|include(if)?\.|core\.worktree$|extensions\.worktreeconfig$)/i.test(key)))
    return blocked('Custom Git configuration prevents safe inspection.');
  const list = await command(['worktree', 'list', '--porcelain', '-z']);
  const entry = list.split('\0\0').find(record => record.startsWith('worktree ' + tree + '\0'));
  if (!list.startsWith('worktree ' + repo.root + '\0') || !entry) return blocked('Git registration could not be verified.');
  const fields = entry.split('\0');
  if (fields.some(field => /^prunable(?: |$)/.test(field))) return blocked('Git registration is stale.');
  if (fields.some(field => /^locked(?: |$)/.test(field))) return blocked('Git has locked this worktree.');
  const head = fields.find(field => field.startsWith('HEAD '))?.slice(5);
  const branch = fields.find(field => field.startsWith('branch refs/heads/'));
  const tip = await defaultBranch(tree);
  if (!head || !branch || !tip) return blocked('Could not verify the branch or default branch.');
  const tracked = new Set();
  for (const record of (await command(['ls-files', '-v', '--stage', '-z'])).split('\0')) {
    if (!record) continue;
    if (!/^H (100644|100755|120000) [a-f0-9]+ 0\t/.test(record))
      return blocked('The Git index contains hidden changes, conflicts or submodules.');
    tracked.add(record.slice(record.indexOf('\t') + 1));
  }
  const status = await command(['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal',
    '--ignore-submodules=all', '--no-renames']);
  const revision = JSON.stringify([repo.admin, branch, head, tip]);
  const artifacts = [];
  let manualOnly = false;
  let dirty = false, ignored = false;
  const records = status.split('\0');
  if (records.length > 2048) throw new Error('Too many changes');
  // A staged deletion can make a source directory appear entirely ignored.
  for (const record of records) if (record.startsWith('D ')) tracked.add(record.slice(3));
  for (const record of records) {
    if (!record) continue;
    if (!record.startsWith('!! ')) dirty = true;
    else if (await rebuildable(tree, record.slice(3), tracked)) {
      const output = path.join(tree, record.slice(3).slice(0, -1));
      artifacts.push({ ...row, path: output, revision });
      // People also keep their own files in folders with these names. Only Cargo's tag proves
      // a target folder is build output, so a schedule can't remove the others unseen.
      if (path.basename(output) === 'dist' ||
          path.basename(output) === 'target' && !await isCargoTarget(path.dirname(output), output)) manualOnly = true;
    }
    else ignored = true;
  }
  const reason = dirty ? 'This worktree has local changes.' : ignored ? 'This worktree contains other ignored files.'
    : !await merged(tree, head, tip) ? 'This branch is not known to be merged.'
    : await hasPrivateCommits(tree, repo, branch.slice(7)) ? 'This worktree may have commits that are not on any branch.' : null;
  if (reason) return [...blocked(reason), ...artifacts];
  return [{ ...row, revision, ...(manualOnly ? { manualOnly } : {}), remove: async (verify = async () => {}) => {
    // Git's own removal check permits ignored files, which may have appeared since review.
    const [fresh] = await inspect(tree, workspace);
    if (!fresh.remove || fresh.revision !== revision || !!fresh.manualOnly !== manualOnly) throw new Error('Worktree changed');
    await verify();
    // Stopping Git partway leaves a broken checkout, so allow for large dependency folders.
    await git(repo.root, ['worktree', 'remove', '--', tree], undefined, 600_000);
  } }];
}

export async function discover({ worktrees, workspace }) {
  const items = [];
  if ([workspace, worktrees].some(root => typeof root !== 'string' || root === '/' || path.resolve(root) !== root) ||
      inside(worktrees, workspace)) return { items, partial: true };
  let partial = false, remaining = 2048, trees = 128;
  const deadline = Date.now() + 15000;
  async function scan(root, projects) {
    for await (const entry of await fs.opendir(root)) {
      if (--remaining < 0 || trees <= 0 || items.length >= 200 || Date.now() >= deadline) { partial = true; break; }
      if (!entry.isDirectory() || /[\x00-\x1f\uFFFD]/.test(entry.name)) continue;
      const directory = path.join(root, entry.name);
      try {
        if (await fs.realpath(directory) !== directory) continue;
        if (projects) await scan(directory, false);
        else {
          trees--;
          const rows = await inspect(directory, workspace);
          if (items.length + rows.length > 200) partial = true;
          items.push(...rows.slice(0, 200 - items.length));
        }
      } catch {
        partial = true;
        if (!projects) items.push({ path: directory, kind: 'worktrees', reason: 'Git could not verify this worktree.' });
      }
    }
  }
  try {
    if (await fs.realpath(worktrees) !== worktrees) return { items, partial: true };
    await scan(worktrees, true);
  } catch (error) { partial = error.code !== 'ENOENT'; }
  return { items, partial };
}
