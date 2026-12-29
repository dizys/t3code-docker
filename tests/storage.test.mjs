import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";
import { createStorageManager } from "../docker/harness/storage/manager.mjs";
import { checkCachePath, measureStorage, buildsOrInstallsRunning, detectCaches, processSnapshot } from "../docker/harness/storage/system.mjs";
import { pruneStaleFiles } from "../docker/harness/storage/stale.mjs";
import { DEFAULT_POLICY, GB, readPolicy, writeStorageJson } from "../docker/harness/storage/policy.mjs";
import { runStorageCli } from "../docker/harness/storage/cli.mjs";
import { cacheSafety, CACHE_IDS } from "../docker/harness/storage/caches.mjs";

const idle = async () => ({ complete: true, processes: [] });
async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "t3-storage-test-"));
  const home = path.join(root, "home"), workspace = path.join(root, "workspace");
  const go = path.join(home, ".cache/go-build"), npm = path.join(home, ".npm");
  const sentinels = [path.join(workspace, "source.txt"), path.join(home, ".t3/userdata/history.db"), path.join(home, ".t3/agents/credentials"), path.join(npm, "_npx/tool"), path.join(home, ".t3/backups/backup.db")];
  for (const file of [...sentinels, path.join(go, "aa/archive"), path.join(npm, "_cacache/content/package")]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, Buffer.alloc(8192, 65));
  }
  const calls = [];
  const env = { HOME: home, T3CODE_HOME: path.join(home, ".t3"), MISE_STATE_DIR: path.join(home, ".local/state/mise") };
  const base = { home, workspace, temporary: path.join(root, "tmp"), env, intervalMs: 0, refreshAfterCleanup: false,
    processes: idle, detectCaches: async () => ({ go: { path: go, executable: "/bin/go" }, npm: { path: npm, executable: "/bin/node", argsPrefix: ["/bin/npm"] } }),
    run: async (args, options) => {
      calls.push({ args, options });
      const target = args[0] === "/bin/go" ? go : path.join(npm, "_cacache");
      await fs.rm(target, { recursive: true, force: true });
      return { code: 0, stdout: "", stderr: "" };
    }, ...overrides };
  const manager = createStorageManager(base);
  t.after(async () => { manager.stop(); await fs.rm(root, { recursive: true, force: true }); });
  await manager.ready;
  return { manager, root, home, workspace, go, npm, env, calls, sentinels, base };
}

test("the environment configures inventory scans independently of maintenance", async (t) => {
  const f = await fixture(t);
  const intervals = t.mock.method(globalThis, "setInterval", () => ({ unref() {} }));
  const warn = t.mock.method(console, "warn", () => {});
  for (const [value, scan] of [
    [undefined, 3_600_000], ["10", 600_000], ["0", 0], ["35791", 2_147_460_000], ["35792", 3_600_000],
  ]) {
    const before = intervals.mock.callCount();
    const manager = createStorageManager({ ...f.base, intervalMs: undefined,
      env: { ...f.env, T3_STORAGE_SCAN_INTERVAL_MINUTES: value } });
    t.after(() => manager.stop());
    await manager.ready;
    assert.equal(manager.backgroundScansEnabled, scan > 0, value);
    assert.deepEqual(intervals.mock.calls.slice(before).map(({ arguments: args }) => args[1]), scan ? [scan, 60_000] : [60_000], value);
  }
  assert.equal(warn.mock.callCount(), 1, "an overflowing delay warns instead of scheduling a one-millisecond scan");
});

test("on-demand status checks current mounts without measuring folders", async (t) => {
  const f = await fixture(t);
  await writeStorageJson(path.join(f.home, ".t3/setup/storage-snapshot.json"), {
    schema: 1, home: f.home, workspace: f.workspace,
    facts: { at: 1, categories: [], volumeKind: "durable", volumeName: "old-home", stateKind: "durable" },
  }, fs);
  let mountinfo = `42 1 0:1 /var/lib/docker/volumes/new-home/_data ${f.home} rw - ext4 /dev/test rw\n`;
  let scans = 0;
  const manager = createStorageManager({ ...f.base, intervalMs: undefined,
    env: { ...f.env, T3_STORAGE_SCAN_INTERVAL_MINUTES: "0" },
    fs: { ...fs, readFile: (file, ...args) => file === "/proc/self/mountinfo" ? Promise.resolve(mountinfo) : fs.readFile(file, ...args) },
    measure: async () => { scans++; throw new Error("Unexpected inventory scan"); },
  });
  t.after(() => manager.stop());
  const current = await manager.status();
  assert.equal(current.volumeName, "new-home");
  assert.equal(current.stateVolumeName, "new-home");
  assert.equal(current.at, 1);
  mountinfo = "";
  const detached = await manager.status();
  assert.equal(detached.volumeKind, "none");
  assert.equal(detached.stateKind, "none");
  assert.equal(scans, 0, "status must not start an inventory scan");
});

test("allocated inventory is cached; polling never detects tools or traverses folders", async (t) => {
  const f = await fixture(t);
  let detections = 0, scans = 0;
  const manager = createStorageManager({ ...f.base, detectCaches: async (...args) => { detections++; return f.base.detectCaches(...args); }, measure: async (...args) => { scans++; return measureStorage(...args); } });
  t.after(() => manager.stop());
  const a = manager.refresh(), b = manager.refresh();
  assert.equal(a, b);
  await a;
  const before = scans;
  for (let i = 0; i < 5; i++) await manager.status();
  assert.equal(scans, before); assert.equal(detections, 1);
  assert.ok(manager.snapshot().cleanableBytes >= 16384);
  assert.equal(manager.snapshot().policy.automatic, false);
});

test("preview preserves every file; native cleanup clears only chosen caches and records effects", async (t) => {
  const f = await fixture(t);
  await f.manager.refresh();
  assert.ok((await f.manager.clean(["go", "npm"], { dryRun: true })).estimatedBytes > 0);
  assert.equal(f.calls.length, 0);
  const starts = [];
  const result = await f.manager.clean(["go", "npm"], { onStarted: (op) => starts.push(op) });
  assert.equal(result.ok, true); assert.ok(result.removedCacheBytes >= 16384); assert.equal(result.reclaimedBytes, null);
  assert.equal(starts.length, 1); assert.equal(starts[0].state, "running");
  assert.deepEqual(f.calls.map((c) => c.args), [["/bin/go", "clean", "-cache"], ["/bin/node", "/bin/npm", "cache", "clean", "--force", "--cache", f.npm]]);
  assert.equal(f.calls[0].options.env.GOCACHE, f.go);
  for (const file of f.sentinels) assert.equal((await fs.readFile(file)).length, 8192);
  assert.equal((await f.manager.status()).operation.state, "succeeded");
  assert.equal(f.manager.snapshot().cleanableBytes, 0);
});

