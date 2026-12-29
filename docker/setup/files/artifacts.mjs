import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { inside, fail, FilesError } from './paths.mjs';
import { createReviews } from './reviews.mjs';
import { createMountService } from './mounts.mjs';
import { createThreadFacts } from './activity.mjs';
import { treeRevision, pinParent, identity, maybeStat, renameExclusive } from './entries.mjs';
import { discover as builds } from './artifact-builds.mjs';
import { discover as worktrees } from './artifact-worktrees.mjs';
import { discover as fixtures } from './artifact-fixtures.mjs';
import { discover as benchmarks } from './artifact-benchmarks.mjs';

import { discover as browser } from './artifact-browser.mjs';
import { discover as rust } from './artifact-rust.mjs';
import { discover as installer } from './artifact-installer.mjs';

const sources = { builds, worktrees, fixtures, benchmarks, browser, rust, installer };
const stale = () => fail('stale', 'The selection or its activity changed. Review the folders again.');
const invalid = () => fail('invalid', 'Choose valid folders and whole days from 0 to 3650.');
const worktreeRoot = (base, file) => path.join(base, ...path.relative(base, file).split(path.sep).slice(0, 2));

async function removeFolder(row) {
  const pin = await pinParent(row.path);
  const stage = path.join(path.dirname(pin.pinned), '.t3-clean-' + randomUUID());
  const keptAt = path.join(path.dirname(row.path), path.basename(stage));
  try {
    const before = await fs.lstat(pin.pinned, { bigint: true });
    if (pin.path !== row.path || identity(before) !== row.identity) stale();
    try {
      await renameExclusive(pin.pinned, stage);
      // Nothing can reach the old path now. Check for changes made after the last review.
      const moved = await fs.lstat(stage, { bigint: true });
      const renamed = new Map([[moved.dev + ':' + moved.ino, { from: before.ctimeNs, to: moved.ctimeNs }]]);
      if (identity(moved) !== row.identity || (await treeRevision(keptAt, { renamed })).revision !== row.treeRevision) stale();
    } catch (error) {
      // Put the folder back. If something has taken its name, say where the files are.
      try { if (await maybeStat(stage)) await renameExclusive(stage, pin.pinned); }
      catch { error.keptAt = keptAt; }
      throw error;
    }
    await fs.rm(stage, { recursive: true }).catch(error => { throw Object.assign(error, { keptAt }); });
  } finally { await pin.close(); }
}

