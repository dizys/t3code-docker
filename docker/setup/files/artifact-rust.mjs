import { execFile } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse } from '../vendor/toml-patch.mjs';

const run = promisify(execFile);
const host = { x64: 'x86_64-unknown-linux-gnu', arm64: 'aarch64-unknown-linux-gnu' }[process.arch];
const release = /^1\.(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})$/;
const uncertain = () => { throw new Error('Could not verify Rust toolchain protections.'); };

async function stat(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function read(file, limit = 65536) {
  if (await fs.realpath(file) !== file) uncertain();
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) uncertain();
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(info.size + 1));
    if (bytesRead !== info.size) uncertain();
    return new TextDecoder('utf8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
  } finally { await handle.close(); }
}

async function find(args) {
  const { stdout } = await run('/usr/bin/find', args, { timeout: 8000, maxBuffer: 256 * 1024 });
  return stdout.split('\0').filter(Boolean);
}

function selections(file, text) {
  const name = path.basename(file);
  if (name === 'rust-toolchain' && !text.includes('[')) return [text.trim()];
  if (name.startsWith('rust-toolchain')) {
    const tool = parse(text).toolchain;
    return [tool?.channel ?? tool?.path];
  }
  if (name === '.rust-version') return [text.trim()];
  if (name === '.tool-versions') return text.split('\n').flatMap(line => {
    const [tool, ...versions] = line.split('#')[0].trim().split(/\s+/);
    return tool === 'rust' ? versions : [];
  });
  const config = parse(text);
  const tools = config.tools ?? {};
  const pins = [tools.rust, tools['core:rust'], config.env?.RUSTUP_TOOLCHAIN].flat().filter(v => v !== undefined);
  return pins.map(value => typeof value === 'string' ? value : value.version);
}

async function projectPins({ home, workspace, worktrees }) {
  const roots = [workspace];
  if (await stat(worktrees)) roots.push(worktrees);
  for (const root of roots) {
    if (root === '/' || await fs.realpath(root) !== root || !(await fs.lstat(root)).isDirectory()) uncertain();
  }
  const files = await find([...roots, '-name', '.git', '-prune', '-o', '(',
    '-name', 'rust-toolchain', '-o', '-name', 'rust-toolchain.toml', '-o', '-name', '.rust-version',
    '-o', '-name', '.tool-versions', '-o', '-name', 'mise*.toml', '-o', '-name', '.mise*.toml',
    '-o', '-path', '*/mise/config*.toml', '-o', '-path', '*/.mise/config*.toml', ')', '-print0']);
  if (files.length > 256) uncertain();
  for (const name of ['.config/mise/config.toml', '.tool-versions', 'rust-toolchain', 'rust-toolchain.toml']) {
    const file = path.join(home, name);
    if (await stat(file)) files.push(file);
  }
  const pins = [];
  for (const file of files) pins.push(...selections(file, await read(file)));
  return pins;
}

function busy(running) {
  if (!running?.complete) return 'Could not verify Rust process activity.';
  const tool = /^(?:cargo|rustc|rustup|rustdoc|rustfmt|rust-analyzer|clippy-driver|rls|mise)(?:-|$)/;
  return running.processes.some(p => [p.executable, p.args?.[0]].some(bin =>
    bin && tool.test(path.basename(bin.replace(/ \(deleted\)$/, ''))))) ? 'A Rust or mise process is running.' : null;
}

async function managed(file, version, hashFile) {
  const info = await fs.lstat(file);
  if (!info.isDirectory() || await fs.realpath(file) !== file) uncertain();
  const compiler = path.join(file, 'bin/rustc');
  const rustc = await fs.lstat(compiler);
  if (!rustc.isFile() || !(rustc.mode & 0o111) || await fs.realpath(compiler) !== compiler) uncertain();
  const lib = path.join(file, 'lib/rustlib');
  const config = parse(await read(path.join(lib, 'multirust-config.toml')));
  const manifest = await read(path.join(lib, 'multirust-channel-manifest.toml'), 2 * 1024 * 1024);
  const date = /^manifest-version = "2"\ndate = "(\d{4}-\d\d-\d\d)"/.exec(manifest)?.[1];
  const hash = await read(hashFile);
  if (!date || !Number.isFinite(Date.parse(date)) || Date.parse(date) > Date.now() || new Date(date).toISOString().slice(0, 10) !== date ||
      !manifest.includes('\n[pkg.rust]\nversion = "' + version + ' (') ||
      config.config_version !== '1' || !config.components.some(c => c.pkg === 'rustc' && c.target === host) ||
      !/^[a-f0-9]{20}$/.test(hash) || (await fs.lstat(hashFile)).nlink !== 1) uncertain();
  if ((await find([file, '!', '-type', 'd', '-links', '+1', '-print0', '-quit'])).length) uncertain();
  return [info.dev, info.ino, info.ctimeMs, date, hash].join(':');
}