test("untrusted cache IDs and running builds fail before any command or running job is recorded", async (t) => {
  const f = await fixture(t, { processes: async () => ({ complete: true, processes: [{ args: ["go", "build"], executable: "/bin/go" }] }) });
  for (const ids of [["all"], ["../../source"], ["go", "go"], [], "go"]) assert.equal((await f.manager.clean(ids)).code, "invalid-cache");
  assert.equal((await f.manager.clean(["go"])).code, "busy");
  assert.equal(f.calls.length, 0); assert.equal(f.manager.snapshot().operation, null);
});

test("unreadable process activity fails closed", async (t) => {
  const f = await fixture(t, { processes: async () => ({ complete: false, processes: [] }) });
  assert.equal((await f.manager.clean(["npm"])).code, "unavailable");
  assert.equal(f.calls.length, 0);
});

test("a process that is briefly private is read again; one that stays private still fails closed", async (t) => {
  const proc = await fs.mkdtemp(path.join(os.tmpdir(), "t3-proc-"));
  t.after(() => fs.rm(proc, { recursive: true, force: true }));
  for (const [pid, name] of [["41", "server"], ["42", "starting"]]) {
    await fs.mkdir(path.join(proc, pid, "fd"), { recursive: true });
    await fs.writeFile(path.join(proc, pid, "cmdline"), `${name}\0`);
    await fs.writeFile(path.join(proc, pid, "stat"), `${pid} (${name}) S 1 0`);
    await fs.symlink(`/workspace/${name}`, path.join(proc, pid, "cwd"));
    await fs.symlink(`/workspace/${name}/open.db`, path.join(proc, pid, "fd", "3"));
  }
  const denied = () => Promise.reject(Object.assign(new Error("private"), { code: "EACCES" }));
  const check = async (privateReads) => {
    const waits = [], reads = { 41: 0, 42: 0 };
    const guard = (name) => async (target, ...rest) => {
      const [pid, entry] = path.relative(proc, target).split(path.sep);
      if (name === "readlink" && entry === "cwd") reads[pid]++;
      if (pid === "42" && ["cwd", "fd"].includes(entry) && waits.length < privateReads) return denied();
      return fs[name](target, ...rest);
    };
    const io = { stat: fs.stat, readFile: fs.readFile, readdir: guard("readdir"), readlink: guard("readlink") };
    const result = await processSnapshot({ proc, io, includeOpenFiles: true, wait: async (ms) => { waits.push(ms); } });
    return { result, waits, reads };
  };
  const brief = await check(2);
  assert.equal(brief.result.complete, true);
  assert.deepEqual(brief.result.processes.map((row) => [row.pid, row.cwd, row.openFiles]), [
    [41, "/workspace/server", ["/workspace/server/open.db"]], [42, "/workspace/starting", ["/workspace/starting/open.db"]]]);
  assert.deepEqual(brief.reads, { 41: 1, 42: 3 }, "only the private process is read again");
  const lasting = await check(Infinity);
  assert.equal(lasting.result.complete, false);
  assert.equal(lasting.waits.length, 3, "the check gives up after a bounded wait");
  assert.deepEqual((await check(0)).waits, [], "a readable list never waits");
});

test("cleanup shares the cross-process install lock", async (t) => {
  let release, started;
  const wait = new Promise((resolve) => { release = resolve; });
  const began = new Promise((resolve) => { started = resolve; });
  const f = await fixture(t, { run: async () => { started(); await wait; return { code: 0 }; } });
  const second = createStorageManager(f.base); t.after(() => second.stop());
  const first = f.manager.clean(["go"]);
  await began;
  assert.equal((await second.clean(["npm"])).code, "busy");
  release(); assert.equal((await first).ok, true);
  assert.equal((await second.clean(["npm"])).ok, true);
});

test("linked cache ancestors, project caches, credentials, and custom external paths cannot be cleared", async (t) => {
  const f = await fixture(t);
  const guard = (target) => checkCachePath(target, { userHome: f.home, workspace: f.workspace, stateRoot: path.join(f.home, ".t3") });
  await fs.symlink(f.workspace, path.join(f.home, ".cache/linked"));
  for (const target of [path.join(f.home, ".cache/linked/new-cache"), f.workspace, path.join(f.home, ".t3/agents"), path.join(f.root, "outside"), "relative"]) assert.equal((await guard(target)).safe, false, target);
  assert.equal((await guard(path.join(f.home, ".cache/missing"))).safe, true);
});

test("a build that starts during measurement stops cleanup", async (t) => {
  let checks = 0;
  const f = await fixture(t, { processes: async () => ++checks === 1 ? idle() : ({ complete: true, processes: [{ args: ["go", "build"] }] }) });
  const result = await f.manager.clean(["go"]);
  assert.equal(result.ok, false); assert.equal(f.calls.length, 0);
  assert.equal(f.manager.snapshot().operation.state, "failed");
});

test("Go and Bun cache permissions exclude projects and installed tools", async (t) => {
  const f = await fixture(t);
  for (const relative of ["go", "go/src/project", "go/bin", ".bun", ".bun/bin"]) {
    const target = path.join(f.home, relative);
    await fs.mkdir(target, { recursive: true });
    const sentinel = path.join(target, "keep"); await fs.writeFile(sentinel, "project or tool");
    const manager = createStorageManager({ ...f.base, detectCaches: async () => ({ gomod: { path: target, executable: "/bin/go" } }) });
    t.after(() => manager.stop());
    assert.equal((await manager.clean(["gomod"])).code, "unavailable", relative);
    assert.equal(await fs.readFile(sentinel, "utf8"), "project or tool");
  }
  for (const relative of ["go/pkg/mod", ".bun/install/cache"]) {
    assert.equal((await checkCachePath(path.join(f.home, relative), { userHome: f.home, stateRoot: path.join(f.home, ".t3"), workspace: f.workspace })).safe, true);
  }
  assert.equal(f.calls.length, 0);
});

