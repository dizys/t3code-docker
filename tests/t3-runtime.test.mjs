import assert from "node:assert/strict";
import { accessSync, constants, promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { nativeRegistry } from "./fixtures/native-registry.mjs";
import { PATCH_REVISION, channelTag, compatibleChannelTag, distributionTag, manifestUrl } from "../docker/runtime/distribution-spec.mjs";
import { runtimePaths, writeJson, readJson, readSelection, selectedRuntime, releaseDirectory, exactVersion } from "../docker/runtime/state.mjs";
import { createRuntimeManager, packageRelease, installRelease, executableVersion } from "../docker/runtime/manager.mjs";
import { finalizeCommit, rollbackCommit, recoverUpdate, restoreDatabase, snapshotDatabase, syncAuthentication, pruneRuntimes, projectScopes } from "../docker/runtime/supervisor.mjs";

const NIGHTLY = "0.0.46-nightly.20261011.2980";
// The WAL writer child needs a real Node sqlite. `process.execPath` is the
// test runner, which is Bun under `bun test` (whose sqlite never leaves a
// WAL file behind). Prefer it when it is Node, else the image's runtime.
const nodeBinary = () => {
  if (path.basename(process.execPath) !== "bun") return process.execPath;
  const infra = "/usr/local/lib/t3-node-runtime/node";
  try { accessSync(infra, constants.X_OK); return infra; } catch { return "node"; }
};
const cleanups = new WeakMap();
async function world(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "t3-runtime-test-"));
  const stops = [];
  cleanups.set(t, stops);
  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  const env = { ...process.env, T3CODE_HOME: path.join(root, "home"), T3_RUN_DIR: path.join(root, "run"), T3_INFRA_BINARY: path.join(root, "bundled/t3") };
  const paths = runtimePaths(env);
  await fs.mkdir(path.dirname(paths.binary), { recursive: true });
  await writeJson(path.join(path.dirname(paths.binary), "package.json"), { version: "0.0.45" });
  await fs.mkdir(path.join(paths.home, "userdata"), { recursive: true });
  return { root, env, paths };
}
const waitFor = async (fn, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await fn()) return; await new Promise((resolve) => setTimeout(resolve, 20)); }
  throw new Error("Timed out waiting for runtime state");
};
const nightlyIndex = (url) => url.endsWith('/manifests/' + channelTag('nightly'));
const stableChecksum = (url) => url.endsWith('/manifests/' + channelTag('stable'));
const registry = nativeRegistry().fetcher;
async function seedDatabase(file, value) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE content (body TEXT)");
  db.prepare("INSERT INTO content VALUES (?)").run(value);
  db.close();
}
async function databaseContent(file) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT body FROM content").get().body; } finally { db.close(); }
}

