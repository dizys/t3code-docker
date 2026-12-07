// Only context resources cross into T3 profiles. Authentication, hooks and
// native settings remain private to each Antigravity instance.
import * as fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

const pending = new Map<string, Promise<void>>();
export async function linkAntigravityUserResources(profile: string, userHome: string) {
  const key = path.resolve(profile), previous = pending.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(() => syncUserResources(key, userHome));
  pending.set(key, next);
  try { await next; } finally { if (pending.get(key) === next) pending.delete(key); }
}
const conflict = (file: string) => new Error(`Antigravity has private settings at ${file}. Move or merge that file before using global resources in this T3 profile.`);
async function syncUserResources(profile: string, userHome: string) {
  const origin = path.join(userHome, ".gemini");
  for (const relative of ["AGENTS.md", "GEMINI.md", "config/AGENTS.md", "config/GEMINI.md", "config/rules"]) {
    const target = path.join(origin, relative), link = path.join(profile, relative);
    if (target === link) continue;
    const source = await fs.stat(target).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return null; });
    const existing = await fs.lstat(link).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return null; });
    if (existing?.isSymbolicLink()) {
      const current = path.resolve(path.dirname(link), await fs.readlink(link));
      // Preserve foreign links. Only this bridge's exact target is ours.
      if (current !== target) { if (source) throw conflict(link); continue; }
      if (source) continue;
      await fs.unlink(link);
    } else if (existing) {
      // Empty native placeholders may be removed; never replace user content.
      if (!source) continue;
      if (!existing.isDirectory() || !source.isDirectory()) throw conflict(link);
      try { await fs.rmdir(link); } catch (error) {
        if (["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code || "")) throw conflict(link);
        throw error;
      }
    }
    if (!source) continue;
    await fs.mkdir(path.dirname(link), { recursive: true });
    try { await fs.symlink(target, link, source.isDirectory() ? "dir" : "file"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw conflict(link); throw error; }
  }
  await syncAntigravityUserMcp(profile, userHome);
}

const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");
const snapshotName = /^\.t3-user-mcp-([a-f0-9]{64})\.json$/;
const absent = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return null; };
// A content-addressed snapshot identifies bridge ownership without a
// separate marker that could go stale after an interrupted write.
async function isSnapshot(file: string) {
  const match = snapshotName.exec(path.basename(file));
  if (!match) return false;
  const info = await fs.lstat(file).catch(absent);
  return !!info?.isFile() && info.size <= 1024 * 1024 && fingerprint(await fs.readFile(file, "utf8")) === match[1];
}
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
async function syncAntigravityUserMcp(profile: string, userHome: string) {
  const source = path.join(userHome, ".gemini/config/mcp_config.json"), file = path.join(profile, "config/mcp_config.json");
  if (source === file) return;
  const stat = await fs.stat(source).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return null; });
  const existing = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return null; });
  let owned: string | null = null, priorLink: string | null = null, replaceable = false;
  if (existing) {
    if (existing.isSymbolicLink()) {
      priorLink = await fs.readlink(file);
      const snapshot = path.join(path.dirname(file), priorLink);
      if (snapshotName.test(priorLink) && await isSnapshot(snapshot)) owned = snapshot;
      // T3 0.1.14 links the raw global file, which Antigravity reads without
      // honoring disabled. The runtime patch stops that; take over its links.
      else replaceable = path.resolve(path.dirname(file), priorLink) === source;
    } else {
      // The CLI writes a 0-byte placeholder when it starts without a config.
      replaceable = existing.isFile() && existing.size === 0;
    }
    if (!owned && !replaceable) { if (stat) throw conflict(file); return; }
  }
  const unchanged = async () => {
    const current = await fs.lstat(file).catch(absent);
    if (!existing) { if (current) throw conflict(file); return; }
    if (!current || current.ino !== existing.ino || current.dev !== existing.dev) throw conflict(file);
    if (priorLink === null ? !current.isFile() || current.size !== 0 : !current.isSymbolicLink() || await fs.readlink(file) !== priorLink) throw conflict(file);
    if (owned && fingerprint(await fs.readFile(owned, "utf8")) !== path.basename(owned).slice(13, -5)) throw conflict(file);
  };
  if (!stat) {
    await unchanged();
    // An empty placeholder stays; a link to the missing source is dangling.
    if (priorLink !== null) await fs.unlink(file);
    if (owned) await fs.unlink(owned);
    return;
  }
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Antigravity MCP configuration must be a regular file within 1 MiB.");
  const handle = await fs.open(source, "r");
  let text: string;
  try {
    const buffer = Buffer.alloc(1024 * 1024 + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const result = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (!result.bytesRead) break;
      bytes += result.bytesRead;
    }
    if (bytes > 1024 * 1024) throw new Error("Antigravity MCP configuration exceeds 1 MiB.");
    text = buffer.toString("utf8", 0, bytes);
  } finally { await handle.close(); }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("Antigravity global MCP configuration is invalid JSON."); }
  if (!object(value)) throw new Error("Antigravity global MCP configuration must be an object.");
  const entries = value.mcpServers ?? value;
  if (!object(entries)) throw new Error("Antigravity mcpServers must be an object.");
  if (Object.values(entries).some(entry => !object(entry))) throw new Error("Antigravity MCP server entries must be objects.");
  const servers = Object.fromEntries(Object.entries(entries).filter(([, entry]) => (entry as Record<string, unknown>).disabled !== true).map(([name, entry]) => {
    const native = entry as Record<string, unknown>;
    // Older ACP releases only recognize url and do not implement disabled.
    return [name, { ...native, ...(typeof native.serverUrl === "string" ? { url: native.serverUrl } : {}) }];
  }));
  const next = JSON.stringify({ mcpServers: servers }, null, 2) + "\n";
  // Larger snapshots would not be recognized as the bridge's on the next start.
  if (Buffer.byteLength(next) > 1024 * 1024) throw new Error("Antigravity MCP configuration exceeds 1 MiB once formatted for its T3 profile. Remove unused servers from ~/.gemini/config/mcp_config.json.");
  await fs.mkdir(path.dirname(file), { recursive: true });
  const snapshot = path.join(path.dirname(file), `.t3-user-mcp-${fingerprint(next)}.json`);
  if (owned === snapshot) return;
  let created = false;
  try { await fs.writeFile(snapshot, next, { mode: 0o600, flag: "wx" }); created = true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const info = await fs.lstat(snapshot);
    if (!info.isFile() || info.size > 1024 * 1024 || await fs.readFile(snapshot, "utf8") !== next) throw conflict(snapshot);
  }
  const temporary = file + ".tmp." + randomBytes(8).toString("hex");
  let published = false, aside: string | null = null;
  try {
    await fs.symlink(path.basename(snapshot), temporary);
    await unchanged();
    if (existing && priorLink === null) {
      // Move the placeholder aside before checking it again, so a save that
      // lands meanwhile is reported instead of replaced.
      const moved = file + ".placeholder." + randomBytes(8).toString("hex");
      await fs.rename(file, moved);
      const info = await fs.lstat(moved);
      if (!info.isFile() || info.size !== 0 || info.ino !== existing.ino || info.dev !== existing.dev) {
        try { await fs.link(moved, file); } catch { throw conflict(moved); }
        await fs.unlink(moved);
        throw conflict(file);
      }
      aside = moved;
    }
    // Links are replaced atomically; anything else must not be overwritten.
    if (existing && priorLink !== null) await fs.rename(temporary, file);
    else await fs.link(temporary, file).catch((error: NodeJS.ErrnoException) => { if (error.code === "EEXIST") throw conflict(file); throw error; });
    published = true;
    if (owned) await fs.unlink(owned);
  } finally {
    await fs.rm(temporary, { force: true });
    if (aside) await fs.rm(aside, { force: true });
    // Another start may have published the same snapshot meanwhile.
    if (created && !published && await fs.readlink(file).catch(() => null) !== path.basename(snapshot)) await fs.rm(snapshot, { force: true });
  }
}
