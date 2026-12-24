import { promises as fs, constants } from "node:fs";
import path from "node:path";
import { inside } from "./system.mjs";

const uid = process.getuid?.();
const entries = async (root) => {
  try { return await fs.realpath(root) === root ? await fs.readdir(root) : []; }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
};

export async function pruneStaleFiles({ userHome, temporary, workspace, stateRoot, snapshot, cutoff }) {
  if (!snapshot.complete || uid === undefined || !Number.isFinite(cutoff)) return 0;
  const references = snapshot.processes.flatMap(({ cwd, executable, args, openFiles }) =>
    [cwd, executable, ...args, ...openFiles].filter(Boolean));
  const cache = path.join(userHome, ".cache/t3code/compile-cache");
  let removed = 0;
  async function sweep(directory, manifest) {
    if ([workspace, stateRoot, userHome].some((root) => inside(directory, root))
        || inside(workspace, directory) || inside(stateRoot, directory)
        || references.some((value) => value.includes(directory))) return;
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o022)
        || Math.max(info.mtimeMs, info.ctimeMs) >= cutoff || await fs.realpath(directory) !== directory) return;
    // Pin the checked directory so a replacement cannot redirect child lookups.
    const handle = await fs.open(directory, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const pinned = await handle.stat();
      if (pinned.ino !== info.ino || pinned.dev !== info.dev) return;
      const root = `/proc/self/fd/${handle.fd}`;
      const names = await fs.readdir(root);
      if (manifest && (names.length !== 1 || names[0] !== "package.json")) return;
      for (const name of names) {
        if (!manifest && !/^[a-f0-9]{8}$/.test(name)) continue;
        const file = path.join(root, name);
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || stat.dev !== info.dev
            || Math.max(stat.atimeMs, stat.mtimeMs, stat.ctimeMs) >= cutoff) continue;
        const content = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const current = await content.stat();
          if (current.ino !== stat.ino || current.dev !== stat.dev || current.ctimeMs !== stat.ctimeMs) continue;
          // Only recognize the Node compile cache format used by the image.
          const expected = manifest ? Buffer.from(manifest) : Buffer.from("b2dbdf8a", "hex");
          if (manifest && stat.size !== expected.length) continue;
          const { buffer, bytesRead } = await content.read(Buffer.alloc(expected.length));
          if (bytesRead !== expected.length || !buffer.equals(expected)) continue;
        } finally { await content.close(); }
        await fs.unlink(file);
        removed++;
      }
      if (manifest && !(await fs.readdir(root)).length && (await fs.lstat(directory)).ino === info.ino) await fs.rmdir(directory);
    } finally { await handle.close(); }
  }
  for (const name of await entries(temporary)) {
    if (!/^t3-storage-(?:bun-)?[A-Za-z0-9]{6}$/.test(name)) continue;
    const manifest = name.startsWith("t3-storage-bun-") ? '{"private":true}\n' : '{"private":true,"name":"t3-storage-cache"}\n';
    await sweep(path.join(temporary, name), manifest);
  }
  for (const name of await entries(cache)) {
    if (!/^v\d+\.\d+\.\d+-[a-z0-9]+-[0-9a-f]{8}-\d+$/.test(name)
        || !name.endsWith(`-${uid}`) || name.startsWith(`${process.version}-`)) continue;
    await sweep(path.join(cache, name), null);
  }
  return removed;
}