async function databaseWithWal(t, file, value) {
  const writer = spawn(nodeBinary(), ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE IF NOT EXISTS content (body TEXT); DELETE FROM content");
    db.prepare("INSERT INTO content VALUES (?)").run(process.argv[2]);
    process.send("committed");
    setInterval(() => {}, 1000);
  `, file, value], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = new Promise((resolve) => writer.once("exit", resolve));
  const stop = async () => { writer.kill("SIGKILL"); await exited; };
  cleanups.get(t).push(stop);
  let committed = false;
  writer.on("message", (message) => { if (message === "committed") committed = true; });
  await waitFor(() => committed);
  return { stop };
}

test("the runtime channel advances across image patch revisions", async () => {
  const current = nativeRegistry();
  const patchRevision = "b".repeat(64);
  const nextVersion = "0.0.46-nightly.20261012.3000";
  const next = nativeRegistry({ stable: null, nightly: nextVersion, patchRevision });
  const shared = manifestUrl(compatibleChannelTag("nightly"));
  const local = manifestUrl(channelTag("nightly"));
  current.records.set(shared, next.records.get(local));
  for (const [url, text] of next.records) {
    if (url.includes("/manifests/sha256:")) current.records.set(url, text);
  }

  for (const arch of ["x64", "arm64"]) {
    const target = await packageRelease("nightly", { fetcher: current.fetcher, arch });
    assert.equal(target.version, nextVersion);
    assert.equal(target.patchRevision, patchRevision);
    assert.equal(target.compatibleFeed, true);
  }

  const index = JSON.parse(current.records.get(shared));
  index.annotations["io.t3code.runtime.patch"] = PATCH_REVISION;
  current.records.set(shared, JSON.stringify(index));
  await assert.rejects(packageRelease("nightly", { fetcher: current.fetcher }), /manifest has invalid integration metadata/);
  current.records.delete(shared);
  assert.equal((await packageRelease("nightly", { fetcher: current.fetcher })).version, NIGHTLY);
});

test("only stable and real nightly versions can select a runtime", () => {
  for (const version of ["0.0.45", NIGHTLY]) assert.equal(exactVersion(version), true);
  for (const version of ["latest", "nightly", "../0.0.45", "/tmp/t3", "0.0.46-preview.20261011.1", "0.0.46-nightly.x", "0.0.45\n"]) assert.equal(exactVersion(version), false, version);
});

test("both the stable and nightly CLI version banners are checked against the package", () => {
  assert.equal(executableVersion("0.0.45\n"), "0.0.45");
  assert.equal(executableVersion(`t3 v${NIGHTLY}\n`), NIGHTLY);
  assert.equal(executableVersion("another-program 0.0.45"), null);
});

test("invalid or incomplete persisted selections fail closed", async (t) => {
  const { paths } = await world(t);
  assert.equal((await selectedRuntime(paths)).bundled, true);
  await writeJson(paths.selection, { schema: 1, channel: "stable", version: "../../wrong" });
  await assert.rejects(readSelection(paths), /invalid/);
  await writeJson(paths.selection, { schema: 1, channel: "nightly", version: NIGHTLY });
  await assert.rejects(selectedRuntime(paths), /missing or incomplete/);
});

test("managed CLI resolution parks database commands during activation", async (t) => {
  const { env, paths } = await world(t);
  const execute = promisify(execFile);
  const resolve = () => execute(process.execPath, [new URL("../docker/runtime/resolve.mjs", import.meta.url).pathname], { env });
  await writeJson(paths.operation, { phase: "downloading" });
  assert.equal((await resolve()).stdout.trim(), paths.binary);
  await writeJson(paths.operation, { phase: "starting" });
  await assert.rejects(resolve(), /applying an update/);
  await writeJson(paths.operation, { phase: "succeeded" });
  assert.equal((await resolve()).stdout.trim(), paths.binary);
});

test("integrity failure never executes or publishes the download", async (t) => {
  const { paths } = await world(t);
  const pkg = await packageRelease("nightly", { fetcher: registry });
  pkg.size = Buffer.byteLength("corrupt archive");
  let runs = 0;
  await assert.rejects(installRelease(paths, pkg, { fetcher: async (url) => new Response(url.includes("/token?") ? JSON.stringify({ token: "fixture" }) : "corrupt archive"), run: async () => { runs += 1; } }), /integrity check/);
  assert.equal(runs, 0);
  assert.equal((await selectedRuntime(paths)).version, "0.0.45");
  assert.deepEqual(await fs.readdir(paths.versions), []);
});

test("two Setup instances cannot stage concurrent upgrades", async (t) => {
  const { env, paths } = await world(t);
  let releaseInstall;
  let installs = 0;
  const install = async () => { installs += 1; await new Promise((resolve) => { releaseInstall = resolve; }); throw new Error("download test ended"); };
  const options = { env, fetcher: registry, supervised: () => true, install };
  const first = createRuntimeManager(options);
  const second = createRuntimeManager(options);
  const answers = await Promise.all([first.update({ channel: "nightly", version: NIGHTLY }), second.update({ channel: "nightly", version: NIGHTLY })]);
  assert.deepEqual(answers.map((answer) => answer.http).sort(), [202, 409]);
  await waitFor(() => installs === 1);
  assert.equal((await second.status()).operation.phase, "checking");
  releaseInstall();
  await waitFor(async () => (await readJson(paths.operation))?.phase === "failed");
  assert.equal((await selectedRuntime(paths)).version, "0.0.45");
  assert.equal(await readJson(paths.request), null);
});

test("same-channel Update preserves newer installed releases", async (t) => {
  const { env, paths } = await world(t);
  await writeJson(path.join(path.dirname(paths.binary), "package.json"), { version: "0.0.50" });
  const manager = createRuntimeManager({ env, supervised: () => true, fetcher: registry });
  const answer = await manager.update({ channel: "stable", version: "0.0.45" });
  assert.equal(answer.http, 409);
  assert.match(answer.body.error, /will not downgrade/);
  assert.equal(await readJson(paths.operation), null);
});

test("a same-version integration uses the pinned native release even after its channel advances", async (t) => {
  const { env, paths } = await world(t);
  await fakeRuntime(paths, "0.0.45");
  await writeJson(path.join(paths.versions, "0.0.45/.installed.json"), { version: "0.0.45", database: "statev2.sqlite", scopes: ["orchestration:read"] });
  await writeJson(paths.selection, { schema: 1, channel: "stable", version: "0.0.45" });
  const feed = nativeRegistry({ stable: "0.0.50" }), pinned = nativeRegistry({ stable: "0.0.45" });
  for (const [url, text] of pinned.records) if (url !== manifestUrl(channelTag("stable"))) feed.records.set(url, text);
  let installed, restarted = false;
  const manager = createRuntimeManager({ env, fetcher: feed.fetcher, supervised: () => true, restart: async () => { restarted = true; },
    install: async (paths, release) => {
      installed = release;
      const directory = releaseDirectory(paths, release);
      await writeJson(path.join(directory, ".installed.json"), { version: release.version, patchRevision: release.patchRevision, database: "statev2.sqlite", scopes: ["orchestration:read"] });
      return directory;
    } });
  assert.equal((await manager.update({ channel: "stable", version: "0.0.45" })).http, 202);
  await waitFor(() => restarted);
  const request = await readJson(paths.request);
  assert.equal(installed.version, "0.0.45");
  assert.equal(request.version, "0.0.45");
  assert.equal(request.patchRevision, PATCH_REVISION);
  assert.equal(request.previous.version, "0.0.45");
  assert.ok(feed.calls.some(({ url }) => url === manifestUrl(distributionTag("0.0.45"))));
  assert.equal(feed.calls.some(({ url }) => url === manifestUrl(channelTag("stable"))), false);
  assert.equal((await selectedRuntime(paths)).patchRevision, null, "staging alone never changes the saved selection");
});

test("cached release checks remain available offline without selecting or installing", async (t) => {
  const { env, paths } = await world(t);
  await writeJson(paths.releases, { checkedAt: 1, channels: { stable: { version: "0.0.45" } } });
  const manager = createRuntimeManager({ env, fetcher: async () => { throw new Error("offline"); } });
  const checked = await manager.check();
  assert.match(checked.error, /offline/);
  assert.equal((await manager.status()).releases.stable.version, "0.0.45");
  assert.equal(await readJson(paths.selection), null);
});

test("an unavailable nightly tag does not block a fresh stable release check", async (t) => {
  const { env } = await world(t);
  const manager = createRuntimeManager({ env, fetcher: async (url) => nightlyIndex(url) ? new Response("missing", { status: 404 }) : registry(url) });
  const checked = await manager.check();
  assert.equal(checked.error, null);
  assert.match(checked.errors.nightly, /404/);
  assert.equal(checked.channels.stable.version, "0.0.45");
  assert.equal((await manager.status()).checkError, null);
});

test("a failed selected channel keeps its successful timestamp across restarts", async (t) => {
  const { env } = await world(t);
  let offline = false;
  const options = { env, fetcher: async (url) => {
    if (offline && stableChecksum(url)) throw new Error("stable offline");
    return registry(url);
  } };
  const manager = createRuntimeManager(options);
  await manager.check();
  const before = await manager.status();
  assert.ok(before.checkedAt);
  offline = true;
  const failed = await manager.check();
  assert.match(failed.error, /stable offline/, "Nightly success does not mask Stable failure");
  const after = await manager.status();
  assert.equal(after.checkedAt, before.checkedAt);
  assert.equal(after.releases.stable.version, before.releases.stable.version);
  assert.match(after.checkError, /stable offline/);
  const restarted = await createRuntimeManager(options).status();
  assert.equal(restarted.checkedAt, before.checkedAt);
  assert.match(restarted.checkError, /stable offline/);
  offline = false;
  assert.equal((await manager.check()).error, null);
  assert.equal((await manager.status()).checkError, null);
});

test("Stable success does not mask a failed selected Nightly channel", async (t) => {
  const { env, paths } = await world(t);
  await fakeRuntime(paths, NIGHTLY);
  await writeJson(paths.selection, { schema: 1, channel: "nightly", version: NIGHTLY });
  const manager = createRuntimeManager({ env, fetcher: async (url) => nightlyIndex(url) ? new Response("missing", { status: 404 }) : registry(url) });
  const result = await manager.check();
  assert.match(result.error, /404/);
  assert.equal(result.channels.stable.version, "0.0.45");
  const status = await manager.status();
  assert.equal(status.checkedAt, null);
  assert.match(status.checkError, /404/);
});

test("switching checks report the requested channel independently of the selected one", async (t) => {
  const { env } = await world(t);
  const calls = [];
  const manager = createRuntimeManager({ env, fetcher: async (url) => {
    calls.push(url);
    if (stableChecksum(url)) throw new Error('stable offline');
    return registry(url);
  } });
  const [stable, nightly] = await Promise.all([manager.check(), manager.check({ channel: 'nightly' })]);
  assert.match(stable.error, /stable offline/);
  assert.equal(nightly.error, null);
  assert.equal(nightly.channels.nightly.version, NIGHTLY);
  assert.equal(calls.filter(url => url.startsWith('https://ghcr.io/token?')).length, 1, 'concurrent channel checks share anonymous registry authentication');
  await assert.rejects(manager.check({ channel: 'preview' }), /Stable or Nightly/);
});

test("a frozen compatible feed reports a newer upstream release and retains its last success", async (t) => {
  const { env } = await world(t);
  let newer = false;
  const options = { env, fetcher: async (url, options) => {
    if (newer && url.endsWith('/releases/latest')) {
      return new Response(JSON.stringify({ tag_name: 'v0.0.47', draft: false, prerelease: false }));
    }
    if (newer && url.includes('/releases?per_page=')) {
      return new Response(JSON.stringify([{ tag_name: 'v0.0.47', draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z' }, { tag_name: 'v0.0.45', draft: false, prerelease: false }, { tag_name: `v${NIGHTLY}`, draft: false, prerelease: true }]));
    }
    return registry(url, options);
  } };
  const manager = createRuntimeManager(options);
  await manager.check();
  const before = await manager.status();
  newer = true;
  const checked = await manager.check();
  assert.equal(checked.error, null);
  assert.match(checked.warning, /Upstream T3 Code 0.0.47 is available/);
  const after = await manager.status();
  assert.equal(after.checkedAt, before.checkedAt);
  assert.equal(after.releases.stable.version, '0.0.45');
  assert.equal(after.checkError, null);
  assert.match(after.checkWarning, /Update the Docker image/);
  assert.equal(after.checkWarningKind, 'feed-behind');
  assert.equal((await createRuntimeManager(options).status()).checkWarning, after.checkWarning);
  assert.equal(after.releases.nightly.version, NIGHTLY);
  const nightly = await manager.check({ channel: 'nightly' });
  assert.equal(nightly.error, null);
  assert.equal(nightly.warning, null);
  newer = false;
  assert.equal((await manager.check()).warning, null);
  assert.equal((await manager.status()).checkWarning, null);
});

test("a compatible feed less than a day behind upstream is reported as up to date", async (t) => {
  const { env, paths } = await world(t);
  const HOUR = 60 * 60_000, clock = Date.parse('2026-12-13T12:00:00Z');
  const at = (hours) => new Date(clock - hours * HOUR).toISOString();
  const nightly = (version, hours) => ({ tag_name: `v${version}`, draft: false, prerelease: true, published_at: at(hours) });
  let upstream = [nightly('0.0.46-nightly.20261013.3000', 2), nightly('0.0.46-nightly.20261012.2990', 8), nightly(NIGHTLY, 30)];
  const manager = createRuntimeManager({ env, now: () => clock, fetcher: async (url, options) => {
    if (url.includes('/releases?per_page=')) return new Response(JSON.stringify(upstream));
    return registry(url, options);
  } });
  const fresh = await manager.check({ channel: 'nightly' });
  assert.equal(fresh.warning, null, 'upstream got ahead 8 hours ago');
  assert.equal(fresh.warningKind, null);
  const saved = async () => readJson(paths.releases);
  assert.deepEqual((await saved()).warnings, {});
  assert.equal((await saved()).channelCheckedAt.nightly, clock, 'a finished check within the grace window counts as verified');

  // The newest upstream build is recent, but the feed has missed an older one for over a day.
  upstream = [nightly('0.0.46-nightly.20261013.3000', 2), nightly('0.0.46-nightly.20261012.2990', 25), nightly(NIGHTLY, 30)];
  const behind = await manager.check({ channel: 'nightly' });
  assert.match(behind.warning, /Upstream T3 Code 0.0.46-nightly.20261013.3000 is available\. .*offers 0\.0\.46-nightly\.20261011\.2980 and has been behind upstream for more than a day/);
  assert.equal(behind.warningKind, 'feed-behind');
  assert.equal((await saved()).warningKinds.nightly, 'feed-behind');
  const later = createRuntimeManager({ env, now: () => clock + HOUR, fetcher: async (url, options) => {
    if (url.includes('/releases?per_page=')) return new Response(JSON.stringify(upstream));
    return registry(url, options);
  } });
  await later.check({ channel: 'nightly' });
  assert.equal((await saved()).channelCheckedAt.nightly, clock, 'a warning keeps the last verified time');

  // Without a publication time there is no way to tell how long the feed has
  // waited: neither hide it nor claim a delay. The check is incomplete.
  upstream = [{ ...nightly('0.0.46-nightly.20261013.3000', 2), published_at: undefined }, nightly(NIGHTLY, 30)];
  const unknown = await manager.check({ channel: 'nightly' });
  assert.equal(unknown.warningKind, 'upstream');
  assert.match(unknown.warning, /could not tell how long .*0\.0\.46-nightly\.20261011\.2980.* has been behind\. GitHub did not say when/);

  upstream = [nightly(NIGHTLY, 30)];
  assert.equal((await manager.check({ channel: 'nightly' })).warning, null);
  assert.equal((await saved()).warningKinds.nightly, undefined);
});

test("a Stable release less than a day old cannot hide an older one the feed is missing", async (t) => {
  const { env, paths } = await world(t);
  const HOUR = 60 * 60_000, clock = Date.parse('2026-12-13T12:00:00Z');
  const stable = (version, hours) => ({ tag_name: `v${version}`, draft: false, prerelease: false, published_at: new Date(clock - hours * HOUR).toISOString() });
  let list = [stable('0.0.47', 5), stable('0.0.45', 200)];
  const manager = createRuntimeManager({ env, now: () => clock, fetcher: async (url, options) => {
    if (url.endsWith('/releases/latest')) return new Response(JSON.stringify(list[0]));
    if (url.includes('/releases?per_page=')) return new Response(JSON.stringify(list));
    return registry(url, options);
  } });
  assert.equal((await manager.check()).warning, null);
  assert.equal((await readJson(paths.releases)).channelCheckedAt.stable, clock);
  list = [stable('0.0.47', 5), stable('0.0.46', 28), stable('0.0.45', 200)];
  const checked = await manager.check();
  assert.match(checked.warning, /Upstream T3 Code 0.0.47 is available\. .*offers 0\.0\.45 and has been behind upstream for more than a day/);
  assert.equal(checked.warningKind, 'feed-behind');
  assert.equal((await manager.status()).checkWarningKind, 'feed-behind');

  // A failed history lookup is an incomplete check, not a measured delay.
  let lists = 0;
  const limited = createRuntimeManager({ env, now: () => clock, fetcher: async (url, options) => {
    if (url.endsWith('/releases/latest')) return new Response(JSON.stringify(list[0]));
    if (url.includes('/releases?per_page=')) { lists += 1; return new Response('', { status: 429 }); }
    return registry(url, options);
  } });
  const failed = await limited.check();
  assert.equal(failed.warningKind, 'upstream');
  assert.match(failed.warning, /could not tell how long.*rate limit/);
  assert.equal(lists, 1, 'one check reads each GitHub page once');
});

test("Stable lag counts only releases up to upstream's latest marker, within a bounded scan", async (t) => {
  const { env, paths } = await world(t);
  const HOUR = 60 * 60_000, clock = Date.parse('2026-12-13T12:00:00Z');
  const at = (ms) => new Date(clock - ms).toISOString().replace('.000Z', 'Z');
  const stable = (version, ms) => ({ tag_name: `v${version}`, draft: false, prerelease: false, published_at: at(ms) });
  const nightly = (n) => ({ tag_name: `v0.0.46-nightly.20261012.${3000 + n}`, draft: false, prerelease: true, published_at: at(n * HOUR) });
  let latest, pages;
  const manager = createRuntimeManager({ env, now: () => clock, fetcher: async (url, options) => {
    if (url.endsWith('/releases/latest')) return new Response(JSON.stringify(latest));
    if (url.includes('/releases?per_page=')) return new Response(JSON.stringify(pages[new URL(url).searchParams.get('page')] ?? []));
    return registry(url, options);
  } });
  const verified = async (label) => {
    const checked = await manager.check();
    assert.equal(checked.warning, null, label);
    assert.equal((await readJson(paths.releases)).channelCheckedAt.stable, clock, label);
  };

  // A Stable that upstream never marked latest is not something CI builds.
  latest = stable('0.0.46', HOUR);
  pages = { 1: [stable('0.0.48', 72 * HOUR), latest, stable('0.0.45', 200 * HOUR)] };
  await verified('an unmarked newer Stable does not start the clock');

  // "More than a day" means more than a day.
  latest = stable('0.0.47', 24 * HOUR);
  pages = { 1: [latest, stable('0.0.45', 200 * HOUR)] };
  await verified('exactly one day is still within the grace');
  latest = stable('0.0.47', 24 * HOUR + 60_000);
  pages = { 1: [latest, stable('0.0.45', 200 * HOUR)] };
  assert.equal((await manager.check()).warningKind, 'feed-behind');

  // A Stable list mixes in Nightly builds, so the offered version can lie
  // beyond the 100 releases the scan reads.
  const filler = (from) => Array.from({ length: 20 }, (_, i) => nightly(from + i));
  latest = stable('0.0.47', HOUR);
  pages = { 1: [latest, ...filler(1).slice(1)], 2: filler(21), 3: filler(41), 4: filler(61), 5: filler(81), 6: [stable('0.0.45', 200 * HOUR)] };
  await verified('a recent release seen before the bound is a normal lag');
  latest = stable('0.0.47', 30 * HOUR);
  pages[1] = [latest, ...filler(1).slice(1)];
  assert.equal((await manager.check()).warningKind, 'feed-behind', 'an overdue release is a delay even when the scan stops early');
  pages[1] = filler(1);
  const unreached = await manager.check();
  assert.equal(unreached.warningKind, 'upstream');
  assert.match(unreached.warning, /could not tell how long.*did not reach T3 Code 0\.0\.45/);
});

test("a lagging feed still offers a newer verified compatible build", async (t) => {
  const { env, paths } = await world(t);
  await writeJson(path.join(path.dirname(paths.binary), 'package.json'), { version: '0.0.44' });
  await writeJson(paths.releases, { channelCheckedAt: { stable: 1234 }, channels: { stable: { version: '0.0.44' } } });
  const manager = createRuntimeManager({ env, fetcher: async (url, options) => {
    if (url.endsWith('/releases/latest')) {
      return new Response(JSON.stringify({ tag_name: 'v0.0.47', draft: false, prerelease: false }));
    }
    return registry(url, options);
  } });
  const checked = await manager.check();
  assert.equal(checked.error, null);
  assert.match(checked.warning, /Upstream T3 Code 0.0.47 is available/);
  assert.equal(checked.channels.stable.version, '0.0.45');
  assert.equal((await manager.status()).version, '0.0.44');
  assert.equal((await manager.status()).checkedAt, 1234);
});

test("an upstream rate limit preserves the last check time and still refreshes compatible builds", async (t) => {
  const { env } = await world(t);
  const newerFeed = nativeRegistry({ stable: '0.0.46' });
  let limited = false;
  const manager = createRuntimeManager({ env, fetcher: async (url, options) => {
    if (limited && url.endsWith('/releases/latest')) {
      return new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
    }
    return (limited ? newerFeed.fetcher : registry)(url, options);
  } });
  await manager.check();
  const before = await manager.status();
  limited = true;
  const checked = await manager.check();
  assert.equal(checked.error, null);
  assert.match(checked.warning, /rate limit/);
  assert.equal(checked.warningKind, 'upstream');
  const after = await manager.status();
  assert.equal(after.checkedAt, before.checkedAt);
  assert.equal(after.releases.stable.version, '0.0.46');
  assert.equal(after.checkWarning, checked.warning);
});

test("legacy cached releases are shown without claiming a verified channel timestamp", async (t) => {
  const { env, paths } = await world(t);
  await writeJson(paths.releases, { checkedAt: 1234, channels: { stable: { version: "0.0.45" } } });
  const status = await createRuntimeManager({ env }).status();
  assert.equal(status.releases.stable.version, "0.0.45");
  assert.equal(status.checkedAt, null);
});

async function fakeRuntime(paths, version, mode = "ready", bundled = false, auth = {}, patchRevision, launcherProtocol) {
  const dir = bundled ? path.dirname(paths.binary) : releaseDirectory(paths, { version, patchRevision });
  await fs.mkdir(dir, { recursive: true });
  await writeJson(path.join(dir, "package.json"), { version, ...(launcherProtocol ? { containerPatch: { launcherProtocol } } : {}) });
  await writeJson(path.join(dir, ".installed.json"), { version, ...(patchRevision ? { patchRevision } : {}) });
  const code = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const version = ${JSON.stringify(version)}, mode = ${JSON.stringify(mode)};
const home = process.env.T3CODE_HOME;
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT || '{}');
if (process.argv[2] === 'auth') {
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(path.join(home, 'userdata/statev2.sqlite'));
  db.exec("UPDATE content SET body='authentication preparation'");
  db.close();
  const auth = ${JSON.stringify(auth)};
  setTimeout(() => process.exit(auth.exitCode || 0), process.argv[3] === 'session' ? (auth.delayMs || 0) : 0);
  return;
}
if (context.protocol !== ${launcherProtocol ?? 3}) process.exit(8);
// Before "starts": a test that sees its PID there knows how SIGTERM is handled.
process.on('SIGTERM', () => { if (mode !== 'stuck') process.exit(143); });
fs.appendFileSync(path.join(home, 'starts'), version + ' ' + process.pid + '\\n');
fs.writeFileSync(path.join(home, 'project-environment.json'), JSON.stringify({ projectsDir: process.env.T3CODE_PROJECTS_DIR, home, version }));
if (context.update) {
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(path.join(home, 'userdata/statev2.sqlite'));
  db.exec("UPDATE content SET body='trial migration'");
  db.close();
  const added = new DatabaseSync(path.join(home, 'userdata/introduced.sqlite'));
  added.exec('CREATE TABLE IF NOT EXISTS introduced (id TEXT)');
  added.close();
  if (mode === 'crash') process.exit(9);
  if (mode === 'ready' || mode === 'crash-after-commit') process.send({type:'prepared',updateId:context.update.id});
}
process.on('message', msg => {
  if (msg.type !== 'committed') return;
  fs.writeFileSync(path.join(home, 'activated'), version);
  if (mode === 'crash-after-commit') setTimeout(() => process.exit(9), 300);
});
setInterval(() => {}, 1000);
`;
  await fs.writeFile(path.join(dir, "t3"), code, { mode: 0o755 });
  await fs.mkdir(path.join(dir, "client"), { recursive: true });
  await fs.writeFile(path.join(dir, "client/index.html"), "<body>Fixture native client</body>");
}

test("starting a retained runtime refreshes only its image-owned Setup bridge", async t => {
  const {root,env,paths} = await world(t);
  await fakeRuntime(paths, NIGHTLY);
  const directory = releaseDirectory(paths,{version:NIGHTLY});
  const shell = path.join(directory,'client/index.html');
  const script = '// data-t3-setup-entry\nconst currentNavigation = true;';
  env.T3_SETUP_BRIDGE = path.join(root,'image-bridge.js');
  await fs.writeFile(env.T3_SETUP_BRIDGE,script);
  await fs.writeFile(shell,'<body><script data-t3-setup-bridge>obsoleteModal()</script></body>');
  const selection = {schema:1,channel:'nightly',version:NIGHTLY,updateId:'keep-update-identity'};
  await writeJson(paths.selection,selection);
  const binaryBefore = await fs.readFile(path.join(directory,'t3'));
  await supervisor(t,env);
  assert((await fs.readFile(shell,'utf8')).includes(script));
  assert(!(await fs.readFile(shell,'utf8')).includes('obsoleteModal'));
  assert.deepEqual(await readSelection(paths),selection);
  assert.deepEqual(await fs.readFile(path.join(directory,'t3')),binaryBefore);
});

async function supervisor(t, env, timeout = 2000, authenticationTimeoutMs, commitHealthMs = 100, extra = {}) {
  const options = { preparedTimeoutMs: timeout, commitHealthMs, ...(authenticationTimeoutMs === undefined ? {} : { authenticationTimeoutMs }), ...extra };
  const driver = `import {runSupervisor} from ${JSON.stringify(new URL('../docker/runtime/supervisor.mjs', import.meta.url).href)}; process.exitCode = await runSupervisor(['serve'], ${JSON.stringify(options)});`;
  // Its own process group holds every fake T3 it starts. A fake that outlives
  // the supervisor keeps this file's stderr pipe open, and node --test then
  // waits forever for the file to exit, so cleanup kills the whole group.
  const child = spawn(process.execPath, ["--input-type=module", "-e", driver], { env, stdio: "pipe", detached: true });
  let log = "";
  child.stderr.on("data", (chunk) => { log += chunk; });
  const done = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  cleanups.get(t).push(async () => {
    child.kill("SIGTERM");
    await done;
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  });
  await waitFor(async () => Boolean(await fs.readFile(path.join(env.T3_RUN_DIR, "t3.pid")).catch(() => null)));
  return { child, done, log: () => log };
}

async function requestTrial(paths, version, channel = "nightly", database = {}) {
  await waitFor(async () => !await readJson(paths.request));
  const request = { id: randomUUID(), version, channel, fromVersion: (await selectedRuntime(paths)).version, phase: "stopping", previous: await readSelection(paths), ...database };
  await writeJson(paths.request, request);
  await fs.writeFile(path.join(paths.run, "restart"), "requested");
  return request;
}

test("the supervisor handles restart requests without signaling a PID read from disk", async (t) => {
  const { env, paths } = await world(t);
  await fakeRuntime(paths, "0.0.45", "ready", true);
  const sup = await supervisor(t, env);
  const first = await fs.readFile(path.join(paths.run, "t3.pid"), "utf8");
  // A stale file naming a different live process cannot redirect the signal.
  await fs.writeFile(path.join(paths.run, "t3.pid"), String(process.pid));
  await fs.writeFile(path.join(paths.run, "restart"), "requested");
  await waitFor(async () => {
    const next = Number((await fs.readFile(path.join(paths.run, "t3.pid"), "utf8")).trim());
    return Number.isInteger(next) && next > 1 && next !== Number(first) && next !== process.pid;
  });
  assert.doesNotThrow(() => process.kill(sup.child.pid, 0));
});

test("a restart forces out a T3 Code process that never exits after SIGTERM", async (t) => {
  const { env, paths } = await world(t);
  // Mirrors a release that finished its own shutdown but stayed alive, which
  // left the supervisor waiting and every client on the starting page.
  await fakeRuntime(paths, "0.0.45", "stuck", true);
  const sup = await supervisor(t, env, 2000, undefined, 100, { restartTimeoutMs: 300 });
  // These children ignore SIGTERM: kill them outright so a regression fails
  // this test instead of hanging the whole run. Kill the group, not the PIDs
  // in "starts": a fake that has not booted far enough to record itself is
  // missed by that list and outlives the test.
  cleanups.get(t).push(async () => {
    try { process.kill(-sup.child.pid, "SIGKILL"); } catch {}
    await sup.done;
  });
  // The PID file can be read mid-write (empty reads as 0, our own group), and
  // a fake signalled before it ignores SIGTERM just dies. Wait for both.
  let first;
  await waitFor(async () => {
    first = Number((await fs.readFile(path.join(paths.run, "t3.pid"), "utf8")).trim());
    return Number.isInteger(first) && first > 1;
  });
  await waitFor(async () => (await fs.readFile(path.join(env.T3CODE_HOME, "starts"), "utf8").catch(() => "")).split("\n").some(line => line.endsWith(" " + first)));
  await fs.writeFile(path.join(paths.run, "restart"), "requested");
  await waitFor(async () => {
    const next = Number((await fs.readFile(path.join(paths.run, "t3.pid"), "utf8")).trim());
    return Number.isInteger(next) && next > 1 && next !== first;
  });
  assert.throws(() => process.kill(first, 0), { code: "ESRCH" });
  assert.match(sup.log(), /did not exit within 1 seconds of the restart request/);
  assert.doesNotThrow(() => process.kill(sup.child.pid, 0));
});

for (const location of ["home", "state", "explicit"]) test(`the shipping supervision smoke resolves the ${location} run directory`, async (t) => {
  const { root, env } = await world(t);
  const home = path.join(root, "user");
  env.HOME = home;
  env.T3CODE_HOME = location === "state" ? path.join(root, "separate-state") : path.join(home, ".t3");
  env.T3_RUN_DIR = location === "explicit" ? path.join(root, "custom-run") : path.join(env.T3CODE_HOME, "run");
  const paths = runtimePaths(env);
  await fs.mkdir(path.join(paths.home, "userdata"), { recursive: true });
  await fakeRuntime(paths, "0.0.45", "ready", true);
  await supervisor(t, env);
  const smoke = await fs.readFile(new URL("../scripts/smoke-test.sh", import.meta.url), "utf8");
  const body = smoke.split("restart_identity_matches_child() {", 2)[1].split("<<'NODE'\n", 2)[1].split("\nNODE\n", 1)[0];
  // Docker exec sees the container configuration, not variables exported
  // only by entrypoint.sh. Keep the shipping assertion otherwise verbatim.
  const probeEnv = { PATH: process.env.PATH, HOME: home };
  if (location === "state") probeEnv.T3CODE_HOME = env.T3CODE_HOME;
  if (location === "explicit") probeEnv.T3_RUN_DIR = env.T3_RUN_DIR;
  const source = body.replaceAll("/opt/t3-runtime/", new URL("../docker/runtime/", import.meta.url).href);
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", source], { env: probeEnv, timeout: 5000 });
});

test("the workspace is the New project default across native release changes", async (t) => {
  const { paths, env, root } = await world(t);
  env.T3_WORKSPACE = path.join(root, "Work spaces 世界");
  delete env.T3CODE_PROJECTS_DIR;
  await seedDatabase(path.join(paths.home, "userdata/statev2.sqlite"), "original data");
  await fakeRuntime(paths, "0.0.45", "ready", true);
  await fakeRuntime(paths, NIGHTLY);
  const sup = await supervisor(t, env);
  const recorded = () => readJson(path.join(paths.home, "project-environment.json"));
  await waitFor(async () => (await recorded())?.version === "0.0.45");
  assert.deepEqual(await recorded(), { projectsDir: env.T3_WORKSPACE, home: paths.home, version: "0.0.45" });
  await requestTrial(paths, NIGHTLY);
  await waitFor(async () => (await readJson(paths.operation))?.phase === "succeeded");
  assert.deepEqual(await recorded(), { projectsDir: env.T3_WORKSPACE, home: paths.home, version: NIGHTLY });
  assert.doesNotThrow(() => process.kill(sup.child.pid, 0));
});

test("the supervisor changes IPC contracts with the selected runtime and can return to a legacy artifact", async t => {
  const { paths, env } = await world(t);
  await seedDatabase(path.join(paths.home, "userdata/statev2.sqlite"), "original data");
  await fakeRuntime(paths, "0.1.8", "ready", true);
  await fakeRuntime(paths, "0.1.10-nightly.20261111.4529", "ready", false, {}, undefined, 4);
  await fakeRuntime(paths, "0.1.8");
  const sup = await supervisor(t, env);
  const nightly = await requestTrial(paths, "0.1.10-nightly.20261111.4529");
  await waitFor(async () => {const operation = await readJson(paths.operation); return operation?.id === nightly.id && operation.phase === "succeeded";});
  assert.equal((await readSelection(paths)).version, "0.1.10-nightly.20261111.4529");
  const stable = await requestTrial(paths, "0.1.8", "stable");
  await waitFor(async () => {const operation = await readJson(paths.operation); return operation?.id === stable.id && operation.phase === "succeeded";});
  assert.equal((await readSelection(paths)).version, "0.1.8");
  assert.doesNotThrow(() => process.kill(sup.child.pid, 0));
});

test("an explicit native New project directory takes precedence over the workspace", async (t) => {
  const { paths, env, root } = await world(t);
  env.T3_WORKSPACE = path.join(root, "workspace");
  env.T3CODE_PROJECTS_DIR = path.join(root, "chosen projects");
  await fakeRuntime(paths, "0.0.45", "ready", true);
  await supervisor(t, env);
  const file = path.join(paths.home, "project-environment.json");
  await waitFor(async () => Boolean(await readJson(file)));
  assert.deepEqual(await readJson(file), { projectsDir: env.T3CODE_PROJECTS_DIR, home: paths.home, version: "0.0.45" });
});

test("an integration update can replace the same native version without overwriting its original runtime", async (t) => {
  const { paths, env } = await world(t);
  await seedDatabase(path.join(paths.home, "userdata/statev2.sqlite"), "original data");
  await fakeRuntime(paths, "0.0.45");
  const original = await fs.readFile(path.join(paths.versions, "0.0.45/t3"));
  await writeJson(paths.selection, { schema: 1, channel: "stable", version: "0.0.45" });
  await fakeRuntime(paths, "0.0.45", "ready", false, {}, PATCH_REVISION);
  await supervisor(t, env);
  await requestTrial(paths, "0.0.45", "stable", { patchRevision: PATCH_REVISION });
  await waitFor(async () => (await readJson(paths.operation))?.phase === "succeeded");
  assert.equal((await readSelection(paths)).patchRevision, PATCH_REVISION);
  assert.equal((await selectedRuntime(paths)).patchRevision, PATCH_REVISION);
  assert.equal((await selectedRuntime(paths)).version, "0.0.45");
  assert.deepEqual(await fs.readFile(path.join(paths.versions, "0.0.45/t3")), original);
});

test("a failed same-version integration trial restores the original runtime and database", async (t) => {
  const { paths, env } = await world(t);
  await seedDatabase(path.join(paths.home, "userdata/statev2.sqlite"), "original data");
  await fakeRuntime(paths, "0.0.45");
  const selection = { schema: 1, channel: "stable", version: "0.0.45" };
  await writeJson(paths.selection, selection);
  await fakeRuntime(paths, "0.0.45", "crash", false, {}, PATCH_REVISION);
  await supervisor(t, env);
  await requestTrial(paths, "0.0.45", "stable", { patchRevision: PATCH_REVISION });
  await waitFor(async () => (await readJson(paths.operation))?.phase === "rolled-back");
  assert.deepEqual(await readSelection(paths), selection);
  assert.equal((await selectedRuntime(paths)).patchRevision, null);
  assert.equal(await databaseContent(path.join(paths.home, "userdata/statev2.sqlite")), "original data");
});

test("runtime selection rejects invalid and mismatched patch identities", async (t) => {
  const { paths } = await world(t);
  await assert.rejects(Promise.resolve().then(() => releaseDirectory(paths, { version: "0.0.45", patchRevision: "../escape" })), /Invalid/);
  await writeJson(paths.selection, { schema: 1, channel: "stable", version: "0.0.45", patchRevision: "../escape" });
  await assert.rejects(readSelection(paths), /invalid/);
  await fakeRuntime(paths, "0.0.45", "ready", false, {}, PATCH_REVISION);
  await writeJson(paths.selection, { schema: 1, channel: "stable", version: "0.0.45", patchRevision: PATCH_REVISION });
  await writeJson(path.join(releaseDirectory(paths, { version: "0.0.45", patchRevision: PATCH_REVISION }), ".installed.json"), { version: "0.0.45", patchRevision: "a".repeat(64) });
  await assert.rejects(selectedRuntime(paths), /patch is missing/);
});

test("a ready upgrade commits without replacing the supervisor; stable can be selected again", async (t) => {
  const { paths, env } = await world(t);
  await seedDatabase(path.join(paths.home, "userdata/statev2.sqlite"), "original data");
  await fakeRuntime(paths, "0.0.45", "ready", true);
  await fakeRuntime(paths, NIGHTLY);
  await fakeRuntime(paths, "0.0.45");
  await writeJson(paths.releases, { channels: { stable: { version: "0.0.45" }, nightly: { version: NIGHTLY } } });
  const sup = await supervisor(t, env);
  await requestTrial(paths, NIGHTLY);
  await waitFor(async () => (await readJson(paths.operation))?.phase === "succeeded");
  assert.equal((await readSelection(paths)).channel, "nightly");
  assert.equal((await selectedRuntime(paths)).version, NIGHTLY);
  assert.doesNotThrow(() => process.kill(sup.child.pid, 0));
  await waitFor(async () => (await fs.readFile(path.join(paths.home, "activated"), "utf8").catch(() => null)) === NIGHTLY);
  await requestTrial(paths, "0.0.45", "stable");
  await waitFor(async () => (await readSelection(paths)).channel === "stable" && (await readJson(paths.operation))?.phase === "succeeded");
  assert.equal((await selectedRuntime(paths)).version, "0.0.45");
  assert.doesNotThrow(() => process.kill(sup.child.pid, 0));
});

// Bun caps a test at five seconds by default; this one honestly takes over thirty.
test("first database preparation can exceed thirty seconds before activation", { timeout: 120_000 }, async (t) => {
  const { paths, env } = await world(t);
  await seedDatabase(path.join(paths.home, "userdata/statev2.sqlite"), "original data");
  await fakeRuntime(paths, "0.0.45", "ready", true);
  await fakeRuntime(paths, NIGHTLY, "ready", false, { delayMs: 31_000 });
  const sup = await supervisor(t, env);
  await requestTrial(paths, NIGHTLY, "nightly", { fromDatabase: "statev2.sqlite", targetDatabase: "statev2.sqlite" });
  await waitFor(async () => ["succeeded", "rolled-back"].includes((await readJson(paths.operation))?.phase), 40_000);
  assert.equal((await readJson(paths.operation)).phase, "succeeded");
  assert.equal((await selectedRuntime(paths)).version, NIGHTLY);
  assert.doesNotThrow(() => process.kill(sup.child.pid, 0));
});

for (const [kind, auth, error] of [
  ["timeout", { delayMs: 5000 }, /database.*timed out/],
  ["invalid records", { exitCode: 1 }, /cannot read the paired devices/],
]) test(`authentication preparation ${kind} restores data and keeps Stable`, async (t) => {
  const { paths, env } = await world(t);
  await seedDatabase(path.join(paths.home, "userdata/statev2.sqlite"), "original data");
  await fakeRuntime(paths, "0.0.45", "ready", true);
  await fakeRuntime(paths, NIGHTLY, "ready", false, auth);
  const sup = await supervisor(t, env, 2000, 1000);
  await requestTrial(paths, NIGHTLY, "nightly", { fromDatabase: "statev2.sqlite", targetDatabase: "statev2.sqlite" });
  await waitFor(async () => (await readJson(paths.operation))?.phase === "rolled-back");
  assert.match((await readJson(paths.operation)).error, error);
  assert.equal((await selectedRuntime(paths)).version, "0.0.45");
  assert.equal(await databaseContent(path.join(paths.home, "userdata/statev2.sqlite")), "original data");
  assert.equal(await readJson(paths.request), null);
  assert.doesNotThrow(() => process.kill(sup.child.pid, 0));
});

for (const mode of ["crash", "hang"]) test(`a ${mode} trial restores SQLite and keeps the container supervisor alive`, async (t) => {
  const { paths, env } = await world(t);
  await seedDatabase(path.join(paths.home, "userdata/statev2.sqlite"), "original database");
  await fakeRuntime(paths, "0.0.45", "ready", true);
  await fakeRuntime(paths, NIGHTLY, mode);
  const sup = await supervisor(t, env, 200);
  await requestTrial(paths, NIGHTLY);
  await waitFor(async () => (await readJson(paths.operation))?.phase === "rolled-back");
  assert.equal((await selectedRuntime(paths)).version, "0.0.45");
  assert.equal(await databaseContent(path.join(paths.home, "userdata/statev2.sqlite")), "original database");
  assert.equal(await fs.readFile(path.join(paths.home, "userdata/introduced.sqlite")).catch(() => null), null);
  assert.doesNotThrow(() => process.kill(sup.child.pid, 0));
});

test("a damaged backup refuses restore and keeps userdata", async (t) => {
  const { paths } = await world(t);
  const id = randomUUID();
  const database = path.join(paths.home, "userdata/statev2.sqlite");
  await seedDatabase(database, "original data");
  await snapshotDatabase(paths, id);
  await fs.rm(path.join(paths.backup, "files/statev2.sqlite"));
  await assert.rejects(restoreDatabase(paths, id));
  assert.equal(await databaseContent(database), "original data");
});

test("a missing backup file leaves committed WAL data intact", async (t) => {
  const { paths } = await world(t);
  const id = randomUUID();
  const database = path.join(paths.home, "userdata/statev2.sqlite");
  const writer = await databaseWithWal(t, database, "committed original data");
  await snapshotDatabase(paths, id);
  await writer.stop(); // Simulate an exited trial without checkpointing its WAL.
  const wal = await fs.readFile(`${database}-wal`);
  await fs.rm(path.join(paths.backup, "files/statev2.sqlite"));
  await assert.rejects(restoreDatabase(paths, id), { code: "ENOENT" });
  assert.deepEqual(await fs.readFile(`${database}-wal`), wal);
  assert.equal(await databaseContent(database), "committed original data");
});

test("restore replaces a main without replaying the trial's stale WAL", async (t) => {
  const { paths } = await world(t);
  const id = randomUUID(), database = path.join(paths.home, "userdata/statev2.sqlite");
  await seedDatabase(database, "before trial");
  await snapshotDatabase(paths, id);
  const writer = await databaseWithWal(t, database, "trial-only data");
  await writer.stop();
  assert.ok((await fs.stat(`${database}-wal`)).size > 0);
  await restoreDatabase(paths, id);
  await assert.rejects(fs.access(`${database}-wal`), { code: "ENOENT" });
  assert.equal(await databaseContent(database), "before trial");
});

test("a partial staging copy keeps every database and removes temporary files", async (t) => {
  const { paths } = await world(t);
  const id = randomUUID(), userdata = path.join(paths.home, "userdata");
  for (const name of ["state.sqlite", "statev2.sqlite"]) await seedDatabase(path.join(userdata, name), name);
  await snapshotDatabase(paths, id);
  const backup = await readJson(path.join(paths.backup, "complete.json"));
  const originals = await Promise.all(backup.files.map((name) => fs.readFile(path.join(userdata, name))));
  const failingSource = path.join(paths.backup, "files", backup.files.at(-1));
  const copyFile = fs.copyFile;
  t.mock.method(fs, "copyFile", async (source, target, ...args) => {
    if (source !== failingSource) return copyFile(source, target, ...args);
    await fs.writeFile(target, "partial staging copy");
    throw Object.assign(new Error("Fixture disk full"), { code: "ENOSPC" });
  });
  await assert.rejects(restoreDatabase(paths, id), { code: "ENOSPC" });
  assert.deepEqual((await fs.readdir(userdata)).sort(), [...backup.files].sort());
  for (const [index, name] of backup.files.entries()) assert.deepEqual(await fs.readFile(path.join(userdata, name)), originals[index]);
});

test("restore preserves WAL files explicitly included in an older snapshot", async (t) => {
  const { paths } = await world(t);
  const id = randomUUID(), userdata = path.join(paths.home, "userdata");
  const database = path.join(userdata, "statev2.sqlite");
  const writer = await databaseWithWal(t, database, "legacy snapshot data");
  await writer.stop();
  const files = ["statev2.sqlite", "statev2.sqlite-wal"];
  await fs.mkdir(path.join(paths.backup, "files"), { recursive: true });
  for (const name of files) await fs.copyFile(path.join(userdata, name), path.join(paths.backup, "files", name));
  await writeJson(path.join(paths.backup, "complete.json"), { id, files });
  for (const name of [...files, "statev2.sqlite-shm"]) await fs.rm(path.join(userdata, name), { force: true });
  await seedDatabase(database, "trial data");
  await restoreDatabase(paths, id);
  assert.equal(await databaseContent(database), "legacy snapshot data");
});

test("restore stages replacements before removing trial databases", async (t) => {
  const { paths } = await world(t);
  const id = randomUUID();
  const database = path.join(paths.home, "userdata/statev2.sqlite");
  await seedDatabase(database, "original data");
  await snapshotDatabase(paths, id);
  await fs.rm(database);
  await seedDatabase(database, "trial data");
  await seedDatabase(path.join(paths.home, "userdata/introduced.sqlite"), "trial-only");
  await fs.mkdir(path.join(paths.home, "userdata/cache/nested"), { recursive: true });
  await seedDatabase(path.join(paths.home, "userdata/cache/nested/introduced.db"), "nested trial-only");
  await fs.writeFile(path.join(paths.home, "userdata/cache/settings.json"), "keep settings");
  await restoreDatabase(paths, id);
  assert.equal(await databaseContent(database), "original data");
  assert.equal(await fs.readFile(path.join(paths.home, "userdata/introduced.sqlite")).catch(() => null), null);
  await assert.rejects(fs.access(path.join(paths.home, "userdata/cache/nested/introduced.db")), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(paths.home, "userdata/cache/settings.json"), "utf8"), "keep settings");
});

