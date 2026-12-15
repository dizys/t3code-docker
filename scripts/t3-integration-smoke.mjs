// Trial the patch against upstream or upgrade a previously shipped nightly.
// Every server, session, project and database belongs to a disposable home.
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createGatewayT3 } from "../docker/setup/gateways/t3.mjs";
import { createT3Api } from "../docker/setup/t3-api.mjs";
import { distributionIndex, fromIndex } from "../docker/runtime/distribution.mjs";
import { compareVersions } from "../docker/harness/version.mjs";
import { createRuntimeManager, installRelease } from "../docker/runtime/manager.mjs";
import { releaseForVersion, unpackRelease, archiveStem } from "../docker/runtime/releases.mjs";
import { runtimePaths, readJson, readSelection, selectedRuntime, writeJson } from "../docker/runtime/state.mjs";
import { PATCH_REVISION, distributionBlob } from "../docker/runtime/distribution-spec.mjs";
import { nativeRegistry } from "../tests/fixtures/native-registry.mjs";
import { verifyGatewayQuota } from "./lib/gateway-quota-smoke.mjs";

const execute = promisify(execFile), binary = path.resolve(process.argv[2]);
const manifest = JSON.parse(await fs.readFile(path.join(path.dirname(binary), "package.json"), "utf8"));
assert.equal(manifest.containerPatch?.revision, PATCH_REVISION);
const version = manifest.version;
const baseline = "0.1.16-nightly.20261211.6068";
const migration = process.argv[4] === "--older-nightly";
if (migration && process.env.GITHUB_EVENT_NAME === "workflow_dispatch" && compareVersions(version, baseline) <= 0) {
  console.log(`Historical rebuild ${version} predates the migration from ${baseline}.`);
  process.exit(0);
}
const root = await fs.mkdtemp(path.join(os.tmpdir(), "t3-integration-smoke-"));
let supervisor, stopped, api;
try {
  const home = path.join(root, "home"), workspace = path.join(root, "Work spaces 世界");
  const shims = path.join(root, "shims"), shell = path.join(root, "bash"), browserReceipt = path.join(root, "browser-helper");
  await fs.mkdir(home); await fs.mkdir(workspace); await fs.mkdir(shims);
  // Reproduce the shadowing that happens during the native server's login-shell probe.
  await fs.writeFile(shell, '#!/bin/sh\nexport PATH="$T3_SMOKE_SHIMS:$PATH"\nexec /bin/bash --noprofile --norc "$@"\n', { mode: 0o755 });
  await fs.writeFile(path.join(shims, "node"), `#!/bin/sh
if [ "\${4:-}" = "https://example.invalid/t3-antigravity-browser-preflight" ]; then
  echo 'No Node version is selected' >&2
  exit 1
fi
exec "$T3_INFRA_NODE" "$@"
`, { mode: 0o755 });
  const env = { PATH: process.env.PATH, SHELL: shell, LANG: "C.UTF-8", HOME: home, T3CODE_HOME: path.join(home, ".t3"), T3_WORKSPACE: workspace,
    T3_INFRA_NODE: process.execPath, T3_SMOKE_SHIMS: shims, T3_SMOKE_BROWSER_RECEIPT: browserReceipt,
    T3_RUN_DIR: path.join(root, "run"), XDG_CONFIG_HOME: path.join(home, ".config"),
    CODEX_HOME: path.join(home, ".codex"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"), GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  env.T3_SETUP_BRIDGE = new URL("../docker/t3-client/setup-bridge.js", import.meta.url).pathname;
  env.T3_INFRA_BINARY = binary;
  if (!migration) {
    const original = path.join(root, "upstream"); await fs.mkdir(original);
    env.T3_INFRA_BINARY = path.join(await unpackRelease(original, await releaseForVersion(version)), "t3");
  }
  const paths = runtimePaths(env);
  if (migration) {
    const digest = "sha256:f8aa3bf5f11a1ce0532cf8325f9fc36d04803b9a56469b7e8bc362ccb2d57327";
    const index = await distributionIndex(digest, { expectedPatch: null });
    assert.equal(index.digest, digest);
    assert.equal(index.version, baseline);
    assert.ok(version.includes("-nightly.") && compareVersions(version, index.version) > 0);
    const release = await fromIndex(index, { fetcher: fetch, arch: process.arch });
    await installRelease(paths, { ...release, compatibleFeed: true }, { env, bridge: env.T3_SETUP_BRIDGE });
    await writeJson(paths.selection, { schema: 1, channel: "nightly", version: index.version, patchRevision: release.patchRevision });
  }
  const initial = await selectedRuntime(paths);
  await fs.writeFile(env.GIT_CONFIG_GLOBAL, "[user]\n name = Integration smoke\n email = smoke@example.test\n");
  const issued = await execute(initial.binary, ["auth", "session", "issue", "--ttl", "5m", "--subject", "integration-smoke", "--json"], { env, timeout: 60_000 });
  const session = JSON.parse(issued.stdout.slice(issued.stdout.indexOf("{")));
  const reserve = net.createServer();
  await new Promise((resolve, reject) => { reserve.once("error", reject); reserve.listen(0, "127.0.0.1", resolve); });
  const port = reserve.address().port; await new Promise((resolve) => reserve.close(resolve));
  const log = await fs.open(path.join(root, "supervisor.log"), "wx", 0o600);
  const args = ["serve", "--host", "127.0.0.1", "--port", String(port), "--no-browser", workspace];
  // The checksum-verified public archive omits a manifest. Its exact source
  // tag's protocol was recorded by the matching patched build under test.
  const driver = `import {runSupervisor} from ${JSON.stringify(new URL("../docker/runtime/supervisor.mjs", import.meta.url).href)}; process.exitCode=await runSupervisor(${JSON.stringify(args)}, ${JSON.stringify({ bundledLauncherProtocol: manifest.containerPatch.launcherProtocol ?? 3 })});`;
  supervisor = spawn(process.execPath, ["--input-type=module", "-e", driver], { env, stdio: ["ignore", log.fd, log.fd] });
  stopped = new Promise((resolve, reject) => { supervisor.once("exit", resolve); supervisor.once("error", reject); });
  await log.close();
  api = createT3Api({ url: `ws://127.0.0.1:${port}/ws`, issueSession: async () => session, renewWithinMs: 0, connectTimeoutMs: 1000 });
  const until = async (read) => {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      if (supervisor.exitCode !== null) throw new Error(`The native integration supervisor exited with code ${supervisor.exitCode} before readiness.`);
      try { const value = await read(); if (value) return value; } catch { /* startup reconnect */ }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("The native integration smoke did not finish within its deadline.");
  };
  const before = await until(() => api.call("server.getConfig", {}));
  assert.equal(before.newProjectsRoot, migration ? workspace : path.join(env.T3CODE_HOME, "projects"));
  // Gateways rest on these exact calls, and on T3 redacting what it was given.
  const gatewayT3 = createGatewayT3(api), gatewayInstance = "codex_gw_smoke", gatewaySecret = "sk-integration-smoke";
  const customModels = ["smoke-model"];
  await gatewayT3.upsert(gatewayInstance, { driver: "codex", displayName: "Codex · Smoke", enabled: false, environment: [{ name: "T3_GATEWAY_KEY", value: gatewaySecret, sensitive: true }, { name: "PLAIN", value: "", sensitive: false }], config: { customModels } });
  await gatewayT3.setModelsHidden([{ provider: gatewayInstance, model: "smoke-hidden", hidden: true }]);
  const gatewayRead = await until(async () => { const state = await gatewayT3.read(); return state.instances[gatewayInstance] && state; });
  const [gatewayKey, gatewayPlain] = gatewayRead.instances[gatewayInstance].environment;
  assert.deepEqual([gatewayKey.value, gatewayKey.sensitive, gatewayKey.valueRedacted], ["", true, true], "T3 redacts a sensitive value on the way out");
  assert.equal(gatewayPlain.value, "", "T3 keeps an explicitly empty value");
  assert.equal(gatewayRead.customModelCapabilityOverrides, migration);
  assert.equal(gatewayRead.gatewayModelLimits, migration);
  assert.deepEqual(gatewayRead.instances[gatewayInstance].config.customModels, customModels);
  assert.deepEqual(gatewayRead.preferences[gatewayInstance].hiddenModels, ["smoke-hidden"]);
  await fs.access(path.join(env.T3CODE_HOME, "userdata/secrets", `provider-env-${Buffer.from(gatewayInstance).toString("base64url")}-${Buffer.from("T3_GATEWAY_KEY").toString("base64url")}.bin`));
  assert.ok(!(await fs.readFile(path.join(env.T3CODE_HOME, "userdata/settings.json"), "utf8")).includes(gatewaySecret), "the secret isn't in settings.json");

  // Limits rest on T3 taking a hub through settings, its key as a secret that a redacted value keeps.
  const hubId = "cliproxy-smoke", hubKey = "hub-integration-smoke";
  await gatewayT3.setHub(hubId, { kind: "cliproxy", label: "Smoke", url: "http://127.0.0.1:9", managementKey: hubKey, enabled: false });
  const hubRead = await until(async () => { const state = await gatewayT3.read(); return state.hubSources[hubId] && state; });
  assert.equal(hubRead.hubs, true, "T3 reports hubs in its settings");
  assert.notEqual(hubRead.hubSources[hubId].managementKey, hubKey, "T3 redacts a management key on the way out");
  assert.ok(!(await fs.readFile(path.join(env.T3CODE_HOME, "userdata/settings.json"), "utf8")).includes(hubKey), "the management key isn't in settings.json");
  const hubSecret = path.join(env.T3CODE_HOME, "userdata/secrets", `usage-limit-source-${Buffer.from(hubId).toString("base64url")}.bin`);
  await fs.access(hubSecret);
  assert.ok(Array.isArray(await gatewayT3.hubReports({ timeoutMs: 15_000 })), "T3 sends hub reports on its config stream");
  await gatewayT3.setHub(hubId, { ...hubRead.hubSources[hubId], label: "Renamed" });
  await until(async () => (await gatewayT3.read()).hubSources[hubId]?.label === "Renamed");
  await fs.access(hubSecret);
  await gatewayT3.setHub(hubId, null);
  await until(async () => !(await gatewayT3.read()).hubSources[hubId]);
  await gatewayT3.remove(gatewayInstance);
  assert.equal((await gatewayT3.read()).instances[gatewayInstance], undefined);
  const connectFacts = async (executable) => {
    const output = await execute(executable, ["connect", "status", "--json"], { env, timeout: 60_000 });
    const result = JSON.parse(output.stdout.slice(output.stdout.indexOf("{")));
    return { desired: result.desired, authenticated: result.authenticated, linked: result.linked,
      relayClient: { status: result.relayClient?.status, version: result.relayClient?.version } };
  };
  const connectBefore = await connectFacts(initial.binary);
  const existing = await api.call("projects.createNew", { name: "Existing project" });
  const identityBefore = await (await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`)).json();

  const archive = process.argv[3] || path.join(root, "patched.tar.gz");
  if (!process.argv[3]) {
    const stem = archiveStem(version);
    await fs.symlink(path.dirname(binary), path.join(root, stem), "dir");
    await execute("tar", ["-h", "--use-compress-program=gzip -1", "-cf", archive, "-C", root, stem], { timeout: 60_000 });
  }
  const bytes = await fs.readFile(archive), hash = createHash("sha256").update(bytes).digest("hex");
  const registry = nativeRegistry({ stable: version.includes("nightly") ? null : version, nightly: version.includes("nightly") ? version : null, layerDigest: `sha256:${hash}`, layerSize: bytes.length });
  const fetcher = (url, options) => url === distributionBlob(`sha256:${hash}`) ? Promise.resolve(new Response(bytes, { headers: { "content-length": String(bytes.length) } })) : registry.fetcher(url, options);
  const manager = createRuntimeManager({ env, fetcher, supervised: () => true, install: undefined,
    restart: async () => { await fs.writeFile(path.join(paths.run, "restart"), "requested"); process.kill(Number(await fs.readFile(path.join(paths.run, "t3.pid"), "utf8")), "SIGTERM"); } });
  const channel = version.includes("nightly") ? "nightly" : "stable";
  if (channel === "nightly" && !migration) await writeJson(paths.selection, { schema: 1, channel, version: null });
  const update = async () => {
    const answer = await manager.update({ channel, version });
    assert.equal(answer.http, 202, answer.body.error);
    return answer.body.operation.id;
  };
  const phase = async (id, expected) => {
    const result = await until(async () => {
      const op = await readJson(paths.operation);
      return op?.id === id && [expected, "succeeded", "failed", "rolled-back"].includes(op.phase) && op;
    });
    assert.equal(result.phase, expected, result.error);
    return result;
  };
  const previous = await readSelection(paths);
  const trial = await update();
  const { targetDatabase } = await phase(trial, "committed");
  api.reset();
  assert.equal((await until(() => api.call("server.getConfig", {}))).newProjectsRoot, workspace);
  assert.equal((await readSelection(paths)).updateId, trial);
  const pid = Number(await fs.readFile(path.join(paths.run, "t3.pid"), "utf8"));
  assert.equal(await fs.realpath(`/proc/${pid}/exe`), (await selectedRuntime(paths)).binary);
  const database = path.join(paths.home, "userdata", targetDatabase);
  await fs.access(database);
  const live = new DatabaseSync(database, { timeout: 5000 });
  live.exec("CREATE TABLE ci_rollback_probe (id INTEGER)");
  live.close();
  process.kill(pid, "SIGKILL");
  await phase(trial, "rolled-back");
  assert.deepEqual(await readSelection(paths), previous);
  api.reset();
  assert.equal((await until(() => api.call("server.getConfig", {}))).newProjectsRoot, before.newProjectsRoot);
  const restored = new DatabaseSync(database, { readOnly: true });
  assert.equal(restored.prepare("SELECT name FROM sqlite_schema WHERE name='ci_rollback_probe'").get(), undefined);
  restored.close();
  assert.equal(await readJson(paths.request), null);
  const recovered = await (await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`)).json();
  assert.equal(recovered.environmentId, identityBefore.environmentId);
  assert.equal(recovered.serverVersion, identityBefore.serverVersion);
  assert.equal((await selectedRuntime(paths)).binary, initial.binary);
  assert.match(await fs.readFile(path.join(existing.workspaceRoot, "README.md"), "utf8"), /Existing project/);
  console.log("The candidate crashed after activation. The previous server accepted the original session.");
  await phase(await update(), "succeeded");
  assert.equal((await readSelection(paths)).patchRevision, PATCH_REVISION);
  api.reset();
  const after = await until(() => api.call("server.getConfig", {}));
  await verifyGatewayQuota({ api, gatewayT3, until });
  assert.equal(after.newProjectsRoot, workspace);
  // Exercise the real native preflight and both CLI phases without a Google account.
  const antigravity = path.join(root, "agy");
  const antigravityInstance = "antigravity-browser-smoke";
  const fixture = fileURLToPath(new URL("./fixtures/antigravity-acp.mjs", import.meta.url));
  await fs.writeFile(antigravity, `#!/bin/sh\nexec "$T3_INFRA_NODE" '${fixture.replaceAll("'", "'\"'\"'")}' "$@"\n`, { mode: 0o755 });
  await gatewayT3.upsert(antigravityInstance, { driver: "antigravity", enabled: true, config: { binaryPath: antigravity }, environment: [
    { name: "NODE_CHANNEL_FD", value: "9", sensitive: false },
    { name: "NODE_CHANNEL_SERIALIZATION_MODE", value: "json", sensitive: false },
  ] });
  await until(() => api.first("provider.auth.subscribe", { instanceId: antigravityInstance }));
  const authInput = { instanceId: antigravityInstance };
  const first = await api.call("provider.auth.start", authInput);
  const waitForCode = async (flowId) => {
    const state = await until(async () => {
      const current = await api.first("provider.auth.subscribe", authInput);
      return current.flowId === flowId && ["waiting", "failed"].includes(current.phase) && current;
    });
    assert.equal(state.phase, "waiting", state.message ?? "");
    return state;
  };
  await waitForCode(first.flowId);
  const cancelled = await api.call("provider.auth.cancel", { ...authInput, flowId: first.flowId });
  assert.equal(cancelled.phase, "cancelled");
  // Upstream's state omits the optional interaction key once none is offered.
  assert.equal(cancelled.interaction ?? null, null);
  const { flowId } = await api.call("provider.auth.start", authInput);
  const challenge = await waitForCode(flowId);
  assert.equal(new URL(challenge.authorizationUrl).searchParams.get("redirect_uri"), "https://antigravity.google/oauth-callback");
  assert.deepEqual(challenge.interaction.fields, [{ name: "code", label: "Code from the Antigravity page", secret: false }]);
  const respond = (code) => api.call("provider.auth.respond", { ...authInput, flowId,
    interactionId: challenge.interaction.id, response: { type: "credentials", values: { code } } });
  await assert.rejects(respond("wrong\nline"), /Paste the code from the Antigravity page/);
  await respond("fixture-authorization-code");
  const signedIn = await until(async () => {
    const state = await api.first("provider.auth.subscribe", authInput);
    return ["succeeded", "failed"].includes(state.phase) && state;
  });
  assert.equal(signedIn.phase, "succeeded", signedIn.message ?? "");
  assert.equal(signedIn.interaction, null);
  const [browserCommand, fd, serializationMode] = (await until(() => fs.readFile(browserReceipt, "utf8"))).trimEnd().split("\n");
  assert.ok(browserCommand.startsWith(`'${process.execPath}' '-e' `), "Antigravity uses the image Node even when PATH prefers a broken shim");
  assert.deepEqual([fd, serializationMode], ["unset", "unset"], "The Antigravity subprocess receives no launcher IPC metadata");
  // The new capability contract belongs to the patched server, not upstream.
  assert.equal((await gatewayT3.read()).customModelCapabilityOverrides, true, "the selected patched runtime advertises capability overrides");
  assert.equal((await gatewayT3.read()).gatewayModelLimits, true, "the upgraded runtime advertises gateway context-limit support");
  const richCustomModels = [{ slug: "smoke-model", capabilities: { optionDescriptors: [{ id: "reasoningEffort", label: "Reasoning", type: "select", options: [{ id: "ultra", label: "ultra" }] }] } }, { slug: "smoke-unknown", capabilities: { optionDescriptors: [] } }];
  await gatewayT3.upsert(gatewayInstance, { driver: "codex", displayName: "Codex · Smoke", enabled: false, config: { customModels: richCustomModels } });
  const patchedGatewayRead = await until(async () => { const state = await gatewayT3.read(); return state.instances[gatewayInstance] && state; });
  assert.deepEqual(patchedGatewayRead.instances[gatewayInstance].config.customModels, richCustomModels, "the patched runtime preserves explicit and empty model capabilities");
  await gatewayT3.remove(gatewayInstance);
  assert.equal((await gatewayT3.read()).instances[gatewayInstance], undefined);
  const created = await api.call("projects.createNew", { name: "Workspace project" });
  assert.equal(created.workspaceRoot, path.join(workspace, "workspace-project"));
  assert.match(await fs.readFile(path.join(existing.workspaceRoot, "README.md"), "utf8"), /Existing project/);
  const identityAfter = await (await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`)).json();
  assert.equal(identityAfter.environmentId, identityBefore.environmentId);
  assert.equal(identityBefore.serverVersion, migration ? previous.version : version);
  assert.equal(identityAfter.serverVersion, version);
  assert.deepEqual(await connectFacts((await selectedRuntime(paths)).binary), connectBefore, "The integration must retain upstream's public Connect capability and relay discovery");
  console.log(JSON.stringify({ from: identityBefore.serverVersion, to: version, patchRevision: PATCH_REVISION, identityPreserved: true, originalSessionPreserved: true, existingProjectsPreserved: true, newProjectInWorkspace: true, connectPreserved: true, antigravityBrowserPreflight: true, antigravityTerminalSignIn: true }));
} finally {
  api?.close();
  if (supervisor && supervisor.exitCode === null) {
    supervisor.kill("SIGTERM"); let timeout;
    await Promise.race([stopped, new Promise((resolve) => { timeout = setTimeout(() => { supervisor.kill("SIGKILL"); resolve(); }, 15_000); })]); clearTimeout(timeout);
  }
  await fs.rm(root, { recursive: true, force: true });
}
