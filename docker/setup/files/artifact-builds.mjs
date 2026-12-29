import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { inside } from './paths.mjs';
import { createGitService } from './git.mjs';

const cargoTag = /^Signature: 8a477f597d28d172789f06886806bc55\r?\n# This file is a cache directory tag created by cargo\.(?:\r?\n|$)/;
const maxDirectories = 4096, maxEntries = 20_000, maxCandidates = 128;

async function stat(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function isCargoTarget(project, target) {
  if (!(await stat(target))?.isDirectory() || !(await stat(path.join(project, 'Cargo.toml')))?.isFile()) return false;
  if (await stat(path.join(target, '.git')) || await stat(path.join(target, 'Cargo.toml'))) return false;
  const tag = path.join(target, 'CACHEDIR.TAG');
  if (!(await stat(tag))?.isFile()) return false;
  const file = await fs.open(tag, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(256));
    return cargoTag.test(buffer.toString('utf8', 0, bytesRead));
  } finally { await file.close(); }
}

async function safeForGit(git, project) {
  for (let dir = project; ; dir = path.dirname(dir)) {
    const marker = await stat(path.join(dir, '.git'));
    if (marker) {
      if (!marker.isFile() && !marker.isDirectory()) return false;
      const tracked = await git.command(project, ['ls-files', '-z', '--', 'target']);
      if (tracked.stdout) return false;
      // Staged deletions leave the index, but the files are still source.
      const staged = await git.command(project, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--', 'target']);
      if (staged.stdout) return false;
      try {
        const { stdout } = await git.command(project, ['check-ignore', '-v', '-z', '--stdin'], 'target\0');
        const pattern = stdout.split('\0')[2];
        return !!pattern && !pattern.startsWith('!');
      } catch (error) {
        if (error.code === 1) return false;
        throw error;
      }
    }
    if (path.dirname(dir) === dir) return true;
  }
}

export async function discover({ tmp, worktrees, workspace }) {
  const items = [], git = createGitService();
  if (typeof tmp !== 'string' || path.resolve(tmp) !== tmp || tmp === path.parse(tmp).root) return { items, partial: true };
  if (await fs.realpath(tmp).catch(() => null) !== tmp) return { items, partial: true };

  const protectedRoots = [workspace, worktrees].flat().filter(Boolean).map(value => path.resolve(value));
  const queue = [{ dir: tmp, depth: 0 }];
  let partial = false, entries = 0, candidates = 0;
  for (const { dir, depth } of queue) {
    try {
      if (protectedRoots.some(root => inside(root, dir))) continue;
      if (!(await stat(dir))?.isDirectory() || await fs.realpath(dir) !== dir) continue;
      const target = path.join(dir, 'target');
      if (!protectedRoots.some(root => inside(target, root)) && await isCargoTarget(dir, target)) {
        if (++candidates > maxCandidates) return { items, partial: true };
        if (await safeForGit(git, dir)) items.push({ path: target, kind: 'builds' });
      }
      if (depth === 2 || entries > maxEntries || queue.length >= maxDirectories) continue;
      for await (const entry of await fs.opendir(dir)) {
        if (++entries > maxEntries) { partial = true; break; }
        if (!entry.isDirectory() || entry.name === '.git' || entry.name === 'target' || entry.name.includes('\uFFFD')) continue;
        queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
        if (queue.length >= maxDirectories) { partial = true; break; }
      }
    } catch { partial = true; }
  }
  return { items, partial };
}