test("recovery retries an interrupted multi-database promotion before boot", async (t) => {
  const { paths } = await world(t);
  const request = { id: randomUUID(), version: NIGHTLY, channel: "nightly", fromVersion: "0.0.45", phase: "restoring", previous: await readSelection(paths) };
  const userdata = path.join(paths.home, "userdata");
  for (const name of ["state.sqlite", "statev2.sqlite"]) await seedDatabase(path.join(userdata, name), "original " + name);
  await snapshotDatabase(paths, request.id);
  for (const name of ["state.sqlite", "statev2.sqlite"]) await fs.writeFile(path.join(userdata, name), "partially migrated");
  await writeJson(paths.request, request);
  const backup = await readJson(path.join(paths.backup, "complete.json"));
  const rename = fs.rename;
  const fault = t.mock.method(fs, "rename", async (source, target) => {
    if (source.endsWith(".restore") && target === path.join(userdata, backup.files.at(-1))) throw Object.assign(new Error("Fixture interrupted promotion"), { code: "EIO" });
    return rename(source, target);
  });
  await assert.rejects(recoverUpdate(paths), { code: "EIO" });
  assert.equal((await readJson(paths.request)).phase, "restoring");
  assert.equal((await readJson(path.join(paths.backup, "complete.json"))).id, request.id);
  fault.mock.restore();
  await recoverUpdate(paths);
  for (const name of backup.files) assert.equal(await databaseContent(path.join(userdata, name)), "original " + name);
  assert.equal((await readJson(paths.operation)).phase, "interrupted");
  assert.equal(await readJson(paths.request), null);
});

