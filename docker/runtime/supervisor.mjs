// Only this supervisor commits a downloaded runtime. The target reports
// prepared over T3's launcher protocol before it may accept commands.
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { refreshSetupBridge } from "./client-shell.mjs";
import { supervisorRecord } from "./supervision.mjs";
import { CHANNELS, exactVersion, databaseName, validScopes, validPatchRevision, runtimePaths, runtimeLauncherProtocol, readJson, writeJson, readSelection, selectedRuntime } from "./state.mjs";

const sqlite = /\.(?:sqlite3?|db)(?:-wal|-shm|-journal)?$/;
const exists = async (file) => { try { await fs.access(file); return true; } catch (error) { if (error.code === "ENOENT") return false; throw error; } };

export async function waitForFilesHold(file,{timeoutMs=10*60_000,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=Date.now,stopping=()=>false}={}) {
  const deadline=now()+timeoutMs;
  while(!stopping()&&await exists(file)&&now()<deadline)await sleep(500);
  if(await exists(file))await fs.rm(file,{force:true});
}

async function databaseFiles(root, relative = "") {
  let entries;
  try { entries = await fs.readdir(path.join(root, relative), { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const files = [];
  for (const entry of entries) {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...await databaseFiles(root, name));
    else if (sqlite.test(entry.name)) {
      if (!entry.isFile()) throw new Error("Cannot snapshot a database through a symbolic link.");
      files.push(name);
    }
  }
  return files;
}

async function syncFile(target) {
  await fs.chmod(target, 0o600);
  const file = await fs.open(target, "r");
  try { await file.sync(); } finally { await file.close(); }
  const directory = await fs.open(path.dirname(target), "r");
  try { await directory.sync(); } finally { await directory.close(); }
}

async function syncDirectory(dir) {
  const handle = await fs.open(dir, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function recoverSnapshot(paths) {
  if (!await exists(paths.backup) && await exists(`${paths.backup}.previous`)) {
    await fs.rename(`${paths.backup}.previous`, paths.backup);
    await syncDirectory(path.dirname(paths.backup));
  }
}

async function removeSnapshots(paths) {
  for (const file of [paths.backup, `${paths.backup}.previous`, `${paths.backup}.staging`]) {
    await fs.rm(file, { recursive: true, force: true });
  }
  await syncDirectory(path.dirname(paths.backup));
}

// A committed release must stay up through this window before its upgrade
// is finalized. An earlier exit restores the previous release instead of
// re-booting the crashing one on every container restart.
const COMMIT_HEALTH_MS = 60_000;

export async function snapshotDatabase(paths, id, { fromDatabase, targetDatabase } = {}) {
  await recoverSnapshot(paths);
  const existing = await readJson(path.join(paths.backup, "complete.json"));
  if (existing?.id === id) {
    await syncDirectory(path.dirname(paths.backup));
    await fs.rm(`${paths.backup}.previous`, { recursive: true, force: true });
    await syncDirectory(path.dirname(paths.backup));
    return;
  }
  const stage = `${paths.backup}.staging`;
  await fs.rm(stage, { recursive: true, force: true });
  await fs.mkdir(stage, { recursive: true, mode: 0o700 });
  const userdata = path.join(paths.home, "userdata");
  // SQLite's backup API includes committed WAL records in a consistent main
  // database. Sidecars can disappear when a last reader closes, and copying
  // the main file and WAL separately can capture different checkpoints.
  // Only the stores a release migration may rewrite are snapshotted. Thread
  // histories stay owned by their release; copying all of userdata would make
  // every update pay for user data the trial never touches.
  const migrating = new Set([fromDatabase, targetDatabase, "state.sqlite", "statev2.sqlite"].filter((name) => typeof name === "string"));
  const present = await databaseFiles(userdata);
  const files = present.filter((file) => /\.(?:sqlite3?|db)$/.test(file) && migrating.has(file));
  const { DatabaseSync, backup } = await import("node:sqlite");
  const directories = new Set([stage]);
  for (const file of files) {
    const target = path.join(stage, "files", file);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(path.join(userdata, file), { readOnly: true });
    try { await backup(source, target); } finally { source.close(); }
    await syncFile(target);
    for (let dir = path.dirname(target); dir !== stage; dir = path.dirname(dir)) directories.add(dir);
  }
  // Record every database observed, not just the copied ones, so a rollback
  // can tell pre-existing histories apart from files the trial introduced.
  await writeJson(path.join(stage, "complete.json"), { id, files, present });
  for (const dir of [...directories].sort((a, b) => b.length - a.length)) await syncDirectory(dir);
  // Keep the previous backup until the new one is in place: a crash between
  // rm and rename used to lose both copies.
  const previous = `${paths.backup}.previous`;
  // An earlier promotion may have failed its directory sync. Make the
  // canonical name durable before discarding any older generation.
  await syncDirectory(path.dirname(paths.backup));
  await fs.rm(previous, { recursive: true, force: true });
  try { await fs.rename(paths.backup, previous); } catch (error) { if (error.code !== "ENOENT") throw error; }
  await syncDirectory(path.dirname(paths.backup));
  try {
    await fs.rename(stage, paths.backup);
  } catch (error) {
    try { await recoverSnapshot(paths); } catch { /* retain the previous copy and original error */ }
    throw error;
  }
  // The new name must survive a power loss before the old snapshot goes.
  await syncDirectory(path.dirname(paths.backup));
  await fs.rm(previous, { recursive: true, force: true });
  await syncDirectory(path.dirname(paths.backup));
}

export async function restoreDatabase(paths, id) {
  await recoverSnapshot(paths);
  const backup = await readJson(path.join(paths.backup, "complete.json"));
  const names = (value) => Array.isArray(value) && value.every((file) => typeof file === "string" && !path.isAbsolute(file) && !file.split(path.sep).includes("..") && sqlite.test(file));
  if (backup?.id !== id || !names(backup.files) || (backup.present !== undefined && !names(backup.present))) {
    throw new Error("The upgrade's database snapshot is incomplete. Refusing to start against partially restored data.");
  }
  // Pre-existing databases stay owned by their release; only files the trial
  // introduced are removed. Snapshots that predate the observed list fall
  // back to keeping exactly what they copied.
  const userdata = path.join(paths.home, "userdata");
  await fs.mkdir(userdata, { recursive: true, mode: 0o700 });
  const wanted = new Set(backup.files);
  const isMain = (file) => /\.(?:sqlite3?|db)$/.test(file);
  const syncDir = async (dir) => {
    const handle = await fs.open(dir, "r");
    try { await handle.sync(); } finally { await handle.close(); }
  };
  const parents = new Set([userdata]);
  const changed = (file) => {
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      parents.add(dir);
      if (dir === userdata) break;
    }
  };
  const staged = [];
  try {
    // Finish every copy before touching live databases or their WALs. A
    // missing backup or a full disk must leave committed userdata intact.
    for (const file of backup.files) {
      const target = path.join(userdata, file);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const tmp = `${target}.restore`;
      staged.push([tmp, target]);
      await fs.rm(tmp, { force: true });
      await fs.copyFile(path.join(paths.backup, "files", file), tmp);
      await syncFile(tmp);
      changed(target);
    }
    // A replaced main must not pair with the trial's WAL. Leave sidecars of
    // trial-only databases alone until every wanted replacement is durable.
    for (const file of await databaseFiles(userdata)) {
      if (!isMain(file) && wanted.has(file.replace(/-(?:wal|shm|journal)$/, ""))) {
        const target = path.join(userdata, file);
        await fs.rm(target, { force: true });
        changed(target);
      }
    }
    for (const [tmp, target] of staged) await fs.rename(tmp, target);
    for (const dir of parents) await syncDir(dir);
  } catch (error) {
    for (const [tmp] of staged) await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  // Remove trial-only files after the replacements are durable. Older
  // snapshots can explicitly contain WALs, so retain every wanted file.
  const keep = new Set([...backup.files, ...(backup.present || [])]);
  for (const file of await databaseFiles(userdata)) {
    if (!keep.has(file)) {
      const target = path.join(userdata, file);
      await fs.rm(target, { force: true });
      changed(target);
    }
  }
  for (const dir of parents) await syncDir(dir);
}

export function validateRequest(request) {
  if (!request || typeof request.id !== "string" || !/^[0-9a-f-]{36}$/.test(request.id) || !exactVersion(request.version) || !exactVersion(request.fromVersion) || !CHANNELS.includes(request.channel)
    || request.previous?.schema !== 1 || !CHANNELS.includes(request.previous.channel) || (request.previous.version !== null && !exactVersion(request.previous.version))) {
    throw new Error("Invalid T3 Code upgrade request. Refusing to change the selected runtime.");
  }
  if ((request.fromDatabase !== undefined && !databaseName(request.fromDatabase)) || (request.targetDatabase !== undefined && !databaseName(request.targetDatabase))) throw new Error("Invalid upgrade database path.");
  if ((request.fromScopes !== undefined && !validScopes(request.fromScopes)) || (request.targetScopes !== undefined && !validScopes(request.targetScopes))) throw new Error("Invalid upgrade authentication capabilities.");
  if ((request.patchRevision !== undefined && !validPatchRevision(request.patchRevision)) || (request.previous.patchRevision !== undefined && !validPatchRevision(request.previous.patchRevision))) throw new Error("Invalid runtime integration patch.");
  return request;
}

// Upstream split these former broad permissions into explicit child grants.
// A new restricted credential must not gain its absent child permissions by
// being projected onto an older server's broad parent scope.
const legacyChildren = {
  "orchestration:read": ["filesystem:read", "diagnostics:read"],
  "orchestration:operate": ["settings:write", "providers:manage", "environment:maintain", "preview:operate", "source-control:write", "filesystem:write"],
  "terminal:operate": ["terminal:read"],
};
export function projectScopes(scopes, sourceScopes, targetScopes) {
  return scopes.filter((scope) => targetScopes.includes(scope) && !(legacyChildren[scope] || []).some((child) => sourceScopes.includes(child) && !targetScopes.includes(child) && !scopes.includes(child)));
}

/** Keep devices paired, and revocations effective, when upstream changes stores.
 * Only the two native auth tables are transferred; thread histories stay owned
 * by their release. A schema mismatch fails before the trial can start.
 */
export async function syncAuthentication(paths, request) {
  if (!request.fromDatabase || !request.targetDatabase || request.fromDatabase === request.targetDatabase) return;
  if (!databaseName(request.fromDatabase) || !databaseName(request.targetDatabase)) throw new Error("Invalid authentication database path.");
  const sourcePath = path.join(paths.home, "userdata", request.fromDatabase);
  const targetPath = path.join(paths.home, "userdata", request.targetDatabase);
  if (!await exists(targetPath)) return; // Upstream seeds a new store from the legacy database itself.
  const { DatabaseSync } = await import("node:sqlite");
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  const target = new DatabaseSync(targetPath);
  try {
    target.exec("BEGIN IMMEDIATE");
    for (const table of ["auth_sessions", "auth_pairing_links"]) {
      const schema = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table)?.sql;
      if (!schema(source) || schema(source) !== schema(target)) throw new Error("These releases use incompatible device authentication formats. The previous version was kept.");
      const columns = source.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
      const quoted = columns.map((name) => '"' + name.replaceAll('"', '""') + '"').join(",");
      const rows = source.prepare(`SELECT ${quoted} FROM ${table}`).all();
      const identity = table === "auth_sessions" ? ["session_id", "subject", "issued_at", "method"] : ["id", "credential", "subject", "created_at", "method"];
      const key = identity[0];
      const existing = columns.includes("scopes") && columns.includes(key)
        ? new Map(target.prepare(`SELECT ${quoted} FROM ${table}`).all().map((row) => [row[key], row])) : new Map();
      target.exec(`DELETE FROM ${table}`);
      const insert = target.prepare(`INSERT INTO ${table} (${quoted}) VALUES (${columns.map(() => "?").join(",")})`);
      for (const row of rows) {
        if (columns.includes("scopes") && request.targetScopes && request.fromScopes) {
          let scopes = JSON.parse(row.scopes);
          let restoredGrant = false;
          if (!validScopes(scopes)) throw new Error("A device has invalid permissions. The channel switch was stopped.");
          const prior = existing.get(row[key]);
          if (prior && identity.every((field) => prior[field] === row[field])) {
            const original = JSON.parse(prior.scopes);
            if (!validScopes(original)) throw new Error("A retained device has invalid permissions.");
            const projected = projectScopes(original, request.targetScopes, request.fromScopes);
            // Restore only this identical credential's previously granted
            // target permissions after a round trip through an older release.
            // Source revocations/expiry still win; changed grants never expand.
            if (projected.length === scopes.length && projected.every((scope) => scopes.includes(scope))) { scopes = original; restoredGrant = true; }
          }
          let compatible = scopes.filter((scope) => request.targetScopes.includes(scope));
          if (!restoredGrant) {
            compatible = projectScopes(scopes, request.fromScopes, request.targetScopes);
            // Native signed credentials authorize their immutable claims, not
            // edited SQLite grants. If an older release can decode every claim
            // but would broaden a parent permission, refuse the switch.
            if (!row.revoked_at && scopes.every((scope) => request.targetScopes.includes(scope)) && compatible.length !== scopes.length) {
              throw new Error("A restricted device credential would gain broader permissions in this release. Revoke it before switching channels.");
            }
          }
          row.scopes = JSON.stringify(compatible);
        }
        insert.run(...columns.map((name) => row[name]));
      }
    }
    target.exec("COMMIT");
  } catch (error) { target.exec("ROLLBACK"); throw error; }
  finally { source.close(); target.close(); }
}

/** Bound nightly disk use, keeping the active and previous release plus each
 * channel's latest cached target. Never touch staging or unrecognized trees.
 * Without the channel index there is nothing safe to drop, so keep everything. */
export async function pruneRuntimes(paths, request) {
  const releases = await readJson(paths.releases);
  if (!releases) return;
  const keep = new Set([request.version, request.previous?.version, ...CHANNELS.map((channel) => releases?.channels?.[channel]?.version)]);
  for (const entry of await fs.readdir(paths.versions, { withFileTypes: true })) {
    if (!entry.isDirectory() || !exactVersion(entry.name)) continue;
    const dir = path.join(paths.versions, entry.name);
    const patches = await fs.readdir(path.join(dir, "patches"), { withFileTypes: true }).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
    const recognized = (await readJson(path.join(dir, ".installed.json")))?.version === entry.name;
    let patched = false;
    for (const patch of patches) {
      if (!patch.isDirectory() || !validPatchRevision(patch.name)) continue;
      const target = path.join(dir, "patches", patch.name), installed = await readJson(path.join(target, ".installed.json"));
      if (installed?.version !== entry.name || installed.patchRevision !== patch.name) continue;
      patched = true;
      const retained = [request, request.previous, ...CHANNELS.map((channel) => releases?.channels?.[channel])].some((release) => release?.version === entry.name && release.patchRevision === patch.name);
      if (keep.has(entry.name) && !retained) await fs.rm(target, { recursive: true, force: true });
    }
    if (!keep.has(entry.name) && (recognized || patched)) await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function finalizeCommit(paths, request) {
  // Persist the healthy decision before deleting its rollback data. Recovery
  // must finish cleanup, not try to restore a snapshot already removed.
  await writeJson(paths.request, { ...request, phase: "finalizing" });
  await removeSnapshots(paths);
  await pruneRuntimes(paths, request).catch((error) => console.error(`[t3code] could not trim cached releases: ${error.message}`));
  await writeJson(paths.operation, { ...request, previous: undefined, phase: "succeeded", finishedAt: Date.now() });
  // Keep the request as the cross-process mutex until every cleanup and
  // terminal write finishes. A second operator cannot overwrite it early.
  await fs.rm(paths.request, { force: true });
  console.error(`[t3code] upgraded to ${request.version} (${request.channel})`);
}

export async function rollbackCommit(paths, request, error) {
  // The committed release exited before proving it can serve. Restore the
  // previous selection and database instead of re-booting the bad binary.
  await writeJson(paths.selection, request.previous);
  await restoreDatabase(paths, request.id);
  await finishRollback(paths, { ...request, phase: "rolled-back", rollbackError: error });
}

async function finishRollback(paths, request) {
  // Restoration is durable before its snapshot is discarded. Retain the
  // request mutex until the terminal receipt and cleanup both finish.
  await writeJson(paths.request, request);
  const error = request.rollbackError;
  await writeJson(paths.operation, { ...request, previous: undefined, phase: "rolled-back", error: `${error} The previous version and database were restored.`, finishedAt: Date.now() });
  await removeSnapshots(paths);
  await fs.rm(paths.request, { force: true });
  console.error(`[t3code] upgrade rolled back: ${error}`);
}

export async function recoverUpdate(paths) {
  const pending = await readJson(paths.request);
  if (!pending) return;
  const request = validateRequest(pending);
  const selection = await readSelection(paths);
  if (request.phase === "finalizing") {
    if (selection.updateId !== request.id || selection.version !== request.version || selection.channel !== request.channel || selection.patchRevision !== request.patchRevision) throw new Error("The healthy upgrade no longer matches T3 Code's saved selection.");
    await finalizeCommit(paths, request);
    return;
  }
  if (request.phase === "rolled-back") {
    if (selection.version !== request.previous.version || selection.channel !== request.previous.channel || selection.patchRevision !== request.previous.patchRevision) throw new Error("The restored upgrade no longer matches T3 Code's saved selection.");
    await finishRollback(paths, request);
    return;
  }
  if (request.phase === "committed") {
    // The selection was committed but the release never survived its health
    // window; the container restarted first. Restore the previous release
    // instead of re-booting a version that may crash on every start.
    await rollbackCommit(paths, request, "The new T3 Code version did not stay up.");
    return;
  }
  if (selection.updateId === request.id && selection.version === request.version && selection.patchRevision === request.patchRevision) {
    await writeJson(paths.operation, { ...request, previous: undefined, phase: "succeeded", finishedAt: Date.now() });
  } else {
    if (selection.version !== request.previous.version || selection.channel !== request.previous.channel || selection.patchRevision !== request.previous.patchRevision) {
      // A committed selection naming this request must still match it.
      if (selection.updateId === request.id) throw new Error("The pending upgrade does not match T3 Code's saved selection.");
      // Otherwise the selection was never committed for this request: the
      // image was downgraded or the selection was hand-fixed after the
      // request was written. Discard the stale request and boot the saved
      // selection instead of throwing on every restart.
      await recoverSnapshot(paths);
      await writeJson(paths.operation, { ...request, previous: undefined, phase: "interrupted", error: "A stale upgrade request did not match T3 Code's saved selection and was discarded.", finishedAt: Date.now() });
      await fs.rm(paths.request, { force: true });
      return;
    }
    if (["starting", "restoring"].includes(request.phase)) {
      await writeJson(paths.request, { ...request, phase: "restoring" });
      await restoreDatabase(paths, request.id);
    }
    await writeJson(paths.operation, { ...request, previous: undefined, phase: "interrupted", error: "An interrupted upgrade was recovered. The previous T3 Code version and data were kept.", finishedAt: Date.now() });
  }
  await fs.rm(paths.request, { force: true });
  await removeSnapshots(paths);
}

export async function runSupervisor(args, { env = process.env, preparedTimeoutMs = 120_000, authenticationTimeoutMs = 120_000, bundledLauncherProtocol, commitHealthMs = COMMIT_HEALTH_MS, restartTimeoutMs = 60_000 } = {}) {
  const paths = runtimePaths(env);
  await fs.mkdir(paths.run, { recursive: true, mode: 0o700 });
  const pidFile = path.join(paths.run, "t3.pid");
  const restartFile = path.join(paths.run, "restart");
  await fs.rm(restartFile, { force: true });
  await fs.rm(path.join(paths.run, "hold"), { force: true });
  await recoverUpdate(paths);
  await writeJson(path.join(paths.run, "supervisor.json"), supervisorRecord());
  let child = null;
  let launching = null;
  let stopping = false;
  const stop = () => { stopping = true; (child || launching)?.process.kill("SIGTERM"); };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, stop);
  // Setup only writes a request. The parent that owns the ChildProcess
  // handle sends SIGTERM, so a stale PID file can never signal a stranger.
  const restartTimer = setInterval(() => {
    const target = child || launching;
    if (!stopping && !target?.restartRequested && existsSync(restartFile) && target?.process.exitCode === null && target.process.signalCode === null) {
      target.restartRequested = true;
      target.process.kill("SIGTERM");
      // A child that finishes its own shutdown but never exits (a live agent
      // process can hold it open) would otherwise keep every client on the
      // "starting" page until the container restarts. Force it after a deadline.
      const deadline = setTimeout(() => {
        if (target.process.exitCode !== null || target.process.signalCode !== null) return;
        console.error(`[t3code] T3 Code did not exit within ${Math.ceil(restartTimeoutMs / 1000)} seconds of the restart request; stopping it`);
        target.process.kill("SIGKILL");
      }, restartTimeoutMs);
      target.done.then(() => clearTimeout(deadline));
    }
  }, 250);
  restartTimer.unref();

  const launch = async (runtime, update = null) => {
    if (stopping) throw new Error("The container is stopping.");
    // Source builds declare the exact tag's IPC contract. Retained artifacts
    // predate this metadata and speak protocol 3. Never guess a future protocol.
    const protocol = await runtimeLauncherProtocol(runtime.binary, runtime.bundled ? bundledLauncherProtocol : undefined);
    const bridge = env.T3_SETUP_BRIDGE || (await exists('/usr/local/share/t3-client/setup-bridge.js') ? '/usr/local/share/t3-client/setup-bridge.js' : null);
    await refreshSetupBridge(runtime, bridge);
    if (stopping) throw new Error("The container is stopping.");
    const process_ = spawn(runtime.binary, args, {
      env: { ...env,
        ...(env.T3_WORKSPACE && !env.T3CODE_PROJECTS_DIR?.trim() ? { T3CODE_PROJECTS_DIR: env.T3_WORKSPACE } : {}),
        T3_SERVICE_LAUNCHER_CONTEXT: JSON.stringify({ protocol, childVersion: runtime.version, ...(update ? { update } : {}) }) },
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
    const done = new Promise((resolve) => {
      process_.once("error", (error) => resolve({ code: 1, error }));
      process_.once("exit", (code, signal) => resolve({ code: code ?? (signal === "SIGTERM" ? 143 : 1), signal }));
    });
    // Attach the readiness listener before spawn can report prepared.
    let timer;
    const prepared = update ? new Promise((resolve, reject) => {
      process_.on("message", (message) => {
        if (message?.type !== "prepared") return;
        clearTimeout(timer);
        if (message.updateId !== update.id) reject(new Error("The new version acknowledged a different upgrade."));
        else resolve();
      });
      done.then(({ error }) => reject(error || new Error("The new T3 Code version exited before startup completed.")));
      timer = setTimeout(() => reject(new Error("The new T3 Code version did not become ready in time.")), preparedTimeoutMs);
    }).finally(() => clearTimeout(timer)) : null;
    prepared?.catch(() => {}); // A failed spawn may reject before launch returns.
    // A foreground/container install must be changed through Setup, never by
    // the upstream systemd installer writing an unrelated service selection.
    process_.on("message", (message) => {
      if (message?.type === "request-update" && process_.connected) process_.send({ type: "update-rejected", reason: "Update this container's T3 Code from Setup → Environment." }, () => {});
    });
    const target = { process: process_, done, prepared };
    launching = target;
    try {
      await new Promise((resolve, reject) => { process_.once("spawn", resolve); process_.once("error", reject); });
      await fs.writeFile(pidFile, `${process_.pid}\n`, { mode: 0o600 });
      if (stopping) await terminate(target);
    } catch (error) {
      // A PID-file failure is still a live trial: stop it before callers may
      // restore SQLite. Never lose the child just because launch cannot finish.
      await terminate(target);
      throw error;
    } finally { launching = null; }
    return target;
  };
  const terminate = async (target) => {
    if (!target) return;
    target.process.kill("SIGTERM");
    const timer = setTimeout(() => target.process.kill("SIGKILL"), 5000);
    try { await target.done; } finally { clearTimeout(timer); }
  };
  const trial = async () => {
    let request = validateRequest(await readJson(paths.request));
    let committed = false;
    let snapshot = false;
    const phase = async (name) => {
      request = { ...request, phase: name };
      await writeJson(paths.request, request);
      await writeJson(paths.operation, { ...request, previous: undefined });
    };
    try {
      await phase("snapshot");
      await snapshotDatabase(paths, request.id, request);
      snapshot = true;
      await phase("starting");
      await syncAuthentication(paths, request);
      const runtime = await selectedRuntime(paths, { version: request.version, patchRevision: request.patchRevision });
      if (request.targetDatabase) {
        // DDL equality does not guarantee that the release can decode its
        // scopes or client metadata. Its own CLI validates both copied tables
        // before a trial is allowed to activate. The first command may also
        // import the complete legacy history into the release's new database.
        for (const kind of ["session", "pairing"]) {
          try { await promisify(execFile)(runtime.binary, ["auth", kind, "list", "--json"], { env, timeout: authenticationTimeoutMs, maxBuffer: 8 * 1024 * 1024 }); }
          catch (error) {
            if (error.killed && error.code === null && error.signal === "SIGTERM") {
              throw new Error(`Preparing this release's database and validating device access timed out after ${Math.ceil(authenticationTimeoutMs / 1000)} seconds. The channel switch was stopped.`);
            }
            throw new Error("This release cannot read the paired devices or pairing links safely. The channel switch was stopped.");
          }
        }
      }
      child = await launch(runtime, { id: request.id, fromVersion: request.fromVersion, targetVersion: request.version, dbPath: path.join(paths.home, "userdata", request.targetDatabase || "statev2.sqlite"), status: "pending" });
      await child.prepared;
      if (stopping) return;
      // Persist the committed phase before activation: a crash past this
      // point must roll back on the next boot instead of re-booting a
      // release that never proved it can serve.
      await phase("committed");
      await writeJson(paths.selection, { schema: 1, channel: request.channel, version: request.version, ...(request.patchRevision ? { patchRevision: request.patchRevision } : {}), updateId: request.id });
      committed = true;
      await new Promise((resolve, reject) => child.process.send({ type: "committed", updateId: request.id }, (error) => error ? reject(error) : resolve()));
      // The request and snapshots stay until the serving loop sees the
      // child survive its health window (or rolls back an early exit).
    } catch (error) {
      if (stopping) return;
      if (committed) throw error; // The committed request rolls back on the next boot.
      await terminate(child);
      child = null;
      if (snapshot) { await phase("restoring"); await restoreDatabase(paths, request.id); }
      await fs.rm(paths.request, { force: true });
      await removeSnapshots(paths);
      await writeJson(paths.operation, { ...request, previous: undefined, phase: "rolled-back", error: `${error.message} The previous version and database were restored.`, finishedAt: Date.now() });
      console.error(`[t3code] upgrade rolled back: ${error.message}`);
    }
  };
  try {
    while (!stopping) {
      child ??= await launch(await selectedRuntime(paths));
      let result = null;
      const pending = !stopping && await readJson(paths.request);
      if (pending?.phase === "committed") {
        // The upgrade is committed but unproven. An early exit means the new
        // release cannot serve: restore the previous one instead of exiting
        // and re-booting the crashing version. Only a full health window
        // finalizes the upgrade and its cleanup.
        validateRequest(pending);
        let healthTimer;
        const settled = await Promise.race([child.done, new Promise((resolve) => { healthTimer = setTimeout(() => resolve(null), commitHealthMs); })]).finally(() => clearTimeout(healthTimer));
        if (settled) {
          result = settled;
          child = null;
          if (!stopping && !await exists(restartFile)) {
            await rollbackCommit(paths, pending, "The new T3 Code version exited before it stayed up.");
            continue;
          }
          if (!stopping) await finalizeCommit(paths, pending);
        } else if (!stopping) {
          await finalizeCommit(paths, pending);
        }
      }
      result ??= await child.done;
      child = null;
      if (stopping) return result.code;
      if (!await exists(restartFile)) return result.code;
      await fs.rm(restartFile, { force: true });
      await waitForFilesHold(path.join(paths.run,"hold"),{stopping:()=>stopping});
      if(stopping)return 143;
      if (await readJson(paths.request)) await trial();
      else console.error("[t3code] restarting T3 Code, as asked on the setup page");
    }
    return 143;
  } finally {
    clearInterval(restartTimer);
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.off(signal, stop);
    await terminate(child);
    await fs.rm(pidFile, { force: true });
    await fs.rm(path.join(paths.run, "supervisor.json"), { force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSupervisor(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(`[t3code] ${error.message}`); process.exitCode = 1; });
}
