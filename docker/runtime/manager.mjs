import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { unpackRelease, executableVersion, chatterSlice, latestReleaseVersion, upstreamReleasesUntil } from "./releases.mjs";
import { packageRelease, releaseForVersion } from "./distribution.mjs";
import { PATCH_REVISION } from "./distribution-spec.mjs";
import { injectSetupBridge } from "./client-shell.mjs";
import { CHANNELS, channelOf, exactVersion, databaseName, validScopes, runtimePaths, runtimeLauncherProtocol, readJson, writeJson, readSelection, selectedRuntime, releaseDirectory, operationBusy } from "./state.mjs";
// The checkout and image deliberately have different infrastructure prefixes.
const localHarness = new URL("../harness/", import.meta.url);
const harnessBase = existsSync(new URL("version.mjs", localHarness)) ? localHarness : new URL("file:///opt/t3-harness/");
const [{ compareVersions }, { acquireLock, liveHolder }, { createFs }] = await Promise.all([
  import(new URL("version.mjs", harnessBase)), import(new URL("lock.mjs", harnessBase)), import(new URL("io.mjs", harnessBase)),
]);
export { databaseBusy, operationBusy } from "./state.mjs";
export { supervisedChild } from "./supervision.mjs";

const execute = promisify(execFile);
export { executableVersion } from "./releases.mjs";
export { packageRelease } from "./distribution.mjs";
const errorText = (error) => String(error?.message ?? error).slice(0, 400);
// CI builds the compatible feed from a scheduled run that GitHub often starts
// hours late, while upstream ships Nightly several times a day. Being behind
// is only worth a warning once a newer upstream release has waited this long.
export const FEED_LAG_GRACE_MS = 24 * 60 * 60_000;

/**
 * How long the feed's `offered` version has trailed upstream's `latest`.
 * `since` is the earliest publication time among the releases in between
 * that the scan saw. `unknown` explains why that can't be trusted, so Setup
 * reports an incomplete check rather than hiding a stuck feed or claiming a
 * delay it never measured. A release past the grace is a delay either way.
 *
 * The scan reads at most 100 releases, and a Stable list mixes in Nightly
 * builds, so the previous Stable can lie beyond it. Upstream versions only
 * move forward in time, so the releases the scan did see include the oldest
 * missing one whenever it found any.
 */
export async function upstreamLag(channel, offered, latest, options) {
  const { releases, complete } = await upstreamReleasesUntil(channel, offered, options);
  // Only releases up to upstream's own latest marker: CI builds that marker.
  const missing = releases.filter((release) => compareVersions(release.version, offered) > 0 && compareVersions(release.version, latest) <= 0);
  const times = missing.map((release) => release.publishedAt).filter((time) => time !== null);
  const since = times.length ? Math.min(...times) : null;
  const unknown = times.length < missing.length ? "GitHub did not say when a newer release was published."
    : missing.length ? null
    : complete ? "GitHub's release list does not include the newer release yet."
    : `GitHub's release list did not reach T3 Code ${offered}.`;
  return { since, unknown };
}

/** Ask the release's own CLI which data store it opens, in a disposable home. */
export async function discoverRuntime(binary, paths, { run = execute, env = process.env } = {}) {
  await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
  const probe = await fs.mkdtemp(path.join(paths.root, ".database-probe-"));
  try {
    const issued = await run(binary, ["auth", "session", "issue", "--ttl", "1m", "--subject", "t3-container-probe", "--json"], { env: { ...env, T3CODE_HOME: probe }, timeout: 30_000 });
    const session = JSON.parse(chatterSlice(issued.stdout) ?? "");
    const scopes = session.permissions ?? session.scopes;
    if (!validScopes(scopes) || !scopes.length) throw new Error("Could not identify this release's supported device permissions safely.");
    const names = (await fs.readdir(path.join(probe, "userdata"))).filter(databaseName);
    if (names.length !== 1) throw new Error("Could not identify this release's authentication database safely.");
    return { database: names[0], scopes };
  } finally { await fs.rm(probe, { recursive: true, force: true }); }
}