test("an interrupted trial restores its original snapshot before any runtime boots", async (t) => {
  const { paths } = await world(t);
  const request = { id: randomUUID(), version: NIGHTLY, channel: "nightly", fromVersion: "0.0.45", phase: "starting", previous: await readSelection(paths) };
  const database = path.join(paths.home, "userdata/statev2.sqlite");
  await seedDatabase(database, "before upgrade");
  await snapshotDatabase(paths, request.id);
  await fs.writeFile(database, "partially migrated");
  await writeJson(paths.request, request);
  await recoverUpdate(paths);
  assert.equal(await databaseContent(database), "before upgrade");
  assert.equal((await readJson(paths.operation)).phase, "interrupted");
  assert.equal(await readJson(paths.request), null);
});

test("recovery preserves a committed target even if cleanup was interrupted", async (t) => {
  const { paths } = await world(t);
  const request = { id: randomUUID(), version: NIGHTLY, channel: "nightly", fromVersion: "0.0.45", phase: "starting", previous: await readSelection(paths) };
  await writeJson(paths.request, request);
  await writeJson(paths.selection, { schema: 1, version: NIGHTLY, channel: "nightly", updateId: request.id });
  const database = path.join(paths.home, "userdata/statev2.sqlite");
  await fs.writeFile(database, "committed data");
  await recoverUpdate(paths);
  assert.equal(await fs.readFile(database, "utf8"), "committed data");
  assert.equal((await readJson(paths.operation)).phase, "succeeded");
});

