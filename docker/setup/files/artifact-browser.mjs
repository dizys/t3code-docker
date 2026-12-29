import { promises as fs } from 'node:fs';
import path from 'node:path';
import { inside } from './paths.mjs';

const unknown = 'Could not verify browser activity.';
const busy = 'The browser is running or its profile is in use.';
const locked = 'A browser launch or profile lock is present.';
const browser = /^(?:chrome|chromium|google-chrome|headless_shell|msedge|brave|t3-browser|preview-browser)(?:[-_].*)?$/i;

async function stat(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function directory(file) {
  const info = await stat(file);
  if (!info) return false;
  if (!info.isDirectory() || await fs.realpath(file) !== file) throw new Error('Unsafe browser directory');
  return true;
}

async function checkBrowser(root, profile, cache, running) {
  try {
    if (running?.complete !== true || !Array.isArray(running.processes)) return unknown;
    for (const { args, executable, cwd, openFiles = [] } of running.processes) {
      if (!Array.isArray(args) || !args.length) return unknown;
      if ([executable, args[0]].some(file => file && browser.test(path.basename(file))) ||
          args.some(arg => /^--user-data-dir(?:=|$)/.test(arg) || inside(profile, arg)) ||
          [cwd, executable, ...openFiles].some(file => file && inside(profile, file))) return busy;
    }
    if (!await directory(cache)) return unknown;
    const launchers = path.join(root, 'launchers');
    if (await directory(launchers)) {
      const dir = await fs.opendir(launchers);
      try { if (await dir.read()) return locked; }
      finally { await dir.close(); }
    }
    // Chromium's singleton markers can be dangling symlinks even during startup.
    for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile', 'launch.lock', '.launch.lock']) {
      if (await stat(path.join(profile, name))) return locked;
    }
    if (await stat(path.join(root, 'launch.lock')) || await stat(path.join(root, '.launch.lock'))) return locked;
    return null;
  } catch { return unknown; }
}

export async function discover({ stateDir, processes }) {
  const items = [];
  let partial = false;
  try {
    if (!stateDir || path.resolve(stateDir) !== stateDir || stateDir === '/') return { items, partial: true };
    const root = path.join(stateDir, 'userdata/server-browser');
    const profiles = path.join(root, 'profiles');
    for (const dir of [stateDir, path.dirname(root), root, profiles]) {
      if (!await directory(dir)) return { items, partial };
    }
    let count = 0;
    for await (const entry of await fs.opendir(profiles)) {
      if (++count > 256) { partial = true; break; }
      if (entry.isSymbolicLink() || entry.name.includes('\uFFFD')) { partial = true; continue; }
      if (!entry.isDirectory()) continue;
      const profile = path.join(profiles, entry.name);
      const base = path.join(profile, 'Default');
      try {
        if (!await directory(profile) || !await directory(base)) continue;
      } catch { partial = true; continue; }
      for (const name of ['Cache', 'Code Cache']) {
        const cache = path.join(base, name);
        try {
          if (await directory(cache)) {
            items.push({ kind: 'browser', path: cache, check: running => checkBrowser(root, profile, cache, running) });
          }
        } catch { partial = true; }
      }
    }
  } catch { partial = true; }
  if (items.length) {
    let running;
    try { running = await processes({ includeOpenFiles: true }); }
    catch { partial = true; }
    for (const item of items) {
      const reason = await item.check(running);
      if (reason) item.reason = reason;
    }
  }
  return { items, partial };
}
