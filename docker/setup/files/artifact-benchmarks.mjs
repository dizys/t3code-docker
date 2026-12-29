import { constants, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const marker = '.t3-disposable-benchmark';
const prefix = 't3-benchmark-';
const markerBytes = (directory, stat) =>
  Buffer.from(`t3-disposable-benchmark-v1 ${path.basename(directory)} ${stat.dev} ${stat.ino}\n`);

async function safeRoot(tmp) {
  return path.isAbsolute(tmp) && tmp !== '/' && await fs.realpath(tmp) === tmp;
}

// Opt in only at creation, so a caller cannot accidentally mark an existing project.
export async function createBenchmarkScratch(tmp = tmpdir()) {
  if (!await safeRoot(tmp)) throw new Error('Use a canonical temporary directory below /.');
  const directory = await fs.mkdtemp(path.join(tmp, prefix));
  const stat = await fs.lstat(directory, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Scratch directory changed during creation.');
  await fs.writeFile(path.join(directory, marker), markerBytes(directory, stat), { flag: 'wx', mode: 0o600 });
  return directory;
}

async function inspect(directory) {
  const stat = await fs.lstat(directory, { bigint: true });
  if (!stat.isDirectory() || (stat.mode & 0o077n) || stat.uid !== BigInt(process.getuid())) return;
  const expected = markerBytes(directory, stat);
  const file = path.join(directory, marker);
  const valid = info => info.isFile() && info.nlink === 1n && info.uid === stat.uid &&
    !(info.mode & 0o077n) && info.size === BigInt(expected.length);
  if (!valid(await fs.lstat(file, { bigint: true }))) return;
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!valid(info)) return;
    const bytes = Buffer.alloc(expected.length + 1);
    const { bytesRead } = await handle.read(bytes);
    if (!bytes.subarray(0, bytesRead).equals(expected)) return;
    if (await fs.lstat(path.join(directory, '.git')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })) return;
    return { path: directory, kind: 'benchmarks', revision: `${info.dev}:${info.ino}:${info.ctimeNs}` };
  } finally {
    await handle.close();
  }
}

export async function discover({ tmp, worktrees, workspace }) {
  const result = { items: [], partial: false };
  try {
    if (!await safeRoot(tmp)) return { items: [], partial: true };
    const protectedRoots = [workspace, worktrees].flat().filter(Boolean).map(root => path.resolve(root));
    let seen = 0, probes = 0;
    for await (const entry of await fs.opendir(tmp)) {
      if (++seen > 10_000) {
        result.partial = true;
        break;
      }
      if (!entry.isDirectory() || !/^t3-benchmark-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
      if (++probes > 256) {
        result.partial = true;
        break;
      }
      const directory = path.join(tmp, entry.name);
      if (protectedRoots.some(root => root === directory || root.startsWith(directory + '/') ||
        directory.startsWith(root === '/' ? '/' : root + '/'))) continue;
      try {
        const item = await inspect(directory);
        if (item) result.items.push(item);
      } catch (error) {
        if (error.code !== 'ENOENT') result.partial = true;
      }
    }
  } catch {
    result.partial = true;
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3 || process.argv[2] !== 'create') {
    throw new Error('Usage: node artifact-benchmarks.mjs create');
  }
  console.log(await createBenchmarkScratch());
}