test("recovery requires the committed integration identity as well as its native version", async (t) => {
  const { paths } = await world(t);
  const request = { id: randomUUID(), version: "0.0.45", channel: "stable", patchRevision: PATCH_REVISION, fromVersion: "0.0.45", phase: "starting", previous: { schema: 1, channel: "stable", version: "0.0.45" } };
  const database = path.join(paths.home, "userdata/statev2.sqlite");
  await fs.writeFile(database, "committed data");
  await writeJson(paths.request, request);
  await writeJson(paths.selection, { schema: 1, version: request.version, channel: "stable", updateId: request.id, patchRevision: "a".repeat(64) });
  await assert.rejects(recoverUpdate(paths), /does not match/);
  assert.equal((await readJson(paths.request)).id, request.id);
  await writeJson(paths.selection, { schema: 1, version: request.version, channel: "stable", updateId: request.id, patchRevision: PATCH_REVISION });
  await recoverUpdate(paths);
  assert.equal((await readJson(paths.operation)).phase, "succeeded");
  assert.equal(await fs.readFile(database, "utf8"), "committed data");
});

test("failed snapshot promotion keeps the previous backup and can be retried", async (t) => {
  const { paths } = await world(t);
  const database = path.join(paths.home, "userdata/statev2.sqlite");
  await seedDatabase(database, "old data");
  await snapshotDatabase(paths, "old");
  const rename = fs.rename;
  const fault = t.mock.method(fs, "rename", async (source, target) => {
    if (source === `${paths.backup}.staging`) throw Object.assign(new Error("promotion failed"), { code: "EIO" });
    return rename(source, target);
  });
  await assert.rejects(snapshotDatabase(paths, "new"), { code: "EIO" });
  assert.equal((await readJson(path.join(paths.backup, "complete.json"))).id, "old");
  fault.mock.restore();
  await snapshotDatabase(paths, "new");
  assert.equal((await readJson(path.join(paths.backup, "complete.json"))).id, "new");
});