export async function installRelease(paths, release, { fetcher = fetch, run = execute, env = process.env, bridge = "/usr/local/share/t3-client/setup-bridge.js", onPhase = async () => {} } = {}) {
  const destination = releaseDirectory(paths, release);
  const preflight = async (binary) => {
    const launcherProtocol = await runtimeLauncherProtocol(binary);
    const version = await run(binary, ["--version"], { timeout: 30_000 });
    if (executableVersion(version.stdout) !== release.version) throw new Error(`The executable reports a different T3 Code version (${version.stdout.trim().slice(0, 160)}).`);
    const result = await run(binary, ["__service-preflight", "--database-path", path.join(paths.home, "userdata/statev2.sqlite"), "--launcher-protocol", String(launcherProtocol)], { timeout: 30_000 });
    const ready = JSON.parse(result.stdout.trim());
    if (ready.status !== "ready" || ready.version !== release.version || ready.launcherProtocol !== launcherProtocol) throw new Error(ready.reason || "This release requires a newer container supervisor.");
  };
  const cached = await readJson(path.join(destination, ".installed.json"));
  if (cached?.version === release.version) {
    if (release.patchRevision && cached.patchRevision !== release.patchRevision) throw new Error("The cached runtime has a different integration patch.");
    await preflight(path.join(destination, "t3"));
    if (!cached.database || !validScopes(cached.scopes)) await writeJson(path.join(destination, ".installed.json"), { ...cached, ...await discoverRuntime(path.join(destination, "t3"), paths, { run, env }) });
    return destination;
  }
  await fs.mkdir(paths.versions, { recursive: true, mode: 0o700 });
  const stage = await fs.mkdtemp(path.join(paths.versions, ".staging-"));
  try {
    await onPhase("downloading");
    const unpacked = await unpackRelease(stage, release, { fetcher, run });
    await onPhase("verifying");
    const binary = path.join(unpacked, "t3");
    await preflight(binary);
    const shellPath = path.join(unpacked, "client/index.html");
    const shell = await fs.readFile(shellPath, "utf8");
    const script = await fs.readFile(bridge, "utf8");
    await fs.writeFile(shellPath, injectSetupBridge(shell, script));
    const capabilities = await discoverRuntime(binary, paths, { run, env });
    await writeJson(path.join(unpacked, ".installed.json"), { version: release.version, integrity: release.integrity, package: release.name, ...(release.patchRevision ? { patchRevision: release.patchRevision, distributionDigest: release.distributionDigest ?? null, manifestDigest: release.manifestDigest ?? null } : {}), ...capabilities });
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await fs.rename(unpacked, destination);
    return destination;
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}

export function createRuntimeManager({ env = process.env, fetcher = fetch, now = Date.now, install = installRelease, supervised = () => false, restart = async () => {}, onEvent = () => {} } = {}) {
  const paths = runtimePaths(env);
  const lockContext = { fs: createFs(), lockPath: path.join(paths.root, "update.lock"), pid: process.pid, now: Date.now, lockStaleMs: 15 * 60_000 };
  let checking = null;
  let releases = null;
  let preparing = false;
  let loading = null;
  const load = () => (loading ??= (async () => {
    releases = await readJson(paths.releases, { checkedAt: null, channels: {} }).catch(() => ({ checkedAt: null, channels: {} }));
    releases.channelCheckedAt ??= {};
  })());
  const check = async ({ channel } = {}) => {
    if (channel !== undefined && !CHANNELS.includes(channel)) throw new Error("Choose Stable or Nightly.");
    checking ??= (async () => {
      await load();
      // One check reads each GitHub release page once, whichever lookup asks first.
      const github = { fetcher, pages: new Map() };
      const results = await Promise.all(CHANNELS.map(async (channel) => {
        const [release, upstream] = await Promise.allSettled([
          packageRelease(channel, { fetcher }), latestReleaseVersion(channel, github),
        ]);
        // Only a feed that is behind needs to know for how long.
        const behind = release.status === "fulfilled" && upstream.status === "fulfilled" && compareVersions(upstream.value, release.value.version) > 0;
        const [lag] = behind ? await Promise.allSettled([upstreamLag(channel, release.value.version, upstream.value, github)]) : [null];
        return [release, upstream, lag];
      }));
      const errors = {}, warnings = {}, warningKinds = {};
      results.forEach(([release, upstream, lag], index) => {
        const channel = CHANNELS[index];
        if (release.status === "rejected") {
          errors[channel] = errorText(release.reason);
          return;
        }
        releases.channels[channel] = release.value;
        if (upstream.status === "rejected") {
          warnings[channel] = `Could not check upstream releases. ${errorText(upstream.reason)}`;
          warningKinds[channel] = "upstream";
        } else if (lag?.status === "fulfilled" && lag.value.since !== null && now() - lag.value.since > FEED_LAG_GRACE_MS) {
          warnings[channel] = `Upstream T3 Code ${upstream.value} is available. This image's compatible runtime feed offers ${release.value.version} and has been behind upstream for more than a day. Update the Docker image or wait for a compatible runtime build.`;
          warningKinds[channel] = "feed-behind";
        } else if (lag && (lag.status === "rejected" || lag.value.unknown)) {
          warnings[channel] = `Upstream T3 Code ${upstream.value} is available, but Setup could not tell how long this image's compatible runtime feed (${release.value.version}) has been behind. ${errorText(lag.status === "rejected" ? lag.reason : lag.value.unknown)}`;
          warningKinds[channel] = "upstream";
        } else releases.channelCheckedAt[channel] = now();
      });
      releases.errors = errors;
      releases.warnings = warnings;
      releases.warningKinds = warningKinds;
      releases.checkedAt = now();
      await writeJson(paths.releases, releases);
      return { ...releases };
    })().finally(() => { checking = null; });
    const result = await checking;
    channel ??= (await readSelection(paths)).channel;
    return { ...result, error: result.errors[channel] ?? null, warning: result.warnings[channel] ?? null, warningKind: result.warningKinds[channel] ?? null };
  };
  const status = async () => {
    await load();
    const selection = await readSelection(paths);
    const runtime = await selectedRuntime(paths, selection);
    let operation = await readJson(paths.operation);
    if (operationBusy(operation) && !preparing && !await liveHolder(lockContext) && !await readJson(paths.request)) {
      operation = selection.updateId === operation.id
        ? { ...operation, phase: "succeeded", finishedAt: Date.now() }
        : { ...operation, phase: "interrupted", error: "Setup stopped during the download. The running version was kept; retry when ready." };
      await writeJson(paths.operation, operation);
    }
    const hasHistory = (name) => fs.access(path.join(paths.home, "userdata", name)).then(() => true, () => false);
    const separateHistory = await hasHistory("state.sqlite") && await hasHistory("statev2.sqlite");
    return { ...selection, version: runtime.version, patchRevision: runtime.patchRevision, expectedPatchRevision: PATCH_REVISION, bundled: runtime.bundled, separateHistory, releases: releases.channels, checkedAt: releases.channelCheckedAt[selection.channel] ?? null, checking: Boolean(checking), checkError: releases.errors?.[selection.channel] ?? null, checkWarning: releases.warnings?.[selection.channel] ?? null, checkWarningKind: releases.warnings?.[selection.channel] ? releases.warningKinds?.[selection.channel] ?? null : null, operation, supported: supervised() };
  };
  const update = async ({ channel, version } = {}) => {
    if (!CHANNELS.includes(channel) || !exactVersion(version) || channelOf(version) !== channel) return { http: 400, body: { ok: false, error: "Choose a published Stable or Nightly release." } };
    if (!supervised()) return { http: 409, body: { ok: false, error: "This T3 Code process is not managed by the container supervisor." } };
    if (preparing) return { http: 409, body: { ok: false, error: "A T3 Code update is already in progress." } };
    // Reserve synchronously, before filesystem reads can yield to another request.
    preparing = true;
    let operation;
    let lock;
    try {
      lock = await acquireLock(lockContext, { id: "t3", operation: "update" });
      if (!lock.acquired) throw new Error(lock.error || "A T3 Code update is already in progress.");
      if (await readJson(paths.request)) throw new Error("A T3 Code update is already in progress.");
      const selection = await readSelection(paths);
      const current = await selectedRuntime(paths, selection);
      if (!exactVersion(current.version)) throw new Error("This bundled T3 Code build cannot be upgraded in place. Use a Stable or Nightly container build first.");
      if (channel === selection.channel && compareVersions(version, current.version) < 0) throw new Error("Update will not downgrade the current T3 Code version.");
      if (version === current.version && channel === selection.channel && current.patchRevision === PATCH_REVISION) { preparing = false; await lock.release(); return { http: 200, body: { ok: true, current: true } }; }
      const integrationOnly = version === current.version && channel === selection.channel;
      operation = { id: randomUUID(), phase: "checking", channel, version, fromVersion: current.version, startedAt: Date.now() };
      await writeJson(paths.operation, operation);
      const phase = async (name) => { operation.phase = name; await writeJson(paths.operation, operation); };
      void (async () => {
        try {
          const release = integrationOnly ? await releaseForVersion(version, { fetcher }) : await packageRelease(channel, { fetcher });
          if (release.version !== version) throw new Error("A newer release was published. Check for updates again before installing.");
          const directory = await install(paths, release, { fetcher, env, bridge: env.T3_SETUP_BRIDGE, onPhase: phase });
          const installed = await readJson(path.join(directory, ".installed.json"));
          const previous = current.database && current.scopes ? current : await discoverRuntime(current.binary, paths, { env });
          if (!databaseName(installed.database) || !validScopes(installed.scopes)) throw new Error("The staged release has no valid authentication capabilities.");
          operation = { ...operation, ...(release.patchRevision ? { patchRevision: release.patchRevision } : {}), fromDatabase: previous.database, targetDatabase: installed.database, fromScopes: previous.scopes, targetScopes: installed.scopes };
          if (!supervised()) throw new Error("T3 Code stopped while the update was downloading. The saved selection was kept.");
          await phase("stopping");
          await writeJson(paths.request, { ...operation, previous: selection });
          await restart();
          onEvent("t3.updating", `Updating T3 Code to ${version}`);
        } catch (error) {
          await fs.rm(paths.request, { force: true });
          operation = { ...operation, phase: "failed", error: errorText(error), finishedAt: Date.now() };
          await writeJson(paths.operation, operation);
        } finally { preparing = false; await lock.release(); }
      })().catch((error) => console.error("[t3-update]", errorText(error)));
      return { http: 202, body: { ok: true, operation } };
    } catch (error) { preparing = false; await lock?.release?.(); return { http: 409, body: { ok: false, error: errorText(error) } }; }
  };
  return { paths, status, check, update };
}