test("Bun discovery uses a disposable project and refuses an unreadable cache configuration", async (t) => {
  const f = await fixture(t), bin = path.join(f.root, "bin"), outside = path.join(f.root, "outside");
  await fs.mkdir(bin); await fs.writeFile(path.join(bin, "bun"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const env = { ...f.env, PATH: bin, BUN_INSTALL_CACHE_DIR: outside };
  let project;
  const detected = await detectCaches({ env, userHome: f.home, run: async (argv, options) => {
    if (argv[0] !== path.join(bin, "bun")) return { code: 1, stdout: "" };
    project = options.cwd;
    assert.notEqual(project, f.home);
    assert.equal(JSON.parse(await fs.readFile(path.join(project, "package.json"), "utf8")).private, true);
    return { code: 0, stdout: options.env.BUN_INSTALL_CACHE_DIR + "\n" };
  } });
  assert.equal(detected.bun.path, outside);
  await assert.rejects(fs.stat(project), { code: "ENOENT" });
  const manager = createStorageManager({ ...f.base, detectCaches: async () => detected });
  t.after(() => manager.stop());
  assert.equal((await manager.clean(["bun"])).code, "unavailable");
  assert.equal(f.calls.length, 0);
  const failed = await detectCaches({ env, userHome: f.home, run: async () => ({ code: 1, stdout: "" }) });
  assert.equal(failed.bun.executable, null);
  assert.match(failed.bun.unavailable, /settings could not be read/);
});

test("Bun cleanup pins the validated cache even if ambient configuration differs", async (t) => {
  const f = await fixture(t), target = path.join(f.home, ".bun/install/cache"), outside = path.join(f.root, "outside");
  for (const directory of [target, outside]) { await fs.mkdir(directory, { recursive: true }); await fs.writeFile(path.join(directory, "keep"), "cache data"); }
  const manager = createStorageManager({ ...f.base, env: { ...f.env, BUN_INSTALL_CACHE_DIR: outside },
    detectCaches: async () => ({ bun: { path: target, executable: "/bin/bun" } }),
    run: async (argv, options) => {
      assert.equal(options.env.BUN_INSTALL_CACHE_DIR, target);
      await fs.rm(options.env.BUN_INSTALL_CACHE_DIR, { recursive: true });
      return { code: 0, stdout: "" };
    } });
  t.after(() => manager.stop());
  assert.equal((await manager.clean(["bun"])).ok, true);
  assert.equal(await fs.readFile(path.join(outside, "keep"), "utf8"), "cache data");
});

test("failed or partial scans preserve the previous trustworthy inventory", async (t) => {
  let fail = false;
  const f = await fixture(t, { measure: async (...args) => { if (fail) throw new Error("scan timeout"); return measureStorage(...args); } });
  await f.manager.refresh(); const previous = f.manager.snapshot(); fail = true;
  await f.manager.refresh();
  assert.deepEqual(f.manager.snapshot().categories, previous.categories);
  assert.equal(f.manager.snapshot().at, previous.at);
  assert.match(f.manager.snapshot().error, /timeout/);
});

test("cleanup failure is durable; a partial result is never reported as all bytes reclaimed", async (t) => {
  let measures = 0;
  const f = await fixture(t, { measure: async (roots) => ({ sizes: { [roots[0]]: 1000 }, partial: ++measures === 2 }) });
  assert.equal((await f.manager.clean(["go"])).ok, false);
  const restarted = createStorageManager(f.base); t.after(() => restarted.stop());
  assert.equal((await restarted.status()).operation.state, "failed");
  assert.equal((await restarted.status()).operation.removedCacheBytes, 0);
  assert.equal((await restarted.status()).operation.reclaimedBytes, null);
});

test("interrupted jobs are recovered without clearing files", async (t) => {
  const f = await fixture(t);
  await writeStorageJson(path.join(f.home, ".t3/setup/storage-operation.json"), { id: "lost", state: "running", pid: 98765, startedAt: 1 });
  const restarted = createStorageManager({ ...f.base, isAlive: () => false }); t.after(() => restarted.stop());
  await restarted.ready;
  assert.equal(restarted.snapshot().operation.state, "interrupted");
  assert.equal((await restarted.status()).operation.state, "interrupted");
  assert.equal(f.calls.length, 0);
});

test("recent completions remain visible after a second client starts another operation", async (t) => {
  const f = await fixture(t);
  const first = await f.manager.clean(["go"]);
  const second = await f.manager.clean(["npm"]);
  assert.equal(second.operation.recent[0].id, first.operation.id);
  assert.equal(second.operation.recent[0].state, "succeeded");
});

test("CLI cleanup updates the console's cached cache sizes without a new scan", async (t) => {
  const f = await fixture(t);
  await f.manager.refresh();
  const cli = createStorageManager(f.base); t.after(() => cli.stop());
  assert.equal((await cli.clean(["go"])).ok, true);
  const status = await f.manager.status();
  assert.equal(status.categories.find((row) => row.id === "go").bytes, 0);
  assert.equal(status.operation.state, "succeeded");
});

test("preferences are private and atomic; corrupt preferences disable all automatic maintenance", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.manager.setPolicy({ automatic: "on" })).ok, false);
  assert.equal((await f.manager.setPolicy({ arbitrary: true })).ok, false);
  assert.equal((await f.manager.setPolicy({ goBudgetBytes: GB / 8 })).ok, false);
  assert.equal((await f.manager.setPolicy({ ...DEFAULT_POLICY, automatic: true })).ok, true);
  const file = f.manager.paths.policyFile;
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await fs.writeFile(file, "broken json");
  const prefs = await readPolicy(file);
  assert.equal(prefs.policy.automatic, false); assert.equal(prefs.policy.retainManagedVersions, false);
  assert.ok(prefs.error); assert.equal(await f.manager.maintain(), undefined);
});

test("opt-in budget maintenance waits for ten quiet minutes and stops for build activity", async (t) => {
  let clock = 1000, busy = false;
  const f = await fixture(t, { now: () => clock, processes: async () => busy ? ({ complete: true, processes: [{ args: ["go", "build"] }] }) : idle(),
    measure: async (roots) => ({ sizes: Object.fromEntries(roots.map((p) => [p, GB])), partial: false }) });
  await f.manager.refresh(); await f.manager.maintain(); assert.equal(f.calls.length, 0);
  await f.manager.setPolicy({ ...DEFAULT_POLICY, automatic: true, goBudgetBytes: GB / 4, npmBudgetBytes: GB / 4 });
  clock += 599999; await f.manager.maintain(); assert.equal(f.calls.length, 0);
  busy = true; clock++; await f.manager.maintain(); assert.deepEqual(f.calls.map(({ args }) => args[0]), ["/bin/node"]);
  busy = false; clock += 600000; await f.manager.maintain(); assert.equal(f.calls.length, 2);
  assert.equal(f.manager.snapshot().operation.automatic, true);
});