test("a crash between backup renames recovers the previous snapshot before another copy or restore", async (t) => {
  const { paths } = await world(t);
  const database = path.join(paths.home, "userdata/statev2.sqlite");
  await seedDatabase(database, "original");
  await snapshotDatabase(paths, "old");
  await fs.rename(paths.backup, `${paths.backup}.previous`);
  await fs.writeFile(database, "trial data");
  await restoreDatabase(paths, "old");
  assert.equal(await databaseContent(database), "original");
  await fs.rename(paths.backup, `${paths.backup}.previous`);
  const mkdir = fs.mkdir;
  const fault = t.mock.method(fs, "mkdir", async (file, ...args) => {
    if (file === `${paths.backup}.staging`) throw new Error("copy interrupted");
    return mkdir(file, ...args);
  });
  // Recovery of the canonical snapshot happens before building the next one.
  await assert.rejects(snapshotDatabase(paths, "new"), /copy interrupted/);
  assert.equal((await readJson(path.join(paths.backup, "complete.json"))).id, "old");
  fault.mock.restore();
});

test("the previous backup survives a failed directory sync after promotion", async (t) => {
  const { paths } = await world(t);
  const database = path.join(paths.home, "userdata/statev2.sqlite");
  await seedDatabase(database, "original");
  await snapshotDatabase(paths, "old");
  const open = fs.open;
  const fault = t.mock.method(fs, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === paths.root && (await readJson(path.join(paths.backup, "complete.json")))?.id === "new") {
      handle.sync = async () => { throw Object.assign(new Error("directory sync failed"), { code: "EIO" }); };
    }
    return handle;
  });
  await assert.rejects(snapshotDatabase(paths, "new"), { code: "EIO" });
  assert.equal((await readJson(path.join(`${paths.backup}.previous`, "complete.json"))).id, "old");
  fault.mock.restore();
  // Model the unsynced new directory entry being lost in a power failure.
  await fs.rm(paths.backup, { recursive: true });
  await fs.writeFile(database, "trial data");
  await restoreDatabase(paths, "old");
  assert.equal(await databaseContent(database), "original");
});

test("retrying a promoted snapshot syncs its name before removing the previous copy", async (t) => {
  const { paths } = await world(t);
  const database = path.join(paths.home, "userdata/statev2.sqlite");
  await seedDatabase(database, "original");
  await snapshotDatabase(paths, "new");
  await fs.cp(paths.backup, `${paths.backup}.previous`, { recursive: true });
  const open = fs.open;
  const fault = t.mock.method(fs, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === paths.root) handle.sync = async () => { throw new Error("sync interrupted"); };
    return handle;
  });
  await assert.rejects(snapshotDatabase(paths, "new"), /sync interrupted/);
  assert.ok(await fs.stat(`${paths.backup}.previous`));
  fault.mock.restore();
  await snapshotDatabase(paths, "new");
  await assert.rejects(fs.access(`${paths.backup}.previous`), { code: "ENOENT" });
});

test("a SQLite snapshot includes committed WAL data and needs no disappearing sidecars", async (t) => {
  const { paths } = await world(t);
  const { DatabaseSync } = await import("node:sqlite");
  const file = path.join(paths.home, "userdata/statev2.sqlite");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE content (body TEXT); INSERT INTO content VALUES ('committed in WAL')");
  assert((await fs.stat(`${file}-wal`)).size > 0);
  await snapshotDatabase(paths, "wal-proof");
  db.close(); // Removes/checkpoints the live sidecars after the snapshot.
  const backup = await readJson(path.join(paths.backup, "complete.json"));
  assert.deepEqual(backup.files, ["statev2.sqlite"]);
  assert.equal(await databaseContent(path.join(paths.backup, "files/statev2.sqlite")), "committed in WAL");
});