export function createArtifactService({ stateDir, workspace, home = path.dirname(stateDir), tmp = os.tmpdir(), processes, t3,
  threads = createThreadFacts({ t3 }), mounts = createMountService(), now = Date.now }) {
  const roots = { tmp, workspace, home, stateDir, processes, worktrees: path.join(stateDir, 'worktrees') };
  const bases = {
    builds: tmp, fixtures: tmp, benchmarks: tmp, worktrees: roots.worktrees,
    browser: path.join(stateDir, 'userdata/server-browser/profiles'),
    rust: path.join(home, '.rustup/toolchains'),
    installer: path.join(home, '.local/share/t3-harness/launchers/opencode/.rustup'),
  };
  const reviews = createReviews({ now, max: 16 });
  let busy = false;

  async function inspect(candidate, days, snapshot, deadline) {
    const { path: file, kind } = candidate;
    const base = bases[kind];
    if (!inside(base, file) || file === base || await fs.realpath(file) !== file ||
        !snapshot.available || snapshot.mounts.some(m => inside(file, m.path)) ||
        !(await fs.lstat(file)).isDirectory()) stale();
    if (base === tmp && [stateDir,workspace].some(p => inside(file,p) || inside(p,file))) stale();
    let lastModified = 0;
    const links = new Map(), heads = new Set();
    const tree = await treeRevision(file, { timeoutMs: Math.max(1, deadline - Date.now()), onEntry({stat,relative}) {
      if (relative.endsWith('/.git') && !(kind === 'worktrees' && relative === '/.git' && stat.isFile())) stale();
      // A bare repository has no .git entry. Names arrive sorted, so HEAD comes before objects.
      if (relative.endsWith('/HEAD') && stat.isFile()) heads.add(path.dirname(relative));
      if (relative.endsWith('/objects') && stat.isDirectory() && heads.has(path.dirname(relative))) stale();
      if (stat.uid !== BigInt(process.getuid()) || !(stat.isFile() || stat.isDirectory() || stat.isSymbolicLink())) stale();
      lastModified = Math.max(lastModified, Number(stat.mtimeMs));
      if (!stat.isDirectory() && stat.nlink > 1n) {
        const key = stat.dev + ':' + stat.ino;
        const link = links.get(key) ?? { remaining: stat.nlink, bytes: Number(stat.blocks) * 512 };
        link.remaining--;
        links.set(key, link);
      }
    }});
    for (const link of links.values()) if (link.remaining) tree.bytes -= link.bytes;
    return { ...candidate, ...tree, treeRevision: tree.revision, sourceRevision: candidate.sourceRevision ?? candidate.revision ?? '',
      revision: [tree.revision, candidate.sourceRevision ?? candidate.revision].join(':'),
      lastModified, cutoff: now() - days * 86400000, wholeWorktree: kind === 'worktrees' && !!candidate.remove };
  }

  async function checkActivity(rows) {
    const [running, threadsHere] = await Promise.all([processes({includeOpenFiles:true}),
      rows.some(row => row.kind === 'worktrees') ? threads.fresh() : []]);
    for (const row of rows) {
      const work = row.kind === 'worktrees';
      const scope = work ? worktreeRoot(roots.worktrees, row.path) :
        row.kind === 'builds' ? path.dirname(row.path) : row.path;
      if (work) {
        if (!threadsHere) row.reason ||= 'Could not verify thread activity.';
        for (const thread of threadsHere ?? []) if (inside(scope, thread.root)) {
          if (thread.active || !thread.last) row.reason ||= 'A thread is running or its activity is unknown.';
          row.lastModified = Math.max(row.lastModified, thread.last ?? 0);
        }
      }
      if (!running.complete) row.reason ||= 'Could not verify process activity.';
      else if (running.processes.some(p => [p.cwd, p.executable, ...p.openFiles ?? []].some(f => f && inside(scope, f)))) {
        row.reason ||= 'A running process is using this folder.';
      }
      if (row.check && !row.reason) row.reason = await row.check(running);
      if (row.lastModified > row.cutoff) row.reason ||= 'More recent than the selected age.';
    }
  }

  async function scan(days, selected) {
    const snapshot = await mounts.snapshot(true), deadline = Date.now() + 45000;
    const rows = [];
    let partial = false;
    for (const [kind, age] of Object.entries(days)) {
      if (selected && !selected.some(r => r.kind === kind)) continue;
      const result = await sources[kind](roots);
      partial ||= !!result.partial;
      for (const candidate of result.items) {
        if (candidate.kind !== kind || (selected && !selected.some(r => r.path === candidate.path && r.kind === kind))) continue;
        if (rows.length >= 200 || Date.now() >= deadline) { partial = true; break; }
        try { rows.push(await inspect(candidate, age, snapshot, deadline)); }
        catch (error) {
          // One folder that can't be verified is kept. It must not stop every scheduled cleanup.
          if (error instanceof FilesError) rows.push({ ...candidate, bytes: 0, lastModified: now(), cutoff: 0,
            reason: candidate.reason || 'Could not verify everything in this folder.' });
          else partial = true;
        }
      }
    }
    await checkActivity(rows);
    return { rows, partial };
  }

  async function preview(input) {
    const { days } = input;
    if (Object.keys(input).length !== 1 || !days || typeof days !== 'object' || Array.isArray(days) ||
        !Object.keys(days).length || Object.entries(days).some(([k,v]) => !Object.hasOwn(sources,k) ||
          !Number.isInteger(v) || v < 0 || v > 3650)) invalid();
    const { rows, partial } = await scan(days);
    // A marked benchmark may itself contain a Cargo build. Offer the enclosing folder only.
    for (const row of rows) {
      if (rows.some(parent => parent !== row && !parent.reason && inside(parent.path,row.path))) {
        row.reason ||= 'Included in another folder in this review.';
      }
    }
    const items = rows.map(({path, kind, lastModified, bytes, reason, wholeWorktree, manualOnly}) =>
      ({id:randomUUID(), path, kind, lastModified, bytes, reason:reason || null, wholeWorktree, ...(manualOnly ? {manualOnly} : {})}));
    const allowed = new Map(items.flatMap((item,i) => item.reason ? [] : [[item.id, rows[i]]]));
    const { token, expiresAt } = reviews.issue('artifacts', {days, allowed});
    return { ok:true, token, expiresAt:Date.parse(expiresAt), items, partial };
  }

  async function clean(input) {
    const { ids, token } = input;
    if (Object.keys(input).length !== 2 || !Array.isArray(ids) || !ids.length || ids.length > 200 ||
        new Set(ids).size !== ids.length || typeof token !== 'string') invalid();
    const { days, allowed } = reviews.consume(token, 'artifacts');
    const selected = ids.map(id => allowed.get(id));
    if (selected.some(row => !row || selected.some(other => other && other !== row && inside(other.path,row.path)))) invalid();
    const { rows } = await scan(days, selected);
    if (rows.length !== selected.length || selected.some(old => !rows.some(row => !row.reason &&
        row.path === old.path && row.kind === old.kind && row.revision === old.revision &&
        row.wholeWorktree === old.wholeWorktree && !!row.manualOnly === !!old.manualOnly && row.lastModified === old.lastModified))) stale();
    let count = 0, removedBytes = 0;
    try {
      for (const row of rows) {
        if (rows.length > 1) {
          const fresh = await inspect(row, days[row.kind], await mounts.snapshot(true), Date.now()+20000);
          await checkActivity([fresh]);
          if (fresh.reason || fresh.revision !== row.revision || fresh.lastModified !== row.lastModified) stale();
        }
        if (row.remove) await row.remove(async () => {
          if ((await treeRevision(row.path)).revision !== row.treeRevision) stale();
        });
        else await removeFolder(row);
        count++;
        removedBytes += row.bytes;
      }
    } catch (error) {
      return {ok:false, count, removedBytes, error:`Cleanup stopped after ${count} completed folders. Review the remaining folders again.` +
        (error.keptAt ? ` Files that were not removed are in ${error.keptAt}.` : '')};
    }
    return {ok:true, count, removedBytes};
  }

  async function run(action, input) {
    if (busy) return {ok:false, code:'busy', error:'Another folder review or cleanup is running.'};
    busy = true;
    try {
      if (action === 'preview') return await preview(input);
      if (action === 'clean') return await clean(input);
      invalid();
    }
    catch (error) {
      if (error instanceof FilesError) return {ok:false, code:error.code === 'invalid' ? 'invalid-options' : 'stale-preview', error:error.message};
      return {ok:false, error:'Could not check these folders. Try reviewing them again.'};
    } finally { busy = false; }
  }
  return { run };
}
