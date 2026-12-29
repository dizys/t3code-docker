import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { maybeStat, same, treeRevision } from './entries.mjs';
import { createCommandRunner } from './io.mjs';
import { inside } from './paths.mjs';

const run = createCommandRunner({ PATH: '/usr/bin:/bin', LC_ALL: 'C' });
const component = /^(?:rust-docs|rust-std|rustc|cargo|clippy|rustfmt)-\d+\.\d+\.\d+-(?:x86_64|aarch64)-unknown-linux-gnu$/;

function busy(root, running) {
  if (!running?.complete) return 'Could not verify installer activity.';
  for (const { args = [], executable, cwd, openFiles = [] } of running.processes) {
    if ([executable, args[0]].some(file => /^(rustup(?:-init)?|mise)$/.test(path.basename(file || ''))) ||
        [executable, cwd, ...openFiles].some(file => file && inside(root, file)) ||
        args.some(arg => arg.includes(root))) return 'A Rust installer or tool is active.';
  }
  return null;
}

async function directory(dir) {
  return (await maybeStat(dir))?.isDirectory() && await fs.realpath(dir) === dir;
}

async function archive(file, name, folders, add) {
  const before = await maybeStat(file);
  if (!before?.isFile() || before.nlink !== 1n || before.size > 512n * 1024n * 1024n) return false;
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!same(before, await handle.stat({ bigint: true }))) return false;
    const pinned = `/proc/${process.pid}/fd/${handle.fd}`;
    // Stop at the first archive member so interrupted downloads can be identified too.
    const { stdout } = await run('tar', ['-tJf', pinned, '--occurrence=1', '--wildcards', '--no-wildcards-match-slash', '*']);
    const root = stdout.trim().replace(/\/$/, '');
    if (!component.test(root)) return false;
    if (!name.endsWith('.partial')) {
      const hash = createHash('sha256');
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      if (hash.digest('hex') !== name) return false;
      if (root.startsWith('rust-docs-') && folders.size) {
        const verified = await verifyDocs(pinned, root, folders);
        if (!same(before, await maybeStat(file))) return false;
        for (const folder of verified) {
          add(folder);
          folders.delete(folder);
        }
      }
    }
    return same(before, await maybeStat(file));
  } finally { await handle.close(); }
}

async function verifyDocs(file, root, folders) {
  const { stdout } = await run('tar', ['-tvJf', file, '--numeric-owner'], { timeout: 15000, maxBuffer: 32 * 1024 * 1024 });
  const entries = new Map();
  for (const line of stdout.trimEnd().split('\n')) {
    const match = /^([d-])\S*\s+\S+\s+(\d+)\s+\S+\s+\S+\s+(.+?)\/?$/.exec(line);
    if (!match || !(match[3] === root || match[3].startsWith(root + '/'))) return [];
    entries.set(match[3].slice(root.length), match[1] === 'd' ? null : BigInt(match[2]));
  }
  const verified = [];
  for (const folder of folders) {
    let script = false, commit = false, docs = false, valid = true;
    await treeRevision(folder, { onEntry({ relative, stat }) {
      if (stat.isDirectory()) valid &&= entries.get(relative) === null;
      else {
        valid &&= stat.isFile() && stat.nlink === 1n && entries.get(relative) === stat.size;
        script ||= relative === '/install.sh';
        commit ||= relative === '/git-commit-hash';
        docs ||= relative.startsWith('/rust-docs/share/doc/rust/html/');
      }
    } });
    if (valid && script && commit && docs) verified.push(folder);
  }
  return verified;
}

export async function discover({ home }) {
  const items = [];
  if (!home || path.resolve(home) !== home || home === '/') return { items, partial: true };
  const root = path.join(home, '.local/share/t3-harness/launchers/opencode/.rustup');
  const downloads = path.join(root, 'downloads'), tmp = path.join(root, 'tmp');
  const check = async running => busy(root, running);
  const add = file => items.push({ kind: 'installer', path: file, check });
  try {
    if (!await directory(downloads)) return { items, partial: false };
    const folders = new Set();
    let count = 0;
    if (await directory(tmp)) {
      for await (const entry of await fs.opendir(tmp)) {
        if (++count > 256) return { items, partial: true };
        if (entry.isDirectory() && /^[a-z0-9_]{16}_dir$/.test(entry.name)) folders.add(path.join(tmp, entry.name));
      }
    }
    let valid = true;
    count = 0;
    for await (const entry of await fs.opendir(downloads)) {
      if (++count > 64) return { items, partial: true };
      if (!entry.isFile() || !/^[a-f0-9]{64}(\.partial)?$/.test(entry.name) ||
          !await archive(path.join(downloads, entry.name), entry.name, folders, add)) valid = false;
    }
    if (count && valid) add(downloads);
    return { items, partial: false };
  } catch { return { items, partial: true }; }
}