test("switching stores preserves new pairings and revocations without replacing either thread history", async (t) => {
  const { paths } = await world(t);
  const { DatabaseSync } = await import("node:sqlite");
  for (const [file, history] of [["state.sqlite", "stable thread"], ["statev2.sqlite", "nightly thread"]]) {
    const db = new DatabaseSync(path.join(paths.home, "userdata", file));
    db.exec("CREATE TABLE auth_sessions (id TEXT PRIMARY KEY, revoked TEXT); CREATE TABLE auth_pairing_links (id TEXT PRIMARY KEY, consumed TEXT); CREATE TABLE threads (body TEXT)");
    db.prepare("INSERT INTO threads VALUES (?)").run(history);
    db.prepare("INSERT INTO auth_sessions VALUES (?, ?)").run("original device", file === "statev2.sqlite" ? "revoked" : null);
    db.close();
  }
  const nightly = new DatabaseSync(path.join(paths.home, "userdata/statev2.sqlite"));
  nightly.prepare("INSERT INTO auth_sessions VALUES (?, ?)").run("new nightly device", null);
  nightly.prepare("INSERT INTO auth_pairing_links VALUES (?, ?)").run("one-time link", "consumed");
  nightly.close();
  await syncAuthentication(paths, { fromDatabase: "statev2.sqlite", targetDatabase: "state.sqlite" });
  const stable = new DatabaseSync(path.join(paths.home, "userdata/state.sqlite"));
  assert.equal(stable.prepare("SELECT revoked FROM auth_sessions WHERE id='original device'").get().revoked, "revoked");
  assert.equal(stable.prepare("SELECT count(*) AS n FROM auth_sessions").get().n, 2);
  assert.equal(stable.prepare("SELECT consumed FROM auth_pairing_links").get().consumed, "consumed");
  assert.equal(stable.prepare("SELECT body FROM threads").get().body, "stable thread");
  stable.prepare("INSERT INTO auth_sessions VALUES (?, ?)").run("new stable device", null);
  stable.close();
  await syncAuthentication(paths, { fromDatabase: "state.sqlite", targetDatabase: "statev2.sqlite" });
  const reread = new DatabaseSync(path.join(paths.home, "userdata/statev2.sqlite"));
  assert.equal(reread.prepare("SELECT count(*) AS n FROM auth_sessions").get().n, 3);
  assert.equal(reread.prepare("SELECT body FROM threads").get().body, "nightly thread");
  reread.close();
});

test("an incompatible authentication schema rolls back the whole transfer", async (t) => {
  const { paths } = await world(t);
  const { DatabaseSync } = await import("node:sqlite");
  for (const file of ["state.sqlite", "statev2.sqlite"]) {
    const db = new DatabaseSync(path.join(paths.home, "userdata", file));
    db.exec("CREATE TABLE auth_sessions (id TEXT PRIMARY KEY)");
    db.prepare("INSERT INTO auth_sessions VALUES (?)").run(file);
    db.exec(file === "state.sqlite" ? "CREATE TABLE auth_pairing_links (id TEXT)" : "CREATE TABLE auth_pairing_links (id TEXT, incompatible TEXT)");
    db.close();
  }
  await assert.rejects(syncAuthentication(paths, { fromDatabase: "statev2.sqlite", targetDatabase: "state.sqlite" }), /incompatible/);
  const db = new DatabaseSync(path.join(paths.home, "userdata/state.sqlite"));
  assert.equal(db.prepare("SELECT id FROM auth_sessions").get().id, "state.sqlite");
  db.close();
});

test("retired nightly caches are removed while active, previous and channel targets are retained", async (t) => {
  const { paths } = await world(t);
  const old = "0.0.46-nightly.20261008.1000";
  const previous = "0.0.46-nightly.20261010.2900";
  for (const version of [old, previous, NIGHTLY, "0.0.45"]) await fakeRuntime(paths, version);
  await fs.mkdir(path.join(paths.versions, "unrecognized"));
  await writeJson(paths.releases, { channels: { stable: { version: "0.0.45" }, nightly: { version: NIGHTLY } } });
  await pruneRuntimes(paths, { version: NIGHTLY, previous: { version: previous } });
  assert.deepEqual((await fs.readdir(paths.versions)).sort(), ["0.0.45", previous, NIGHTLY, "unrecognized"].sort());
});

test("pruning without the channel index keeps every cached runtime", async (t) => {
  const { paths } = await world(t);
  const old = "0.0.46-nightly.20261008.1000";
  for (const version of [old, NIGHTLY, "0.0.45"]) await fakeRuntime(paths, version);
  await writeJson(paths.releases, { channels: { stable: { version: "0.0.45" }, nightly: { version: NIGHTLY } } });
  await fs.rm(paths.releases);
  await pruneRuntimes(paths, { version: NIGHTLY, previous: { version: "0.0.45" } });
  assert.deepEqual((await fs.readdir(paths.versions)).sort(), ["0.0.45", NIGHTLY, old].sort());
});

test("patch cache cleanup keeps the active, previous and channel builds without accumulating retired variants", async (t) => {
  const { paths } = await world(t);
  const previous = "b".repeat(64), retired = "c".repeat(64), target = "d".repeat(64), oldVersion = "0.0.44";
  for (const revision of [PATCH_REVISION, previous, retired]) await fakeRuntime(paths, "0.0.45", "ready", false, {}, revision);
  await fakeRuntime(paths, "0.0.45");
  await fakeRuntime(paths, NIGHTLY, "ready", false, {}, target);
  await fakeRuntime(paths, oldVersion, "ready", false, {}, retired);
  const unknown = path.join(paths.versions, "0.0.45/patches", "e".repeat(64));
  await fs.mkdir(unknown);
  await fs.writeFile(path.join(unknown, "unrecognized"), "Keep unowned files");
  await writeJson(paths.releases, { channels: { stable: { version: "0.0.45", patchRevision: PATCH_REVISION }, nightly: { version: NIGHTLY, patchRevision: target } } });
  await pruneRuntimes(paths, { version: "0.0.45", patchRevision: PATCH_REVISION, previous: { version: "0.0.45", patchRevision: previous } });
  assert.deepEqual((await fs.readdir(path.join(paths.versions, "0.0.45/patches"))).sort(), [PATCH_REVISION, previous, "e".repeat(64)].sort());
  await fs.access(path.join(releaseDirectory(paths, { version: NIGHTLY, patchRevision: target }), "t3"));
  await fs.access(path.join(paths.versions, "0.0.45/t3"));
  await assert.rejects(fs.access(path.join(paths.versions, oldVersion)), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(unknown, "unrecognized"), "utf8"), "Keep unowned files");
});

const LEGACY = ["orchestration:read", "orchestration:operate", "terminal:operate", "access:read", "access:write"];
const GRANULAR = [...LEGACY, "filesystem:read", "diagnostics:read", "settings:write", "providers:manage", "environment:maintain", "preview:operate", "source-control:write", "filesystem:write", "terminal:read"];
test("restricted granular grants cannot gain broad older-release permissions", () => {
  assert.deepEqual(projectScopes(["orchestration:operate"], GRANULAR, LEGACY), []);
  assert.deepEqual(projectScopes(["orchestration:read", "filesystem:read"], GRANULAR, LEGACY), []);
  assert.deepEqual(projectScopes(GRANULAR, GRANULAR, LEGACY), LEGACY);
});

test("new nightly devices remain readable on Stable and regain only their prior grants on return", async (t) => {
  const { paths } = await world(t);
  const { DatabaseSync } = await import("node:sqlite");
  for (const file of ["state.sqlite", "statev2.sqlite"]) {
    const db = new DatabaseSync(path.join(paths.home, "userdata", file));
    db.exec("CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, subject TEXT, issued_at TEXT, method TEXT, scopes TEXT, revoked_at TEXT); CREATE TABLE auth_pairing_links (id TEXT PRIMARY KEY, credential TEXT, subject TEXT, created_at TEXT, method TEXT, scopes TEXT, consumed_at TEXT, revoked_at TEXT)");
    db.close();
  }
  const nightly = new DatabaseSync(path.join(paths.home, "userdata/statev2.sqlite"));
  const insert = nightly.prepare("INSERT INTO auth_sessions VALUES (?, 'device', 'issued', 'bearer-access-token', ?, NULL)");
  insert.run("admin", JSON.stringify(GRANULAR));
  insert.run("restricted", JSON.stringify(["orchestration:operate", "settings:write"]));
  insert.run("changed", JSON.stringify(GRANULAR));
  nightly.prepare("INSERT INTO auth_pairing_links VALUES ('link', 'credential', 'device', 'created', 'one-time-token', ?, 'consumed', NULL)").run(JSON.stringify(GRANULAR));
  nightly.close();
  await syncAuthentication(paths, { fromDatabase: "statev2.sqlite", targetDatabase: "state.sqlite", fromScopes: GRANULAR, targetScopes: LEGACY });
  const stable = new DatabaseSync(path.join(paths.home, "userdata/state.sqlite"));
  assert.deepEqual(JSON.parse(stable.prepare("SELECT scopes FROM auth_sessions WHERE session_id='admin'").get().scopes), LEGACY);
  assert.deepEqual(JSON.parse(stable.prepare("SELECT scopes FROM auth_sessions WHERE session_id='restricted'").get().scopes), []);
  stable.exec("UPDATE auth_sessions SET revoked_at='revoked' WHERE session_id='admin'");
  stable.prepare("UPDATE auth_sessions SET scopes=? WHERE session_id='changed'").run(JSON.stringify(["orchestration:read"]));
  stable.close();
  await syncAuthentication(paths, { fromDatabase: "state.sqlite", targetDatabase: "statev2.sqlite", fromScopes: LEGACY, targetScopes: GRANULAR });
  const reread = new DatabaseSync(path.join(paths.home, "userdata/statev2.sqlite"));
  const admin = reread.prepare("SELECT scopes,revoked_at FROM auth_sessions WHERE session_id='admin'").get();
  assert.deepEqual(JSON.parse(admin.scopes), GRANULAR);
  assert.equal(admin.revoked_at, "revoked");
  assert.deepEqual(JSON.parse(reread.prepare("SELECT scopes FROM auth_sessions WHERE session_id='restricted'").get().scopes), ["orchestration:operate", "settings:write"]);
  assert.deepEqual(JSON.parse(reread.prepare("SELECT scopes FROM auth_sessions WHERE session_id='changed'").get().scopes), ["orchestration:read"]);
  assert.equal(reread.prepare("SELECT consumed_at FROM auth_pairing_links").get().consumed_at, "consumed");
  reread.close();
  const restricted = new DatabaseSync(path.join(paths.home, "userdata/statev2.sqlite"));
  restricted.prepare("INSERT INTO auth_sessions VALUES ('unsafe-old-parent', 'device', 'issued', 'bearer-access-token', ?, NULL)").run(JSON.stringify(["orchestration:operate"]));
  restricted.close();
  await assert.rejects(syncAuthentication(paths, { fromDatabase: "statev2.sqlite", targetDatabase: "state.sqlite", fromScopes: GRANULAR, targetScopes: LEGACY }), /Revoke it before switching/);
});

