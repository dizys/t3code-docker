import { promises as fs, constants } from "node:fs";
import path from "node:path";
import { inside } from "./system.mjs";

const uid = process.getuid?.();
function skipUnavailable(error) {
  if (!["ENOENT", "EACCES", "EPERM", "ENOTDIR", "ENOTEMPTY", "ELOOP"].includes(error.code)) throw error;
}

const entries = async (root) => {
  try { return await fs.realpath(root) === root ? await fs.readdir(root) : []; }
  catch (error) { skipUnavailable(error); return []; }
};

export async function pruneStaleFiles({ userHome, temporary, workspace, stateRoot, snapshot, cutoff }) {
  if (!snapshot.complete || uid === undefined || !Number.isFinite(cutoff)) return 0;
  const references = snapshot.processes.flatMap(({ cwd, executable, args, openFiles }) =>
    [cwd, executable, ...args, ...openFiles].filter(Boolean));
  const cache = path.join(userHome, ".cache/t3code/compile-cache");
  // Swept folders are real paths, so compare them with the real protected ones.
  [workspace, stateRoot] = await Promise.all([workspace, stateRoot].map((root) => fs.realpath(root).catch((error) => {
    if (error.code === "ENOENT") return root;
    throw error;
  })));
  let removed = 0;
  async function sweep(directory, manifest, inspect = false) {
    if ([workspace, stateRoot, userHome].some((root) => inside(directory, root))
        || inside(workspace, directory) || inside(stateRoot, directory)
        || references.some((value) => value.includes(directory))) return;
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o022)
        || (!inspect && Math.max(info.mtimeMs, info.ctimeMs) >= cutoff) || await fs.realpath(directory) !== directory) return;
    // Pin the checked directory so a replacement cannot redirect child lookups.
    const handle = await fs.open(directory, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const pinned = await handle.stat();
      if (pinned.ino !== info.ino || pinned.dev !== info.dev) return;
      const root = `/proc/self/fd/${handle.fd}`;
      const names = await fs.readdir(root);
      if (manifest && (names.length !== 1 || names[0] !== "package.json")) return;
      let latest = 0;
      for (const name of names) {
        if (!manifest && !/^[a-f0-9]{8}$/.test(name)) continue;
        const file = path.join(root, name);
        const stat = await fs.lstat(file).catch(skipUnavailable);
        if (!stat) continue;
        if (inspect) {
          if (stat.isFile() && stat.uid === uid) latest = Math.max(latest, stat.atimeMs, stat.mtimeMs, stat.ctimeMs);
          continue;
        }
        if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || stat.dev !== info.dev
            || Math.max(stat.atimeMs, stat.mtimeMs, stat.ctimeMs) >= cutoff) continue;
        const content = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(skipUnavailable);
        if (!content) continue;
        try {
          const current = await content.stat();
          if (current.ino !== stat.ino || current.dev !== stat.dev || current.ctimeMs !== stat.ctimeMs) continue;
          // Only recognize the Node compile cache format used by the image.
          const expected = manifest ? Buffer.from(manifest) : Buffer.from("b2dbdf8a", "hex");
          if (manifest && stat.size !== expected.length) continue;
          const { buffer, bytesRead } = await content.read(Buffer.alloc(expected.length));
          if (bytesRead !== expected.length || !buffer.equals(expected)) continue;
        } finally { await content.close(); }
        try { await fs.unlink(file); removed++; } catch (error) { skipUnavailable(error); }
      }
      if (inspect) return latest;
      if (manifest && !(await fs.readdir(root)).length && (await fs.lstat(directory)).ino === info.ino) await fs.rmdir(directory);
    } finally { await handle.close(); }
  }
  for (const name of await entries(temporary)) {
    if (!/^t3-storage-(?:bun-)?[A-Za-z0-9]{6}$/.test(name)) continue;
    const manifest = name.startsWith("t3-storage-bun-") ? '{"private":true}\n' : '{"private":true,"name":"t3-storage-cache"}\n';
    await sweep(path.join(temporary, name), manifest).catch(skipUnavailable);
  }
  // T3 embeds its own Node. Keep the most recently used non-Setup cache, including ties.
  const versions = new Map();
  let newest = 0;
  for (const name of await entries(cache)) {
    if (!/^v\d+\.\d+\.\d+-[a-z0-9]+-[0-9a-f]{8}-\d+$/.test(name)
        || !name.endsWith(`-${uid}`) || name.startsWith(`${process.version}-`)) continue;
    const directory = path.join(cache, name);
    const latest = await sweep(directory, null, true).catch(skipUnavailable);
    if (!latest) continue;
    versions.set(directory, latest);
    newest = Math.max(newest, latest);
  }
  for (const [directory, latest] of versions) {
    if (latest < newest && latest < cutoff) await sweep(directory, null).catch(skipUnavailable);
  }
  return removed;
}