test("folders that cannot be read are named and hold back only the caches they touch", async (t) => {
  let clock = 1000, unreadable = null;
  const f = await fixture(t, { now: () => clock,
    measure: async (roots) => unreadable === "fail" ? Promise.reject(new Error("scan failed")) : ({ sizes: Object.fromEntries(roots.map((p) => [p, GB])),
      ...(roots.some((p) => p.endsWith("/home")) && unreadable ? { partial: true, ...(unreadable.length ? { unreadable } : {}) } : { partial: false }) }) });
  await f.manager.setPolicy({ ...DEFAULT_POLICY, automatic: true, goBudgetBytes: GB / 4, npmBudgetBytes: GB / 4 });
  const row = (id) => f.manager.snapshot().categories.find((item) => item.id === id);
  const idleRun = async () => { clock += 25 * 3_600_000; await f.manager.refresh(); clock += 11 * 60_000; await f.manager.maintain(); return f.calls.splice(0).map(({ args }) => args[0]); };

  unreadable = []; // Partial, and the scan cannot say what it missed.
  assert.deepEqual(await idleRun(), []);
  assert.match(f.manager.snapshot().error, /could not be read/); assert.equal(f.manager.snapshot().unreadable, null);

  const backup = path.join(f.home, ".t3/backups/update-v1");
  unreadable = [backup, path.join(f.go, "aa")];
  assert.deepEqual(await idleRun(), ["/bin/node"], "only the cache with a gap waits");
  assert.equal(f.manager.snapshot().error, null);
  assert.deepEqual(f.manager.snapshot().unreadable, { count: 2, folders: 2, groups: [
    { folder: f.go, count: 1, names: ["aa"] }, { folder: path.join(f.home, ".t3/backups"), count: 1, names: ["update-v1"] }] });
  assert.deepEqual(["go", "npm", "backups", "workspace", "other-home"].map((id) => Boolean(row(id).incomplete)), [true, false, true, false, false]);
  const lines = []; assert.equal(await runStorageCli(["status"], { create: () => f.manager, out: (line) => lines.push(line) }), 0);
  assert.match(lines.join("\n"), /Upgrade backups\s+at least 1\.0 GB/); assert.match(lines.join("\n"), /2 folders could not be read, .*\n(?:.*\n)*  .*backups\/\n    update-v1/);

  // A later scan that fails keeps the old sizes, which are no basis for cleanup.
  unreadable = "fail"; assert.deepEqual(await idleRun(), []); assert.match(f.manager.snapshot().error, /scan failed/);
  assert.equal(f.manager.snapshot().unreadable.count, 2);

  unreadable = [path.join(f.go, "aa")]; // Inside a managed cache, so already outside Other caches.
  await f.manager.refresh(); assert.equal(row("go").incomplete, true); assert.equal(row("other-caches").incomplete, undefined);
  unreadable = [path.join(f.home, ".cache")];
  await f.manager.refresh(); assert.equal(row("go").incomplete, true); assert.equal(row("other-caches").incomplete, true);

  unreadable = [path.join(f.home, "private")];
  await f.manager.refresh(); assert.equal(row("other-home").incomplete, true); assert.equal(row("backups").incomplete, undefined);
  // Thousands in one place never crowd out the others, and the payload stays small.
  unreadable = [...Array.from({ length: 3000 }, (_, i) => path.join(f.home, `private/folder-${i}`)),
    ...Array.from({ length: 30 }, (_, i) => path.join(f.home, `place-${String(i).padStart(2, "0")}/closed`))];
  await f.manager.refresh(); const many = f.manager.snapshot().unreadable;
  assert.deepEqual([many.count, many.folders, many.groups.length], [3030, 31, 20]);
  assert.deepEqual([many.groups[0].count, many.groups[0].names.length, many.groups[1].names], [3000, 12, ["closed"]]);
  assert.ok(JSON.stringify(many).length < 8192);
});

for (const reused of [false, true]) test(`maintenance heals a ${reused ? "recycled" : "dead"} PID without a status poll`, async (t) => {
  let clock = 1000;
  const f = await fixture(t, { now: () => clock, isAlive: (pid) => pid === process.pid || (reused && pid === 424242),
    startTimeOf: (pid) => pid === 424242 ? "new-start" : "self",
    measure: async (roots) => ({ sizes: Object.fromEntries(roots.map((p) => [p, GB])), partial: false }) });
  await f.manager.refresh();
  const operationFile = path.join(path.dirname(f.manager.paths.policyFile), "storage-operation.json");
  const stale = { id: "interrupted-cli", state: "running", pid: 424242, startTime: "old-start", startedAt: clock, completedIds: ["go"], remainingIds: ["npm"] };
  await writeStorageJson(operationFile, stale);
  await f.manager.maintain();
  assert.equal(f.manager.snapshot().operation.state, "interrupted");
  assert.equal(JSON.parse(await fs.readFile(operationFile, "utf8")).state, "interrupted");
  await f.manager.setPolicy({ ...DEFAULT_POLICY, automatic: true, goBudgetBytes: GB / 4, npmBudgetBytes: GB / 4 });
  clock += 11 * 60_000;
  await f.manager.maintain();
  assert.equal(f.calls.length, 2);
  // Each cache is its own operation, so the interrupted one follows the first.
  const healed = f.manager.snapshot().operation.recent[1];
  assert.equal(healed.id, stale.id); assert.equal(healed.state, "interrupted");
  assert.deepEqual(healed.remainingIds, ["npm"]);
});

test("maintenance imports a CLI completion before deciding whether caches exceed their budget", async (t) => {
  let clock = 1000;
  const f = await fixture(t, { now: () => clock,
    measure: async (roots) => ({ sizes: Object.fromEntries(roots.map((p) => [p, GB])), partial: false }) });
  await f.manager.refresh();
  await f.manager.setPolicy({ ...DEFAULT_POLICY, automatic: true, goBudgetBytes: GB / 4, npmBudgetBytes: GB / 4 });
  clock += 11 * 60_000;
  await writeStorageJson(path.join(path.dirname(f.manager.paths.policyFile), "storage-operation.json"), {
    id: "finished-cli", state: "succeeded", startedAt: clock - 100, finishedAt: clock, cacheResults: { go: 0, npm: 0 },
  });
  await f.manager.maintain();
  assert.equal(f.calls.length, 0);
  assert.equal(f.manager.snapshot().cleanableBytes, 0);
});

test("reconciliation re-reads under the cleanup lock and preserves a newer live CLI job", async (t) => {
  const f = await fixture(t, { isAlive: (pid) => pid === process.pid, startTimeOf: () => "self" });
  const file = path.join(path.dirname(f.manager.paths.policyFile), "storage-operation.json");
  const stale = { id: "old-cli", state: "running", pid: 424242, startedAt: 1000 };
  const newer = { id: "new-cli", state: "running", pid: process.pid, startTime: "self", startedAt: 2000 };
  let armed = false;
  const io = { ...fs, readFile: async (target, ...args) => {
    const text = await fs.readFile(target, ...args);
    if (armed && target === file) { armed = false; await writeStorageJson(file, newer); }
    return text;
  } };
  const manager = createStorageManager({ ...f.base, fs: io });
  t.after(() => manager.stop());
  await manager.ready;
  await writeStorageJson(file, stale);
  armed = true;
  await manager.maintain();
  assert.equal(manager.snapshot().operation.id, newer.id);
  assert.equal(manager.snapshot().operation.state, "running");
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), newer);
  assert.equal(f.calls.length, 0);
});

test("package commands executed through node and Go compiler processes block cleanup", () => {
  for (const args of [["npm install"], ["npm exec tool"], ["node", "/tools/npx-cli.js", "tool"], ["node", "/tools/npm-cli.js", "ci"], ["pnpm", "install"], ["yarn", "add", "foo"], ["bun", "install"], ["/go/pkg/tool/linux/compile", "-o", "obj"],
    ["uv", "pip", "install", "requests"], ["uv", "sync"], ["pip", "install", "x"], ["pip3", "download", "x"], ["cargo", "build"], ["cargo", "fetch"], ["rustc", "--crate-name", "x"],
    ["deno", "run", "main.ts"], ["mise", "install"], ["mise", "up"], ["bunx", "prettier"], ["go", "build", "./..."]]) assert.equal(buildsOrInstallsRunning({ complete: true, processes: [{ args }] }), true, args.join(" "));
  for (const args of [["npm run dev"], ["npm start"], ["node", "server.mjs"], ["mise", "ls"], ["mise", "cache", "path"], ["cargo", "--version"], ["uv", "--version"], ["git", "status"]]) assert.equal(buildsOrInstallsRunning({ complete: true, processes: [{ args }] }), false, args.join(" "));
});