test("a release that crashes after commit is rolled back instead of rebooted", async (t) => {
  const { paths, env } = await world(t);
  await seedDatabase(path.join(paths.home, "userdata/statev2.sqlite"), "original data");
  await fakeRuntime(paths, "0.0.45", "ready", true);
  await fakeRuntime(paths, NIGHTLY, "crash-after-commit");
  const sup = await supervisor(t, env, 2000, undefined, 8000);
  const starts = () => fs.readFile(path.join(paths.home, "starts"), "utf8").catch(() => "");
  await waitFor(async () => (await starts()).includes("0.0.45"));
  await requestTrial(paths, NIGHTLY);
  await waitFor(async () => (await readJson(paths.operation))?.phase === "rolled-back", 10_000);
  assert.match((await readJson(paths.operation)).error, /exited before it stayed up/);
  assert.equal((await selectedRuntime(paths)).version, "0.0.45");
  assert.equal(await databaseContent(path.join(paths.home, "userdata/statev2.sqlite")), "original data");
  // The supervisor relaunches the previous release instead of exiting, so a
  // container restart would boot the good binary rather than crash-loop.
  await waitFor(async () => (await starts()).split("\n").filter((line) => line.startsWith("0.0.45 ")).length === 2, 10_000);
  // The terminal receipt precedes cleanup. Relaunch proves the supervisor has
  // also finished removing the request mutex before this assertion reads it.
  assert.equal(await readJson(paths.request), null);
  assert.doesNotThrow(() => process.kill(sup.child.pid, 0));
});

test("a stale upgrade request boots the saved selection instead of throwing", async (t) => {
  const { paths, env } = await world(t);
  await fakeRuntime(paths, "0.0.45");
  await writeJson(paths.selection, { schema: 1, channel: "stable", version: "0.0.45" });
  await writeJson(paths.request, { id: randomUUID(), version: NIGHTLY, channel: "nightly", fromVersion: "0.0.45", phase: "stopping", previous: { schema: 1, channel: "stable", version: "0.0.44" } });
  // The image was downgraded (or the selection hand-fixed) after the request
  // was written, so it can never match. Booting must discard it and serve.
  await supervisor(t, env);
  await waitFor(async () => (await fs.readFile(path.join(paths.home, "starts"), "utf8").catch(() => "")).includes("0.0.45"));
  assert.equal((await readSelection(paths)).version, "0.0.45");
  assert.equal((await readJson(paths.operation)).phase, "interrupted");
  assert.match((await readJson(paths.operation)).error, /stale upgrade request/);
  assert.equal(await readJson(paths.request), null);
});

test("a committed selection naming the request still refuses a mismatched patch", async (t) => {
  const { paths } = await world(t);
  const request = { id: randomUUID(), version: "0.0.45", channel: "stable", fromVersion: "0.0.45", phase: "starting", previous: { schema: 1, channel: "stable", version: "0.0.45" } };
  await writeJson(paths.request, request);
  await writeJson(paths.selection, { schema: 1, version: request.version, channel: "stable", updateId: request.id, patchRevision: "a".repeat(64) });
  await assert.rejects(recoverUpdate(paths), /does not match/);
  assert.equal((await readJson(paths.request)).id, request.id);
});

test("snapshots cover only the migrating stores, not thread histories", async (t) => {
  const { paths } = await world(t);
  const userdata = path.join(paths.home, "userdata");
  await seedDatabase(path.join(userdata, "statev2.sqlite"), "migrating data");
  await seedDatabase(path.join(userdata, "threads.sqlite"), "thread history");
  await fs.mkdir(path.join(userdata, "cache"), { recursive: true });
  await seedDatabase(path.join(userdata, "cache/history.db"), "nested history");
  await snapshotDatabase(paths, "migrating-only", { fromDatabase: "statev2.sqlite", targetDatabase: "statev2.sqlite" });
  const backup = await readJson(path.join(paths.backup, "complete.json"));
  assert.deepEqual(backup.files, ["statev2.sqlite"]);
  assert.equal(await fs.readFile(path.join(paths.backup, "files/cache/history.db")).catch(() => null), null);
  assert.equal(await databaseContent(path.join(userdata, "threads.sqlite")), "thread history");
  await fs.writeFile(path.join(userdata, "statev2.sqlite"), "trial data");
  await restoreDatabase(paths, "migrating-only");
  assert.equal(await databaseContent(path.join(userdata, "statev2.sqlite")), "migrating data");
  assert.equal(await databaseContent(path.join(userdata, "threads.sqlite")), "thread history");
  assert.equal(await databaseContent(path.join(userdata, "cache/history.db")), "nested history");
});

test("snapshots default to the legacy and current stores without histories", async (t) => {
  const { paths } = await world(t);
  const userdata = path.join(paths.home, "userdata");
  for (const name of ["state.sqlite", "statev2.sqlite"]) await seedDatabase(path.join(userdata, name), "migrating " + name);
  await seedDatabase(path.join(userdata, "threads.sqlite"), "thread history");
  await snapshotDatabase(paths, "defaults");
  const backup = await readJson(path.join(paths.backup, "complete.json"));
  assert.deepEqual([...backup.files].sort(), ["state.sqlite", "statev2.sqlite"]);
});

test("interrupted successful cleanup never tries to roll back a removed snapshot", async (t) => {
  const { paths } = await world(t);
  await seedDatabase(path.join(paths.home, "userdata/statev2.sqlite"), "healthy data");
  const request = { id: randomUUID(), version: NIGHTLY, channel: "nightly", fromVersion: "0.0.45", phase: "committed", previous: { schema: 1, channel: "stable", version: "0.0.45" } };
  await snapshotDatabase(paths, request.id);
  await writeJson(paths.request, request);
  await writeJson(paths.selection, { schema: 1, channel: request.channel, version: request.version, updateId: request.id });
  // Simulate a crash after snapshot cleanup but before the terminal receipt.
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (to === paths.operation) throw new Error("interrupted terminal write");
    return rename(from, to);
  };
  try { await assert.rejects(finalizeCommit(paths, request), /interrupted terminal write/); }
  finally { fs.rename = rename; }
  await recoverUpdate(paths);
  assert.equal((await readSelection(paths)).version, NIGHTLY);
  assert.equal((await readJson(paths.operation)).phase, "succeeded");
  assert.equal(await databaseContent(path.join(paths.home, "userdata/statev2.sqlite")), "healthy data");
  assert.equal(await readJson(paths.request), null);
});

test("stopping during the commit window releases its timer promptly", async (t) => {
  const { paths, env } = await world(t);
  await seedDatabase(path.join(paths.home, "userdata/statev2.sqlite"), "original data");
  await fakeRuntime(paths, "0.0.45", "ready", true);
  await fakeRuntime(paths, NIGHTLY, "crash-after-commit");
  const sup = await supervisor(t, env, 2000, undefined, 8000);
  await requestTrial(paths, NIGHTLY);
  await waitFor(async () => (await fs.readFile(path.join(paths.home, "activated"), "utf8").catch(() => "")) === NIGHTLY);
  await new Promise(resolve => setTimeout(resolve, 50));
  sup.child.kill("SIGTERM");
  const exited = await Promise.race([sup.done.then(() => true), new Promise(resolve => { const timer=setTimeout(()=>resolve(false),1500);timer.unref(); })]);
  assert.equal(exited, true, "the health timer must not hold shutdown open");
});

test("interrupted rollback cleanup resumes without an already removed snapshot", async (t) => {
  const { paths } = await world(t);
  await seedDatabase(path.join(paths.home, "userdata/statev2.sqlite"), "original data");
  const request = { id: randomUUID(), version: NIGHTLY, channel: "nightly", fromVersion: "0.0.45", phase: "committed", previous: { schema: 1, channel: "stable", version: "0.0.45" } };
  await snapshotDatabase(paths, request.id);
  await writeJson(paths.request, request);
  await writeJson(paths.selection, { schema: 1, channel: request.channel, version: request.version, updateId: request.id });
  const rm = fs.rm;
  fs.rm = async (file, options) => {
    await rm(file, options);
    if (file === paths.backup) throw new Error("interrupted rollback cleanup");
  };
  try { await assert.rejects(rollbackCommit(paths, request, "early exit"), /interrupted rollback cleanup/); }
  finally { fs.rm = rm; }
  await recoverUpdate(paths);
  assert.equal((await readSelection(paths)).version, "0.0.45");
  assert.equal((await readJson(paths.operation)).phase, "rolled-back");
  assert.equal(await databaseContent(path.join(paths.home, "userdata/statev2.sqlite")), "original data");
  assert.equal(await readJson(paths.request), null);
});