export async function discover(options) {
  const { home } = options;
  const deadline = Date.now() + 15000;
  const items = [];
  let partial = false;
  try {
    const root = path.join(home, '.rustup');
    const tools = path.join(root, 'toolchains');
    if (!(await stat(tools))) return { items, partial };
    if (!host || home === '/' || await fs.realpath(tools) !== tools) uncertain();
    if (home === process.env.HOME) {
      const locations = { RUSTUP_HOME: root, CARGO_HOME: path.join(home, '.cargo'),
        MISE_STATE_DIR: path.join(home, '.local/state/mise'), MISE_CONFIG_DIR: path.join(home, '.config/mise') };
      if (Object.entries(locations).some(([key, value]) => process.env[key] && process.env[key] !== value)) uncertain();
    }
    const rustup = path.join(home, '.cargo/bin/rustup');
    const binary = await fs.lstat(rustup);
    if (!binary.isFile() || !(binary.mode & 0o111) || binary.uid !== process.getuid() ||
        binary.mode & 0o022 || await fs.realpath(rustup) !== rustup) uncertain();
    const state = JSON.parse(await read(path.join(home, '.local/state/mise/harness-state.json'), 1024 * 1024));
    const rust = state.toolchains.rust;
    if (!rust) return { items, partial };
    if (state.schema !== 1 || typeof rust.version !== 'string' || !release.test(rust.version) || !Array.isArray(rust.managedVersions) ||
        rust.managedVersions.length > 128 || rust.operation?.state === 'running') uncertain();
    const settings = parse(await read(path.join(root, 'settings.toml')));
    if (settings.version !== '12' || typeof settings.overrides !== 'object' || Array.isArray(settings.overrides)) uncertain();
    const versions = [...new Set(rust.managedVersions.filter(v => typeof v === 'string' && release.test(v)))];
    const previous = rust.previousVersion ?? versions.filter(v => v !== rust.version)
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
    const pins = [rust.version, settings.default_toolchain, ...Object.values(settings.overrides), ...await projectPins(options)];
    if (previous !== undefined) pins.push(previous);
    if (home === process.env.HOME) {
      if (process.env.RUSTUP_TOOLCHAIN) pins.push(process.env.RUSTUP_TOOLCHAIN);
      if (process.env.MISE_RUST_VERSION) pins.push(process.env.MISE_RUST_VERSION);
    }
    let count = 0;
    for await (const entry of await fs.opendir(tools)) {
      if (++count > 128) uncertain();
      if (entry.isSymbolicLink()) pins.push(await fs.realpath(path.join(tools, entry.name)));
    }
    const protectedVersions = [];
    for (const pin of pins) {
      if (typeof pin !== 'string' || !pin.trim()) uncertain();
      if (path.isAbsolute(pin)) {
        const real = await fs.realpath(pin);
        protectedVersions.push(path.relative(tools, real).split(path.sep)[0]);
        continue;
      }
      if (!/^(?:1(?:\.\d+){0,2}|stable|beta|nightly|latest)(?:-[\w-]+)?$/.test(pin)) uncertain();
      protectedVersions.push(pin.split('-')[0]);
    }
    for (const version of versions) {
      if (Date.now() > deadline) uncertain();
      const name = version + '-' + host;
      const file = path.join(tools, name);
      if (!(await stat(file))) continue;
      try {
        const revision = [binary.dev, binary.ino, binary.ctimeMs,
          await managed(file, version, path.join(root, 'update-hashes', name))].join(':');
        const pinned = protectedVersions.some(pin => name === pin || version === pin || version.startsWith(pin + '.'));
        const reason = pinned ? 'Selected, previous or pinned Rust toolchain.' : undefined;
        items.push({ kind: 'rust', path: file, revision, reason, check: async running => busy(running),
          async remove() {
            const fresh = (await discover(options)).items.find(item => item.path === file);
            if (!fresh || fresh.reason || fresh.revision !== revision || busy(await options.processes({ includeOpenFiles: true }))) uncertain();
            await run(rustup, ['toolchain', 'uninstall', name], { cwd: home, timeout: 30000, maxBuffer: 65536,
              env: { HOME: home, RUSTUP_HOME: root, CARGO_HOME: path.join(home, '.cargo'), PATH: '/usr/bin:/bin' } });
            if (await stat(file)) uncertain();
          } });
      } catch { partial = true; }
    }
  } catch { return { items: [], partial: true }; }
  return { items, partial };
}