test("uv, bun and mise caches clear through their own native commands", async (t) => {
  const f = await fixture(t);
  const targets = { uv: path.join(f.home, ".cache/uv"), bun: path.join(f.home, ".bun/install/cache"), mise: path.join(f.home, ".cache/mise") };
  for (const dir of Object.values(targets)) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "blob"), Buffer.alloc(8192, 7));
  }
  const seen = [];
  const manager = createStorageManager({ ...f.base,
    detectCaches: async () => Object.fromEntries(Object.entries(targets).map(([id, target]) => [id, { path: target, executable: `/bin/${id}` }])),
    run: async (args, options) => {
      seen.push({ args, cwd: options.cwd });
      const id = args[0] === "/bin/uv" ? "uv" : args[0] === "/bin/bun" ? "bun" : "mise";
      await fs.rm(targets[id], { recursive: true, force: true });
      return { code: 0, stdout: "", stderr: "" };
    } });
  t.after(() => manager.stop());
  await manager.refresh();
  const preview = await manager.clean(["uv", "bun", "mise"], { dryRun: true });
  assert.equal(preview.ok, true); assert.ok(preview.estimatedBytes >= 3 * 8192);
  const result = await manager.clean(["uv", "bun", "mise"]);
  assert.equal(result.ok, true); assert.ok(result.removedCacheBytes >= 3 * 8192); assert.equal(result.reclaimedBytes, null);
  assert.deepEqual(seen.map((call) => call.args), [["/bin/uv", "cache", "prune", "--cache-dir", targets.uv, "--no-config"], ["/bin/bun", "pm", "cache", "rm"], ["/bin/mise", "-y", "cache", "clear"]]);
  // Bun runs in a scratch project, never in the user's home or workspace.
  assert.ok(path.basename(seen[1].cwd).startsWith("t3-storage-") && !seen[1].cwd.startsWith(f.home));
  assert.ok(seen[1].cwd.startsWith(f.base.temporary));
  await assert.rejects(fs.stat(seen[1].cwd), { code: "ENOENT" });
  for (const file of f.sentinels) assert.equal((await fs.readFile(file)).length, 8192);
});

test("a cache whose tool is missing is reported, not cleaned", async (t) => {
  const f = await fixture(t);
  const manager = createStorageManager({ ...f.base,
    detectCaches: async () => ({ deno: { path: path.join(f.home, ".cache/deno"), executable: null, unavailable: "Install Deno to clean this cache." } }) });
  t.after(() => manager.stop());
  await manager.refresh();
  assert.equal((await manager.clean(["deno"])).code, "unavailable");
  assert.equal((await manager.clean(["go"])).code, "unavailable");
  assert.equal(f.calls.length, 0);
});

test("new cache budgets validate like the existing ones", async (t) => {
  const f = await fixture(t);
  for (const key of ["uvBudgetBytes", "bunBudgetBytes", "miseBudgetBytes", "denoBudgetBytes", "gomodBudgetBytes"]) {
    assert.equal((await f.manager.setPolicy({ [key]: GB / 8 })).ok, false, key);
    assert.equal((await f.manager.setPolicy({ [key]: 501 * GB })).ok, false, key);
  }
  assert.equal((await f.manager.setPolicy({ ...DEFAULT_POLICY, uvBudgetBytes: 3 * GB, bunBudgetBytes: GB, miseBudgetBytes: 4 * GB, denoBudgetBytes: GB, gomodBudgetBytes: GB })).ok, true);
});

test("CLI clean all previews only cleanable caches and accepts new budget flags", async (t) => {
  const f = await fixture(t), out = [], err = [];
  const run = (args) => runStorageCli(args, { create: () => createStorageManager(f.base), out: (line) => out.push(line), err: (line) => err.push(line) });
  assert.equal(await run(["clean", "all", "--yes"]), 0); assert.equal(f.calls.length, 2);
  assert.equal(await run(["policy", "--uv-budget", "3", "--mise-budget", "oops"]), 2);
  assert.equal(await run(["policy", "--uv-budget", "3", "--bun-budget", "1.5", "--mise-budget", "4", "--deno-budget", "0.5", "--gomod-budget", "2"]), 0);
});

test("CLI defaults to previews, requires explicit apply, and rejects irrelevant flags", async (t) => {
  const f = await fixture(t), out = [], err = [];
  const run = (args) => runStorageCli(args, { create: () => createStorageManager(f.base), out: (line) => out.push(line), err: (line) => err.push(line) });
  assert.equal(await run(["clean", "all", "--json"]), 0); assert.equal(f.calls.length, 0);
  assert.equal(JSON.parse(out.pop()).dryRun, true);
  for (const args of [["status", "--yes"], ["policy", "--dry-run"], ["clean", "all", "--yes", "--dry-run"], ["policy", "--go-budget", "oops"], ["clean", "/tmp"]]) assert.equal(await run(args), 2);
  assert.equal(await run(["clean", "go", "--yes"]), 0); assert.equal(f.calls.length, 1);
});

test("cache ownership rejects aggregate roots, other tools and protected descendants", async (t) => {
  const f = await fixture(t);
  const context = { userHome: f.home, env: f.env, workspace: f.workspace, stateRoot: path.join(f.home, '.t3'), io: fs };
  for (const target of [path.join(f.home,'.npm'),path.join(f.home,'.cache'),path.join(f.home,'.cache/uv'),f.npm + '/_cacache']) {
    const detected = { gomod: { path: target, executable: '/bin/go' } };
    const guard = await cacheSafety('gomod',detected,context);
    assert.equal(guard.safe,false,target);
    const manager = createStorageManager({ ...f.base, detectCaches:async()=>detected });t.after(()=>manager.stop());
    assert.equal((await manager.clean(['gomod'])).ok,false,target);
  }
  const custom=path.join(f.home,'.cache/custom'),state=path.join(custom,'private-state');
  const guard=await cacheSafety('gomod',{gomod:{path:custom,executable:'/bin/go'}},{...context,stateRoot:state});
  assert.equal(guard.safe,false,'a parent of protected state is also protected');
  for(const file of f.sentinels)assert.equal((await fs.readFile(file)).length,8192);
  assert.equal(f.calls.length,0);
});

