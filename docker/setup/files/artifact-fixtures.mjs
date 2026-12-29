import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { treeRevision } from './entries.mjs';
import { inside } from './paths.mjs';

const marker = '.t3-skill-policy-fixture';
const markerText = (home, stat) => `v1 ${path.basename(home)} ${stat.dev} ${stat.ino}\n`;
const prefix = 't3-skill-policies-';

export async function createPolicyFixture(tmp = os.tmpdir()) {
  const home = await fs.mkdtemp(path.join(tmp, prefix));
  const stat = await fs.lstat(home, { bigint: true });
  await fs.writeFile(path.join(home, marker), markerText(home, stat), { flag: 'wx', mode: 0o600 });
  return home;
}

async function readSmall(file) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) return;
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(16385));
    if (bytesRead <= 16384) return buffer.toString('utf8', 0, bytesRead);
  } finally { await handle.close(); }
}

const fixtureFiles = new Set([
  marker, '.claude/settings.json', '.claude/skills/review/SKILL.md',
  '.config/opencode/opencode.jsonc', '.config/opencode/skills/review/SKILL.md',
  'fake-claude', 'fake-opencode', 'request.json', 'metadata-initializing',
]);

function allowedTree(entries, files, directories = []) {
  const allowed = new Set(directories);
  for (const file of files) {
    for (let parent = path.dirname(file); parent !== '.'; parent = path.dirname(parent)) allowed.add(parent);
  }
  return entries.every(([name, directory]) => directory ? allowed.has(name) : files.has(name));
}

// Older homes have no marker. Only accept a complete, file-by-file rustup
// inventory. A dir: manifest (notably rust-docs) cannot attest to its contents.
async function installer(home, entries) {
  const toolchain = entries.find(([name, dir]) => dir && /^\.rustup\/toolchains\/\d+\.\d+\.\d+-(?:x86_64|aarch64)-unknown-linux-gnu$/.test(name))?.[0];
  if (!toolchain) return false;
  const version = path.basename(toolchain), target = version.slice(version.indexOf('-') + 1);
  const lib = toolchain + '/lib/rustlib/';
  const files = new Set([lib + 'components', lib + 'rust-installer-version', lib + 'multirust-config.toml',
    lib + 'multirust-channel-manifest.toml', '.rustup/update-hashes/' + version]);
  const actual = new Set(entries.filter(([, dir]) => !dir).map(([name]) => name));
  if (![...files].every(name => actual.has(name))) return false;
  const read = name => readSmall(path.join(home, lib + name));
  if (await read('rust-installer-version') !== '3' ||
      !/^[0-9a-f]{20}$/.test(await readSmall(path.join(home, '.rustup/update-hashes', version)))) return false;
  const components = (await read('components'))?.trim().split('\n');
  if (!components || components.length > 5 || new Set(components).size !== components.length) return false;
  const supported = ['cargo', 'rustc', 'rust-std', 'rustfmt-preview', 'clippy-preview'].map(name => name + '-' + target);
  for (const component of components) {
    const manifest = 'manifest-' + component;
    if (!supported.includes(component) || !actual.has(lib + manifest)) return false;
    files.add(lib + manifest);
    const content = await read(manifest);
    if (!content) return false;
    for (const line of content.trim().split('\n')) {
      if (!/^file:(?:bin|etc|lib|libexec|share)\/[a-zA-Z0-9._+/-]+$/.test(line) || line.includes('..')) return false;
      files.add(toolchain + '/' + line.slice(5));
    }
  }
  return files.has(toolchain + '/bin/rustc') && files.has(toolchain + '/bin/cargo') &&
    files.size === actual.size && allowedTree(entries, files, ['.rustup/tmp', '.rustup/downloads']);
}

async function inspect(home) {
  const root = await fs.lstat(home, { bigint: true });
  if (!root.isDirectory() || root.uid !== BigInt(process.getuid()) || (root.mode & 0o077n)) return;
  const entries = [];
  let unsafe = false;
  const tree = await treeRevision(home, {
    maxEntries: 2048, timeoutMs: 2000,
    skip(relative) {
      if (relative.endsWith('/share/doc/rust/html')) unsafe = true;
      return unsafe;
    },
    onEntry({ relative, stat }) {
      if (!relative) return;
      if (stat.uid !== root.uid || !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1n))) unsafe = true;
      entries.push([relative.slice(1), stat.isDirectory()]);
    },
  });
  if (unsafe) return;
  if (entries.some(([name]) => name === marker)) {
    if (!allowedTree(entries, fixtureFiles) || await readSmall(path.join(home, marker)) !== markerText(home, root)) return;
  } else if (!await installer(home, entries)) return;
  return { path: home, kind: 'fixtures', revision: tree.revision };
}

export async function discover({ tmp, worktrees, workspace }) {
  const items = [];
  let partial = false;
  try {
    if (!path.isAbsolute(tmp) || tmp === '/' || await fs.realpath(tmp) !== tmp) return { items, partial: true };
    const protectedRoots = [workspace, worktrees].flat().filter(Boolean).map(root => path.resolve(root));
    let seen = 0, candidates = 0;
    const deadline = Date.now() + 5000;
    for await (const entry of await fs.opendir(tmp)) {
      if (++seen > 10_000 || Date.now() >= deadline) { partial = true; break; }
      if (!entry.isDirectory() || !/^t3-skill-policies-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
      if (++candidates > 64) { partial = true; break; }
      const home = path.join(tmp, entry.name);
      if (protectedRoots.some(root => inside(root, home) || inside(home, root))) continue;
      try {
        const item = await inspect(home);
        if (item) items.push(item);
      } catch { partial = true; }
    }
  } catch { partial = true; }
  return { items, partial };
}
