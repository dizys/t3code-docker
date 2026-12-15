import path from "node:path";

export class MemoryFs {
  constructor(initial = {}) {
    this.files = new Map();
    this.links = new Map();
    this.dirs = new Set(["/"]);
    // Every write moves time on, so a rewritten file reads as changed.
    this.clock = 0;
    for (const [file, content] of Object.entries(initial)) this.seedFile(file, content);
  }

  seedFile(filePath, content, mode = 0o644) {
    this.files.set(filePath, { content: String(content), mode, mtimeMs: ++this.clock });
    const parent = path.dirname(filePath);
    if (parent && parent !== "/") this.dirs.add(parent);
  }

  async writeFile(filePath, data, options = {}) {
    const flag = typeof options === "object" ? options.flag : undefined;
    const mode = typeof options === "object" ? options.mode ?? 0o644 : 0o644;
    if (flag === "wx" && this.files.has(filePath)) {
      throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
    }
    this.seedFile(filePath, data, mode);
  }

  async readFile(filePath) {
    const entry = this.files.get(filePath);
    if (!entry) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" });
    return entry.content;
  }

  async readdir(dirPath) {
    const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
    const names = new Set();
    for (const key of [...this.files.keys(), ...this.dirs]) {
      if (key.startsWith(prefix)) {
        const rest = key.slice(prefix.length);
        if (rest && !rest.includes("/")) names.add(rest);
      }
    }
    if (!names.size && !this.dirs.has(dirPath)) {
      throw Object.assign(new Error(`ENOENT: ${dirPath}`), { code: "ENOENT" });
    }
    return [...names];
  }

  async mkdir(dirPath) {
    this.dirs.add(dirPath);
  }

  async rename(from, to) {
    const entry = this.files.get(from);
    if (!entry) throw Object.assign(new Error(`ENOENT: ${from}`), { code: "ENOENT" });
    this.files.set(to, entry);
    this.files.delete(from);
  }

  async symlink(target, linkPath) {
    if (this.files.has(linkPath) || this.links.has(linkPath)) {
      throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
    }
    this.links.set(linkPath, target);
  }

  async readlink(linkPath) {
    if (!this.links.has(linkPath)) throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
    return this.links.get(linkPath);
  }

  async realpath(target) {
    return target;
  }

  async link(from, to) {
    const entry = this.files.get(from);
    if (!entry) throw Object.assign(new Error(`ENOENT: ${from}`), { code: "ENOENT" });
    if (this.files.has(to)) throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
    this.files.set(to, { ...entry });
  }

  async unlink(filePath) {
    if (this.links.delete(filePath)) return;
    if (!this.files.delete(filePath)) {
      throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" });
    }
  }

  async rm(target) {
    this.files.delete(target);
    for (const key of [...this.files.keys()]) {
      if (key.startsWith(`${target}/`)) this.files.delete(key);
    }
  }

  async stat(target) {
    const entry = this.files.get(target);
    if (entry) return { isFile: () => true, isDirectory: () => false, mode: entry.mode, mtimeMs: entry.mtimeMs, size: entry.content.length };
    if (this.dirs.has(target)) return { isFile: () => false, isDirectory: () => true, mode: 0o755 };
    throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT" });
  }

  async exists(target) {
    return this.files.has(target) || this.dirs.has(target);
  }

  snapshot() {
    return JSON.stringify([...this.files.entries()].sort());
  }
}

export class RecordingFs extends MemoryFs {
  writtenTemps = [];

  async writeFile(file, data, options) {
    if (file.includes(".tmp.")) this.writtenTemps.push(file);
    return super.writeFile(file, data, options);
  }
}