test("Bun shared stores and unreadable dependency checks are protected in preview and cleanup", async(t)=>{
  const f=await fixture(t),target=path.join(f.home,'.bun/install/cache'),store=path.join(target,'links/pkg/node_modules/dep');
  await fs.mkdir(store,{recursive:true});const sentinel=path.join(store,'index.js');await fs.writeFile(sentinel,'module.exports=42');
  const detected={bun:{path:target,executable:'/bin/bun'}};
  const manager=createStorageManager({...f.base,detectCaches:async()=>detected});t.after(()=>manager.stop());
  const plan=await manager.previewClean(['bun']);
  assert.equal(plan.caches[0].eligible,false);assert.equal(plan.caches[0].reason,'Shared dependencies kept');
  assert.equal((await manager.clean(['bun'])).code,'unavailable');
  assert.equal(await fs.readFile(sentinel,'utf8'),'module.exports=42');
  const io={...fs,readdir:async p=>{if(p.endsWith('/links'))throw Object.assign(new Error('unreadable'),{code:'EACCES'});return fs.readdir(p);}};
  const guarded=createStorageManager({...f.base,fs:io,detectCaches:async()=>detected});t.after(()=>guarded.stop());
  assert.equal((await guarded.previewClean(['bun'])).caches[0].reason,'Could not verify dependencies');
  assert.equal(f.calls.length,0);
});

test("mise cleanup pins cache, task and scratch state directories independently of ambient settings",async(t)=>{
  const f=await fixture(t),target=path.join(f.home,'.cache/mise'),outside=path.join(f.workspace,'task-cache');
  await fs.mkdir(target,{recursive:true});await fs.writeFile(path.join(target,'metadata'),'rebuildable');
  await fs.mkdir(outside,{recursive:true});await fs.writeFile(path.join(outside,'keep'),'project-owned');
  let observed;
  const manager=createStorageManager({...f.base,env:{...f.env,MISE_TASK_CACHE_DIR:outside},
    detectCaches:async()=>({mise:{path:target,executable:'/bin/mise'}}),run:async(argv,options)=>{
      observed=options.env;
      assert.equal(options.env.MISE_CACHE_DIR,target);
      assert.equal(options.env.MISE_TASK_CACHE_DIR,path.join(target,'task-artifacts'));
      assert.ok(options.env.MISE_STATE_DIR.startsWith(f.base.temporary + '/t3-storage-'));
      await fs.rm(target,{recursive:true});return {code:0};
    }});t.after(()=>manager.stop());
  assert.equal((await manager.clean(['mise'])).ok,true);
  assert.equal(await fs.readFile(path.join(outside,'keep'),'utf8'),'project-owned');
  assert.notEqual(observed.MISE_STATE_DIR,f.env.MISE_STATE_DIR);
});

test("cleanup consent is bounded, single-use, expiring and allows only reviewed eligible subsets",async(t)=>{
  const f=await fixture(t);let clock=Date.now();
  const manager=createStorageManager({...f.base,now:()=>clock});t.after(()=>manager.stop());
  const plan=await manager.previewClean(['go','npm']);
  assert.equal(f.calls.length,0);assert.ok(plan.caches.every(row=>row.eligible));
  assert.equal((await manager.clean(['uv'],{token:plan.token})).code,'stale-preview');
  assert.equal((await manager.clean(['npm'],{token:plan.token})).ok,true);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].args[0],'/bin/node');
  assert.equal((await manager.clean(['go'],{token:plan.token})).code,'stale-preview');
  const expired=await manager.previewClean(['go']);clock+=5*60*1000;
  assert.equal((await manager.clean(['go'],{token:expired.token})).code,'stale-preview');
  const first=await manager.previewClean(['go']);
  for(let i=0;i<16;i++)await manager.previewClean(['go']);
  assert.equal((await manager.clean(['go'],{token:first.token})).code,'stale-preview');
  assert.equal(f.calls.length,1);
});

test("a cache that moves or gains a shared store after consent cannot be removed",async(t)=>{
  const f=await fixture(t),original=f.go,moved=path.join(f.home,'.cache/go-custom');let target=original;
  await fs.mkdir(moved,{recursive:true});await fs.writeFile(path.join(moved,'archive'),'new data');
  const manager=createStorageManager({...f.base,detectCaches:async()=>({go:{path:target,executable:'/bin/go'}})});t.after(()=>manager.stop());
  const plan=await manager.previewClean(['go']);target=moved;
  assert.equal((await manager.clean(['go'],{token:plan.token})).code,'stale-preview');
  assert.equal(await fs.readFile(path.join(moved,'archive'),'utf8'),'new data');
  const bun=path.join(f.home,'.bun/install/cache');await fs.mkdir(bun,{recursive:true});await fs.writeFile(path.join(bun,'download'),'cache');
  const second=createStorageManager({...f.base,detectCaches:async()=>({bun:{path:bun,executable:'/bin/bun'}})});t.after(()=>second.stop());
  const reviewed=await second.previewClean(['bun']);assert.equal(reviewed.caches[0].eligible,true);
  await fs.mkdir(path.join(bun,'links/installed'),{recursive:true});
  assert.equal((await second.clean(['bun'],{token:reviewed.token})).code,'stale-preview');
  assert.equal(f.calls.length,0);
});

test("activity protects only related caches, including uv run, uvx and Bun application commands",async(t)=>{
  for(const args of [['uv','run','--with','dep','script.py'],['uvx','tool'],['bun','run','dev'],['bun','main.ts','--help']]){
    const snapshot={complete:true,processes:[{args}]};
    assert.equal(buildsOrInstallsRunning(snapshot),true,args.join(' '));
    assert.equal(buildsOrInstallsRunning(snapshot,['npm']),false,args.join(' '));
  }
  const f=await fixture(t,{processes:async()=>({complete:true,processes:[{args:['deno','run','server.ts']}]})});
  const plan=await f.manager.previewClean(['go','npm']);assert.ok(plan.caches.every(row=>row.eligible));
  assert.equal((await f.manager.clean(['go'],{token:plan.token})).ok,true,'an unrelated long-running Deno server does not dead-end cleanup');
});

test("partial cleanup records completed and remaining caches for a fresh, scoped retry",async(t)=>{
  const f=await fixture(t);let calls=0;
  const manager=createStorageManager({...f.base,run:async(args,options)=>{
    calls++;if(calls===2)return {code:1};return f.base.run(args,options);
  }});t.after(()=>manager.stop());
  const plan=await manager.previewClean(['go','npm']);
  assert.equal((await manager.clean(['go','npm'],{token:plan.token})).ok,false);
  const op=(await manager.status()).operation;
  assert.deepEqual(op.completedIds,['go']);assert.deepEqual(op.remainingIds,['npm']);assert.ok(op.removedCacheBytes>0);
  assert.equal(op.reclaimedBytes,null,'cache bytes are not misrepresented as recovered disk blocks');
  const retry=await manager.previewClean(op.remainingIds);
  assert.equal((await manager.clean(['npm'],{token:retry.token})).ok,true);
  assert.equal(calls,3);
});

test("preference migration preserves original automatic scope and rejects concurrent stale saves",async(t)=>{
  const f=await fixture(t),file=path.join(f.home,'.t3/setup/storage-policy.json');
  await writeStorageJson(file,{schema:1,automatic:true,retainManagedVersions:true,goBudgetBytes:GB,npmBudgetBytes:GB});
  const legacy=await readPolicy(file);assert.deepEqual(legacy.policy.automaticCaches,['go','npm']);
  assert.equal(legacy.policy.uvBudgetBytes,2*GB);
  const fresh=await readPolicy(path.join(f.root,'missing-policy'));assert.deepEqual(fresh.policy.automaticCaches,CACHE_IDS);
  assert.equal((await f.manager.setPolicy({...DEFAULT_POLICY,automatic:true,automaticCaches:[]})).ok,false);
  for(const automaticCaches of [['uv','uv'],['unknown'],'uv'])assert.equal((await f.manager.setPolicy({automaticCaches})).ok,false);
  const current=await f.manager.status(),second=createStorageManager(f.base);t.after(()=>second.stop());
  const results=await Promise.all([
    f.manager.setPolicy({...current.policy,uvBudgetBytes:3*GB},{expectedRevision:current.policyRevision}),
    second.setPolicy({...current.policy,uvBudgetBytes:4*GB},{expectedRevision:current.policyRevision}),
  ]);
  assert.equal(results.filter(r=>r.ok).length,1,'only one concurrent write owns the revision');
  const failed=results.find(r=>!r.ok);assert.ok(['busy','stale-policy'].includes(failed.code));
});

test("unchanged caches are not repeatedly pruned by background maintenance",async(t)=>{
  const f=await fixture(t);let clock=Date.now(),runs=0;
  const uv=path.join(f.home,'.cache/uv');await fs.mkdir(uv,{recursive:true});await fs.writeFile(path.join(uv,'blob'),'cache');
  const manager=createStorageManager({...f.base,now:()=>clock,detectCaches:async()=>({uv:{path:uv,executable:'/bin/uv'}}),
    measure:async roots=>({partial:false,sizes:Object.fromEntries(roots.map(root=>[root,root===uv?3*GB:0]))}),
    run:async()=>{runs++;return {code:0};}});t.after(()=>manager.stop());
  assert.equal((await manager.setPolicy({...DEFAULT_POLICY,automatic:true,automaticCaches:['uv']})).ok,true);
  await manager.refresh();clock+=11*60*1000;await manager.maintain();assert.equal(runs,1);
  clock+=11*60*1000;await manager.maintain();assert.equal(runs,1,'native pruning can retain all entries without causing a repeated loop');
});

test("cleanup refreshes disk space without a full home traversal and replays cache results across restart",async(t)=>{
  const f=await fixture(t);let broadScans=0,diskReads=0;
  const manager=createStorageManager({...f.base,refreshAfterCleanup:true,
    diskUsage:async()=>{diskReads++;return {availableBytes:GB,totalBytes:2*GB,usedBytes:GB,usedPercent:50};},
    measure:async roots=>{if(roots.includes(f.home))broadScans++;return measureStorage(roots);}});t.after(()=>manager.stop());
  await manager.refresh();assert.equal(broadScans,1);
  assert.equal((await manager.clean(['go'])).ok,true);assert.equal((await manager.clean(['npm'])).ok,true);
  assert.equal(broadScans,1,'cache cleanup must not repeatedly traverse the whole home');assert.ok(diskReads>=3);
  const restarted=createStorageManager(f.base);t.after(()=>restarted.stop());
  const status=await restarted.status();
  assert.equal(status.categories.find(row=>row.id==='go').bytes,0);
  assert.equal(status.categories.find(row=>row.id==='npm').bytes,0);
});

test("one preview sizes every selected cache with a single measurement", async (t) => {
  const f = await fixture(t);
  const uv = path.join(f.home, ".cache/uv");
  await fs.mkdir(uv, { recursive: true });
  await fs.writeFile(path.join(uv, "blob"), Buffer.alloc(8192, 7));
  let measures = 0;
  const seen = [];
  const manager = createStorageManager({ ...f.base,
    detectCaches: async () => ({ ...(await f.base.detectCaches()), uv: { path: uv, executable: "/bin/uv" } }),
    measure: async (roots) => {
      measures++;
      seen.push([...roots]);
      return { sizes: Object.fromEntries(roots.map((root) => [root, 8192])), partial: false };
    } });
  t.after(() => manager.stop());
  const preview = await manager.previewClean(["go", "npm", "uv"]);
  assert.equal(measures, 1, `expected 1 measurement, got ${measures}`);
  assert.deepEqual(seen[0].sort(), [f.go, path.join(f.npm, "_cacache"), uv].sort());
  assert.ok(preview.caches.every((row) => row.eligible));
  assert.equal(preview.estimatedBytes, 3 * 8192);
});

test("automatic cleanup rechecks fresh sizes independently under the lock", async (t) => {
  let clock = 1000, direct = false;
  const f = await fixture(t, { now: () => clock, measure: async (roots) => ({
    sizes: Object.fromEntries(roots.map((p) => [p, direct && p.endsWith("go-build") ? 42 : GB])), partial: false,
  }) });
  await f.manager.setPolicy({ ...DEFAULT_POLICY, automatic: true, goBudgetBytes: GB / 4, npmBudgetBytes: GB / 4 });
  await f.manager.refresh();
  direct = true;
  clock += 600_000;
  await f.manager.maintain();
  assert.deepEqual(f.calls.map(({ args }) => args[0]), ["/bin/node"]);
  assert.deepEqual(f.manager.snapshot().operation.ids, ["npm"]);
});

test("a cache larger than its inventory row is cleaned once it stops growing", async (t) => {
  let clock = 1000, direct = GB;
  const f = await fixture(t, { now: () => clock, measure: async (roots) => ({
    sizes: Object.fromEntries(roots.map((p) => [p, p.endsWith("_cacache") ? direct : 42])), partial: false,
  }) });
  await f.manager.setPolicy({ ...DEFAULT_POLICY, automatic: true, npmBudgetBytes: GB / 4 });
  await f.manager.refresh();
  // Files hard-linked elsewhere are missing from the inventory row for good.
  direct = 2 * GB;
  clock += 600_000; await f.manager.maintain(); assert.equal(f.calls.length, 0);
  direct = 3 * GB;
  clock += 599_999; await f.manager.maintain();
  clock += 1; await f.manager.maintain(); assert.equal(f.calls.length, 0, "it is still growing");
  clock += 599_999; await f.manager.maintain(); assert.equal(f.calls.length, 0);
  clock += 1; await f.manager.maintain(); assert.deepEqual(f.calls.map(({ args }) => args[0]), ["/bin/node"]);
});

test("a cache already back under budget is not measured again every minute", async (t) => {
  let clock = 1000, direct = false, measured = 0;
  const f = await fixture(t, { now: () => clock, measure: async (roots) => {
    if (direct) measured++;
    return { sizes: Object.fromEntries(roots.map((p) => [p, direct ? 42 : GB])), partial: false };
  } });
  await f.manager.setPolicy({ ...DEFAULT_POLICY, automatic: true, goBudgetBytes: GB / 4, npmBudgetBytes: GB / 4 });
  await f.manager.refresh();
  direct = true;
  clock += 600_000;
  for (let minute = 0; minute < 10; minute++) { await f.manager.maintain(); clock += 60_000; }
  assert.equal(measured, 2, "once for each cache"); assert.equal(f.calls.length, 0);
});

test("automatic cleanup continues after one cache fails and stops once it is turned off", async (t) => {
  for (const outcome of ["fails", "turned off"]) {
    let clock = 1000;
    const calls = [];
    const f = await fixture(t, { now: () => clock, measure: async (roots) => ({ sizes: Object.fromEntries(roots.map((p) => [p, GB])), partial: false }), run: async (args) => {
      calls.push(args[0]);
      if (outcome === "turned off") await f.manager.setPolicy({ ...DEFAULT_POLICY, automatic: false });
      return { code: outcome === "fails" && args[0] === "/bin/go" ? 1 : 0, error: null, stdout: "" };
    } });
    await f.manager.setPolicy({ ...DEFAULT_POLICY, automatic: true, goBudgetBytes: GB / 4, npmBudgetBytes: GB / 4 });
    await f.manager.refresh();
    clock += 600_000;
    await f.manager.maintain();
    assert.deepEqual(calls, outcome === "fails" ? ["/bin/go", "/bin/node"] : ["/bin/go"], outcome);
  }
});

test("npx blocks npm cleanup while it downloads, not while its tool runs", () => {
  const npx = { pid: 10, parent: 1, args: ["npm exec @playwright/mcp"] };
  const running = (...processes) => buildsOrInstallsRunning({ complete: true, processes }, ["npm"]);
  assert.equal(running(npx), true);
  assert.equal(running(npx, { pid: 11, parent: 10, args: ["sh", "-c", "playwright-mcp"] }), false);
  assert.equal(running(npx, { pid: 11, parent: 10, args: ["npm install"] }), true);
  assert.equal(running(npx, { pid: 11, parent: 10, args: ["git", "clone", "https://example.invalid/tool.git"] }), true);
  assert.equal(running({ ...npx, args: ["npm x tool"] }), true);
});

test("the daily sweep keeps a workspace that is linked to the temporary folder", async (t) => {
  const f = await fixture(t), temporary = f.base.temporary, probe = path.join(temporary, "t3-storage-abcdef");
  await fs.mkdir(probe, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(probe, "package.json"), '{"private":true,"name":"t3-storage-cache"}\n');
  const link = path.join(f.home, "linked-workspace");
  await fs.symlink(temporary, link);
  const sweep = (workspace) => pruneStaleFiles({ userHome: f.home, temporary, workspace, stateRoot: path.join(f.home, ".t3"),
    snapshot: { complete: true, processes: [] }, cutoff: Date.now() + 60_000 });
  assert.equal(await sweep(link), 0);
  await fs.access(path.join(probe, "package.json"));
  assert.equal(await sweep(f.workspace), 1);
});

test("daily stale cleanup requires opt-in, a complete process check and exact disposable files", async (t) => {
  const day = 86_400_000;
  let clock = Date.now() + 10 * day, complete = false, checks = 0;
  const f = await fixture(t, { now: () => clock });
  const tmp = f.base.temporary;
  const compile = path.join(f.home, ".cache/t3code/compile-cache");
  const version = (v) => path.join(compile, v + "-x64-310b2ce3-" + process.getuid());
  const old = version("v20.1.2");
  const probe = (suffix) => path.join(tmp, "t3-storage-bun-" + suffix);
  const write = async (dir, name, body) => {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(dir, name), body);
  };
  const marker = '{"private":true}\n';
  const magic = Buffer.from("b2dbdf8a", "hex");
  for (const suffix of ["abcdef", "active", "custom", "recent", "extras"]) await write(probe(suffix), "package.json", marker);
  await write(probe("custom"), "package.json", "my project");
  await write(probe("extras"), "credentials", "keep");
  await fs.utimes(path.join(probe("recent"), "package.json"), new Date(clock), new Date(clock));
  await write(old, "1234abcd", magic);
  await write(old, "1234abce", "keep");
  await write(old, "1234abcf", magic);
  await fs.link(path.join(old, "1234abcf"), path.join(tmp, "shared"));
  await write(version(process.version), "1234abcd", magic);
  const runtime = version("v26.99.1");
  await write(runtime, "1234abcd", magic);
  const lastUse = new Date(clock - 9 * day);
  await fs.utimes(path.join(runtime, "1234abcd"), lastUse, lastUse);

  await write(f.workspace, "1234abcd", magic);
  await fs.symlink(f.workspace, version("v18.1.2"));
  await fs.symlink(path.join(f.workspace, "1234abcd"), path.join(old, "deadbeef"));
  const intervals = t.mock.method(globalThis, "setInterval", () => ({ unref() {} }));
  const manager = createStorageManager({ ...f.base, intervalMs: undefined,
    env: { ...f.env, T3_STORAGE_STALE_DAYS: "7", T3_STORAGE_SCAN_INTERVAL_MINUTES: "0" },
    processes: async ({ includeOpenFiles } = {}) => {
      assert.equal(includeOpenFiles, true);
      checks++;
      return { complete, processes: [{ args: ["node"], openFiles: [path.join(probe("active"), "package.json")] }] };
    } });
  t.after(() => manager.stop());
  const [tick, delay] = intervals.mock.calls[0].arguments;
  assert.equal(delay, 60_000);
  await manager.refresh();
  clock += 600_000;
  await tick();
  assert.equal(checks, 0);
  await manager.setPolicy({ ...DEFAULT_POLICY, automatic: true });
  await tick();
  assert.equal(checks, 1);
  await fs.access(probe("abcdef"));
  complete = true;
  clock += 3_600_000;
  if (process.getuid() === 0) await tick();
  else {
    await write(probe("denied"), "package.json", marker);
    await fs.chmod(probe("denied"), 0o000);
    try { await tick(); }
    finally { await fs.chmod(probe("denied"), 0o700); }
    await fs.access(path.join(probe("denied"), "package.json"));
  }
  await assert.rejects(fs.access(probe("abcdef")), { code: "ENOENT" });
  await assert.rejects(fs.access(path.join(old, "1234abcd")), { code: "ENOENT" });
  for (const suffix of ["active", "custom", "recent", "extras"]) await fs.access(path.join(probe(suffix), "package.json"));
  for (const file of ["1234abce", "1234abcf", "deadbeef"]) await fs.access(path.join(old, file));
  await fs.access(path.join(version(process.version), "1234abcd"));
  await fs.access(path.join(runtime, "1234abcd"));
  await fs.access(path.join(f.workspace, "1234abcd"));
  await write(probe("second"), "package.json", marker);
  clock += day - 1;
  await tick();
  assert.equal(checks, 2);
  await fs.access(probe("second"));
  clock++;
  await tick();
  assert.equal(checks, 3);
  await assert.rejects(fs.access(probe("second")), { code: "ENOENT" });
});
