import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createProviderIntegration } from "../docker/provider-integration/index.mjs";
import { LAUNCHERS, launcherPathFor, launcherScript } from "../docker/provider-integration/launchers.mjs";
import { PROVIDERS, driverFor, idFor } from "../docker/provider-integration/providers.mjs";
import {
  applyManaged,
  baseDirFor,
  clearManaged,
  settingsPathFor,
  statePathFor,
  writeFileAtomic,
} from "../docker/provider-integration/settings.mjs";

const HOME = "/home/t3";
const BASE = "/home/t3/.t3";
const SETTINGS = "/home/t3/.t3/userdata/settings.json";
const STATE = "/home/t3/.t3/provider-integration.json";
const LAUNCHER_DIR = "/home/t3/.local/share/t3-harness/launchers";
const launcher = (id) => launcherPathFor(LAUNCHER_DIR, id);

function memoryFs(initial = {}) {
  const files = new Map(Object.entries(initial));
  const modes = new Map();
  const dirs = new Set();
  return {
    files,
    modes,
    dirs,
    async readFile(file) {
      if (!files.has(file)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return files.get(file);
    },
    async writeFile(file, data, options) {
      files.set(file, String(data));
      if (options?.mode) modes.set(file, options.mode);
    },
    async mkdir(dir) {
      dirs.add(dir);
    },
    async rename(from, to) {
      if (!files.has(from)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      files.set(to, files.get(from));
      files.delete(from);
      if (modes.has(from)) modes.set(to, modes.get(from));
      modes.delete(from);
    },
    async rm(file) {
      files.delete(file);
    },
    async stat(file) {
      if (!files.has(file) && !dirs.has(file)) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return { isFile: () => files.has(file) };
    },
    async exists(file) {
      return files.has(file) || dirs.has(file);
    },
  };
}

function fact(id, { runnable = false, executable = null } = {}) {
  return { id, runnable, executable, installed: runnable };
}

function fakeHarness(facts) {
  return {
    async status() {
      return { harnesses: facts, degraded: [] };
    },
  };
}

const json = (fs, file) => JSON.parse(fs.files.get(file));

test("provider mapping covers the managed harnesses and their T3 driver kinds", () => {
  assert.deepEqual(
    PROVIDERS.map((provider) => provider.id),
    ["claude", "codex", "opencode", "grok", "cursor", "muse", "pi", "copilot", "fx", "kiro"],
  );
  assert.equal(driverFor("claude"), "claudeAgent");
  assert.equal(driverFor("cursor"), "cursor");
  assert.equal(idFor("claudeAgent"), "claude");
  assert.equal(idFor("nope"), null);
});

test("paths follow T3CODE_HOME and fall back to the home dotfile", () => {
  assert.equal(baseDirFor({}, HOME), path.join(HOME, ".t3"));
  assert.equal(baseDirFor({ T3CODE_HOME: "/data/t3" }, HOME), "/data/t3");
  assert.equal(baseDirFor({ T3CODE_HOME: "  " }, HOME), path.join(HOME, ".t3"));
  assert.equal(settingsPathFor(BASE), SETTINGS);
  assert.equal(statePathFor(BASE), STATE);
});

test("Muse installation configures its launcher, preserves disabled state and retracts on uninstall", async () => {
  const fs = memoryFs({ [SETTINGS]: JSON.stringify({
    providers: { muse: { enabled: false } },
    providerInstances: { muse: { driver: "muse", enabled: false, config: {} } },
  }) });
  let runnable = true;
  const integration = createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness: {
    async status() { return { harnesses: [fact("muse", { runnable, executable: runnable ? "/mise/muse/1.4.7-R6101.1/muse" : null })], degraded: [] }; },
  } });
  assert.equal((await integration.sync()).ok, true);
  const settings = json(fs, SETTINGS);
  assert.equal(settings.providers.muse.binaryPath, launcher("muse"));
  assert.equal(settings.providers.muse.enabled, false);
  assert.equal(settings.providerInstances.muse.config.binaryPath, launcher("muse"));
  assert.equal(settings.providerInstances.muse.enabled, false);
  assert.match(fs.files.get(launcher("muse")), /exec '\/mise\/muse\/1\.4\.7-R6101\.1\/muse'/);
  runnable = false;
  await integration.sync();
  assert.equal(json(fs, SETTINGS).providers.muse.binaryPath, undefined);
  assert.equal(fs.files.has(launcher("muse")), false);
});

test("Pi installation configures its launcher, preserves disabled state and retracts on uninstall", async () => {
  const fs = memoryFs({ [SETTINGS]: JSON.stringify({
    providers: { pi: { enabled: false } },
    providerInstances: { pi: { driver: "pi", enabled: false, config: {} } },
  }) });
  let runnable = true;
  const integration = createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness: {
    async status() { return { harnesses: [fact("pi", { runnable, executable: runnable ? "/mise/pi/1.4.0/pi" : null })], degraded: [] }; },
  } });
  assert.equal((await integration.sync()).ok, true);
  const settings = json(fs, SETTINGS);
  assert.equal(settings.providers.pi.binaryPath, launcher("pi"));
  assert.equal(settings.providers.pi.enabled, false);
  assert.equal(settings.providerInstances.pi.config.binaryPath, launcher("pi"));
  assert.equal(settings.providerInstances.pi.enabled, false);
  assert.match(fs.files.get(launcher("pi")), /exec '\/mise\/pi\/1\.4\.0\/pi'/);
  assert.match(fs.files.get(launcher("pi")), /PATH='\/usr\/local\/lib\/t3-node-runtime':/);
  runnable = false;
  await integration.sync();
  assert.equal(json(fs, SETTINGS).providers.pi.binaryPath, undefined);
  assert.equal(fs.files.has(launcher("pi")), false);
});

test("applyManaged preserves unrelated keys in both representations", () => {
  const settings = {
    defaultTheme: "dark",
    providers: {
      claudeAgent: { homePath: "/home/t3/.claude", launchArgs: "--chrome" },
      codex: { homePath: "/home/t3/.codex" },
    },
    providerInstances: {
      claudeAgent: {
        driver: "claudeAgent",
        enabled: false,
        displayName: "Personal",
        config: { launchArgs: "--chrome", autoCompactWindow: "300000" },
      },
    },
  };

  const { settings: next, changed } = applyManaged(settings, "claudeAgent", "/managed/claude");

  assert.equal(changed, true);
  assert.equal(next.defaultTheme, "dark");
  assert.equal(next.providers.codex.homePath, "/home/t3/.codex");
  assert.equal(next.providers.claudeAgent.binaryPath, "/managed/claude");
  assert.equal(next.providers.claudeAgent.launchArgs, "--chrome");
  assert.equal(next.providerInstances.claudeAgent.config.binaryPath, "/managed/claude");
  assert.equal(next.providerInstances.claudeAgent.config.autoCompactWindow, "300000");
  assert.equal(next.providerInstances.claudeAgent.config.launchArgs, "--chrome");
  assert.equal(next.providerInstances.claudeAgent.enabled, false);
  assert.equal(next.providerInstances.claudeAgent.displayName, "Personal");
});

test("applyManaged sets the value without mutating the input", () => {
  const settings = { providers: { codex: { homePath: "/x" } } };
  const { settings: next } = applyManaged(settings, "codex", "/managed/codex");
  assert.equal(settings.providers.codex.binaryPath, undefined);
  assert.equal(next.providers.codex.binaryPath, "/managed/codex");
});

test("applyManaged creates the default instance without resurrecting the retired providers map", () => {
  const { settings: next } = applyManaged({}, "grok", "/managed/grok");
  assert.equal(next.providers, undefined);
  assert.deepEqual(next.providerInstances.grok, {
    driver: "grok",
    config: { binaryPath: "/managed/grok" },
  });
});

test("applyManaged carries a legacy blob into a synthesized default instance", () => {
  const settings = {
    providers: { grok: { enabled: true, homePath: "/home/t3/.grok" } },
  };
  const { settings: next } = applyManaged(settings, "grok", "/managed/grok");
  assert.equal(next.providers.grok.binaryPath, "/managed/grok", "the legacy mirror stays for older runtimes");
  assert.deepEqual(next.providerInstances.grok, {
    driver: "grok",
    enabled: true,
    config: { homePath: "/home/t3/.grok", binaryPath: "/managed/grok" },
  });
});

test("clearManaged retracts only the exact recorded value", () => {
  const settings = {
    providers: {
      claudeAgent: { binaryPath: "/managed/claude", homePath: "/h" },
      cursor: { binaryPath: "/user/set/cursor" },
    },
    providerInstances: {
      claudeAgent: { driver: "claudeAgent", config: { binaryPath: "/managed/claude", x: 1 } },
    },
  };

  const { settings: next } = clearManaged(settings, "claudeAgent", "/managed/claude");
  assert.equal(next.providers.claudeAgent.binaryPath, undefined);
  assert.equal(next.providers.claudeAgent.homePath, "/h");
  assert.equal(next.providerInstances.claudeAgent.config.binaryPath, undefined);
  assert.equal(next.providerInstances.claudeAgent.config.x, 1);

  const untouched = clearManaged(settings, "cursor", "/managed/cursor");
  assert.equal(untouched.changed, false);
  assert.equal(untouched.settings.providers.cursor.binaryPath, "/user/set/cursor");
});

test("sync with nothing runnable neither creates settings nor state", async () => {
  const fs = memoryFs();
  const integration = createProviderIntegration({
    fs,
    home: HOME,
    baseDir: BASE,
    harness: fakeHarness(PROVIDERS.map((provider) => fact(provider.id))),
  });

  const report = await integration.sync();
  assert.equal(report.ok, true);
  assert.equal(report.settingsChanged, false);
  assert.equal(fs.files.has(SETTINGS), false);
  assert.equal(fs.files.has(STATE), false);
  assert.deepEqual(report.unchanged, PROVIDERS.map((provider) => provider.id));
});

test("sync applies a runnable executable and records what it wrote", async () => {
  const fs = memoryFs({
    [SETTINGS]: JSON.stringify({
      defaultTheme: "dark",
      providers: { codex: { homePath: "/home/t3/.codex" } },
    }),
  });
  const integration = createProviderIntegration({
    fs,
    home: HOME,
    baseDir: BASE,
    now: () => 42,
    harness: fakeHarness([
      fact("claude", { runnable: true, executable: "/mise/claude/2.1.270/claude" }),
      ...PROVIDERS.filter((p) => p.id !== "claude").map((p) => fact(p.id)),
    ]),
  });

  const report = await integration.sync();
  assert.equal(report.ok, true);
  assert.equal(report.settingsChanged, true);
  assert.deepEqual(report.applied, [
    { id: "claude", driver: "claudeAgent", executable: launcher("claude"), target: "/mise/claude/2.1.270/claude" },
  ]);

  // T3 runs the launcher, which runs the managed executable.
  const settings = json(fs, SETTINGS);
  assert.equal(settings.providers.claudeAgent.binaryPath, launcher("claude"));
  assert.ok(launcher("claude").endsWith("/.local/bin/claude"), "where T3 recognises Claude's own installer");
  assert.match(fs.files.get(launcher("claude")), /^exec '\/mise\/claude\/2\.1\.270\/claude' "\$@"$/m);
  assert.equal(fs.modes.get(launcher("claude")), 0o755);
  assert.equal(settings.providers.codex.homePath, "/home/t3/.codex");
  assert.equal(settings.defaultTheme, "dark");

  const state = json(fs, STATE);
  assert.deepEqual(state.managed.claude, {
    driver: "claudeAgent",
    executable: launcher("claude"),
    target: "/mise/claude/2.1.270/claude",
    at: 42,
  });
});

test("sync retracts a managed path on uninstall and leaves user values alone", async () => {
  const fs = memoryFs({
    [launcher("claude")]: "#!/bin/sh\nexec /mise/claude/old/claude \"$@\"\n",
    [SETTINGS]: JSON.stringify({
      providers: {
        claudeAgent: { binaryPath: "/mise/claude/old/claude", homePath: "/h" },
        cursor: { binaryPath: "/user/cursor" },
      },
    }),
    [STATE]: JSON.stringify({
      schema: 1,
      managed: { claude: { driver: "claudeAgent", executable: "/mise/claude/old/claude" } },
    }),
  });
  const integration = createProviderIntegration({
    fs,
    home: HOME,
    baseDir: BASE,
    harness: fakeHarness(PROVIDERS.map((provider) => fact(provider.id))),
  });

  const report = await integration.sync();
  assert.equal(report.cleared.length, 1);
  assert.equal(report.cleared[0].id, "claude");

  const settings = json(fs, SETTINGS);
  assert.equal(settings.providers.claudeAgent.binaryPath, undefined);
  assert.equal(settings.providers.claudeAgent.homePath, "/h");
  assert.equal(settings.providers.cursor.binaryPath, "/user/cursor");

  const state = json(fs, STATE);
  assert.deepEqual(state.managed, {});
  assert.equal(fs.files.has(launcher("claude")), false, "nothing left to launch");
});

test("sync adopts an existing explicit default instance without disturbing it", async () => {
  const fs = memoryFs({
    [SETTINGS]: JSON.stringify({
      providerInstances: {
        codex: { driver: "codex", enabled: false, config: { homePath: "/custom" } },
      },
    }),
  });
  const integration = createProviderIntegration({
    fs,
    home: HOME,
    baseDir: BASE,
    harness: fakeHarness([
      fact("codex", { runnable: true, executable: "/mise/codex/bin/codex" }),
      ...PROVIDERS.filter((p) => p.id !== "codex").map((p) => fact(p.id)),
    ]),
  });

  await integration.sync();
  const instance = json(fs, SETTINGS).providerInstances.codex;
  assert.equal(instance.config.binaryPath, launcher("codex"));
  assert.equal(instance.config.homePath, "/custom");
  assert.equal(instance.enabled, false);
});

test("sync refuses to overwrite an unreadable settings file", async () => {
  const fs = memoryFs({ [SETTINGS]: "{not json" });
  const integration = createProviderIntegration({
    fs,
    home: HOME,
    baseDir: BASE,
    harness: fakeHarness([
      fact("claude", { runnable: true, executable: "/mise/claude/claude" }),
    ]),
  });

  const report = await integration.sync();
  assert.equal(report.ok, false);
  assert.equal(report.code, "settings-unreadable");
  assert.equal(fs.files.get(SETTINGS), "{not json");
});

test("a degraded mise changes nothing, even with managed paths recorded", async () => {
  const claudePath = "/home/t3/.local/share/mise/installs/claude/2.1.273/claude";
  const settings = { providers: { claudeAgent: { binaryPath: claudePath, enabled: true } } };
  const state = { schema: 1, managed: { claude: { driver: "claudeAgent", executable: claudePath, at: 1 } } };
  const fs = memoryFs({
    [SETTINGS]: JSON.stringify(settings),
    [STATE]: JSON.stringify(state),
  });
  // What a failed `mise ls` really looks like: every harness reads as absent.
  const harness = {
    async status() {
      return {
        harnesses: PROVIDERS.map((provider) => fact(provider.id)),
        degraded: [{ what: "mise", error: "timed out after 120000ms" }],
      };
    },
  };
  const integration = createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness });

  const report = await integration.sync();
  assert.equal(report.ok, false);
  assert.equal(report.code, "degraded");
  assert.match(report.error, /timed out/);
  assert.deepEqual(JSON.parse(fs.files.get(SETTINGS)), settings, "settings untouched");
  assert.deepEqual(JSON.parse(fs.files.get(STATE)), state, "managed record untouched");
});

test("sync keeps a binaryPath someone set, and replaces only T3's default name", async () => {
  const wrapper = "/home/t3/bin/my-codex-wrapper";
  const fs = memoryFs({
    [wrapper]: "#!/bin/sh\nexec codex \"$@\"\n",
    [SETTINGS]: JSON.stringify({
      providers: {
        codex: { binaryPath: wrapper },
        claudeAgent: { binaryPath: "claude" },
      },
    }),
  });
  const codexPath = "/home/t3/.local/share/mise/installs/codex/0.159.1/bin/codex";
  const claudePath = "/home/t3/.local/share/mise/installs/claude/2.1.285/claude";
  const harness = fakeHarness([
    fact("codex", { runnable: true, executable: codexPath }),
    fact("claude", { runnable: true, executable: claudePath }),
  ]);
  const integration = createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness });

  const report = await integration.sync();
  assert.equal(report.ok, true);
  assert.deepEqual(report.kept.map((entry) => entry.id), ["codex"]);
  const written = JSON.parse(fs.files.get(SETTINGS));
  assert.equal(written.providers.codex.binaryPath, wrapper, "the wrapper survives");
  assert.equal(written.providers.claudeAgent.binaryPath, launcher("claude"), "the default name is replaced");
  const recorded = JSON.parse(fs.files.get(STATE));
  assert.equal(recorded.managed.codex, undefined, "a kept value is not claimed");
  assert.equal(recorded.managed.claude.executable, launcher("claude"));

  // Running again, and then after an uninstall, never touches the wrapper.
  await integration.sync();
  const nothingRunnable = fakeHarness(PROVIDERS.map((provider) => fact(provider.id)));
  const uninstalled = createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness: nothingRunnable });
  await uninstalled.sync();
  assert.equal(JSON.parse(fs.files.get(SETTINGS)).providers.codex.binaryPath, wrapper);
});

test("a binaryPath to an executable that no longer exists is replaced", async () => {
  // What an upgrade from the old baked image can leave behind: an absolute
  // path into a prefix the new image does not have.
  const fs = memoryFs({
    [SETTINGS]: JSON.stringify({
      providers: { claudeAgent: { binaryPath: "/opt/npm-global/bin/claude", enabled: true } },
      providerInstances: { cursor: { driver: "cursor", config: { binaryPath: "/opt/cursor/.local/bin/cursor-agent" } } },
    }),
  });
  const claudePath = "/home/t3/.local/share/mise/installs/claude/2.1.285/claude";
  const cursorPath = "/home/t3/.local/share/mise/installs/cursor-agent/2026.09.28-64d2043/dist-package/cursor-agent";
  const harness = fakeHarness([
    fact("claude", { runnable: true, executable: claudePath }),
    fact("cursor", { runnable: true, executable: cursorPath }),
  ]);
  const report = await createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness }).sync();
  assert.deepEqual(report.kept, []);
  const written = JSON.parse(fs.files.get(SETTINGS));
  assert.equal(written.providers.claudeAgent.binaryPath, launcher("claude"));
  assert.equal(written.providers.claudeAgent.enabled, true);
  assert.equal(written.providerInstances.cursor.config.binaryPath, launcher("cursor"));
});

test("sync leaves Codex alone when T3's own managed setup owns it", async () => {
  const fs = memoryFs({
    [SETTINGS]: JSON.stringify({
      providerInstances: { codex: { driver: "codex", config: { setupMode: "managed", binaryPath: "/home/t3/.t3/provider/codex/bin/codex" } } },
    }),
  });
  const harness = fakeHarness([
    fact("codex", { runnable: true, executable: "/home/t3/.local/share/mise/installs/codex/0.159.1/bin/codex" }),
  ]);
  const integration = createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness });
  const before = fs.files.get(SETTINGS);
  const report = await integration.sync();
  assert.equal(report.ok, true);
  assert.ok(report.unchanged.includes("codex"));
  assert.equal(fs.files.get(SETTINGS), before);
});

test("sync skips a harness whose operation is still running", async () => {
  const claudePath = "/home/t3/.local/share/mise/installs/claude/2.1.273/claude";
  const fs = memoryFs({
    [SETTINGS]: JSON.stringify({ providers: { claudeAgent: { binaryPath: claudePath } } }),
    [STATE]: JSON.stringify({ schema: 1, managed: { claude: { driver: "claudeAgent", executable: claudePath, at: 1 } } }),
  });
  const harness = {
    async status() {
      return { harnesses: [{ ...fact("claude"), installed: true, inProgress: true }], degraded: [] };
    },
  };
  const integration = createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness });
  const report = await integration.sync();
  assert.ok(report.unchanged.includes("claude"));
  assert.equal(JSON.parse(fs.files.get(SETTINGS)).providers.claudeAgent.binaryPath, claudePath);
});

test("an update replaces the recorded path", async () => {
  const fs = memoryFs({
    [SETTINGS]: JSON.stringify({ providers: { claudeAgent: { binaryPath: "/old/claude" } } }),
    [STATE]: JSON.stringify({
      schema: 1,
      managed: { claude: { driver: "claudeAgent", executable: "/old/claude" } },
    }),
  });
  const integration = createProviderIntegration({
    fs,
    home: HOME,
    baseDir: BASE,
    harness: fakeHarness([
      fact("claude", { runnable: true, executable: "/new/claude" }),
      ...PROVIDERS.filter((p) => p.id !== "claude").map((p) => fact(p.id)),
    ]),
  });

  // From an image before launchers, which pointed T3 at the executable itself.
  await integration.sync();
  assert.equal(json(fs, SETTINGS).providers.claudeAgent.binaryPath, launcher("claude"));
  assert.equal(json(fs, STATE).managed.claude.executable, launcher("claude"));
  assert.equal(json(fs, STATE).managed.claude.target, "/new/claude");

  // And the next update: T3's path stays, and the launcher runs the new release.
  const updated = createProviderIntegration({
    fs,
    home: HOME,
    baseDir: BASE,
    harness: fakeHarness([fact("claude", { runnable: true, executable: "/newer/claude" })]),
  });
  const report = await updated.sync();
  assert.equal(report.settingsChanged, false, "T3's settings are left as they are");
  assert.equal(json(fs, SETTINGS).providers.claudeAgent.binaryPath, launcher("claude"));
  assert.match(fs.files.get(launcher("claude")), /^exec '\/newer\/claude' "\$@"$/m);
  assert.equal(json(fs, STATE).managed.claude.target, "/newer/claude");
});

test("the managed executable itself, as an older image wrote it, is ours to replace", async () => {
  const exe = "/home/t3/.local/share/mise/installs/claude/2.1.285/claude";
  const fs = memoryFs({ [exe]: "", [SETTINGS]: JSON.stringify({ providers: { claudeAgent: { binaryPath: exe } } }) });
  const harness = fakeHarness([fact("claude", { runnable: true, executable: exe })]);
  const report = await createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness }).sync();
  assert.deepEqual(report.kept, [], "with no record of having written it");
  assert.equal(json(fs, SETTINGS).providers.claudeAgent.binaryPath, launcher("claude"));
});

test("launchers keep managed execution and route native T3 updates to the manager", () => {
  // Native update calls from T3's provider drivers, including OpenCode in 0.1.10.
  const shape = {
    claude: [(p) => p.endsWith("/.local/bin/claude"), ["update"]],
    codex: [(p) => p.includes("/packages/standalone/"), ["update"]],
    opencode: [(p) => p.endsWith("/.opencode/bin/opencode"), ["upgrade", "--method", "curl"]],
    grok: [() => true, ["update"]],
    cursor: [() => true, ["update"]],
    muse: [() => true, null],
    copilot: [() => true, ["--no-auto-update", "update"]],
    fx: [() => true, ["upgrade"]],
    kiro: [() => true, null],
    pi: [() => true, ["update", "--self"]],
  };
  assert.deepEqual(Object.keys(LAUNCHERS).sort(), PROVIDERS.map((p) => p.id).sort(), "one for every managed agent");
  const dir = mkdtempSync(path.join(os.tmpdir(), "provider-launcher-"));
  try {
    const executable = path.join(dir, "agent's binary"), harnessCli = path.join(dir, "managed updater"), file = path.join(dir, "launcher");
    for (const [binary, target, code] of [[executable, "agent", 17], [harnessCli, "manager", 29]]) {
      writeFileSync(binary, `#!${process.execPath}\nconsole.log(JSON.stringify({ target: '${target}', args: process.argv.slice(2) })); process.exit(${code});\n`, { mode: 0o700 });
    }
    const invoke = args => {
      const result = spawnSync(file, args, { encoding: "utf8" });
      assert.ifError(result.error);
      assert.equal(result.stderr, "");
      return { code: result.status, ...JSON.parse(result.stdout) };
    };
    for (const provider of PROVIDERS) {
      const [recognised, update] = shape[provider.id], location = launcher(provider.id);
      assert.ok(recognised(location), `${provider.id}: ${location}`);
      assert.equal(path.basename(location), provider.defaultBinary, `${provider.id} keeps its command's name`);
      writeFileSync(file, launcherScript({ id: provider.id, name: provider.name, executable, harnessCli }), { mode: 0o700 });
      const args = ["--version", "argument with spaces", "$(not a command)"];
      assert.deepEqual(invoke(args), { code: 17, target: "agent", args }, provider.id);
      if (update) assert.deepEqual(invoke(update), { code: 29, target: "manager", args: ["update", provider.id] }, provider.id);
      if (provider.id === "opencode") {
        assert.deepEqual(invoke(["upgrade"]), { code: 29, target: "manager", args: ["update", "opencode"] }, "older T3 updates stay managed");
        for (const args of [["upgrade", "--help"], ["upgrade", "--method"], ["upgrade", "--method", "npm"], ["upgrade", "--method", "curl", "--help"], ["upgrade", "1.2.3"]]) {
          assert.deepEqual(invoke(args), { code: 17, target: "agent", args }, "other OpenCode calls stay native");
        }
      }
      if (provider.id === "muse") assert.deepEqual(invoke(["update"]), { code: 17, target: "agent", args: ["update"] });
      if (provider.id === "pi") {
        for (const args of [["update"], ["update", "extension-package"], ["update", "--self", "--help"]]) {
          assert.deepEqual(invoke(args), { code: 17, target: "agent", args }, "Pi extension updates and other calls stay native");
        }
      }
    }
    // A leading `--` is a plain agent call too, and must arrive untouched.
    // Echo through sh so no JS runtime's own `--` handling is involved.
    const echo = path.join(dir, "echo-args");
    writeFileSync(echo, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    writeFileSync(file, launcherScript({ id: "pi", name: "Pi", executable: echo, harnessCli }), { mode: 0o700 });
    const echoed = spawnSync(file, ["--", "update", "--self"], { encoding: "utf8" });
    assert.ifError(echoed.error);
    assert.deepEqual(echoed.stdout.split("\n").slice(0, -1), ["--", "update", "--self"], "Pi keeps a leading `--` for the agent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // Agents that replace themselves in the background keep the pinned release.
  for (const [id, line] of [["fx", "export FX_AUTO_UPGRADE='0'"], ["kiro", "export KIRO_NO_AUTO_UPDATE='1'"]]) {
    assert.ok(launcherScript({ id, name: id, executable: "/x", harnessCli: "/y" }).split("\n").includes(line), id);
  }
  // Any path, quoted for sh.
  const odd = launcherScript({ id: "claude", name: "Claude Code", executable: "/odd dir/it's/claude", harnessCli: "/usr/local/bin/t3-harness" });
  assert.match(odd, /^exec '\/odd dir\/it'\\''s\/claude' "\$@"$/m);
  assert.throws(() => launcherScript({ id: "nope", name: "x", executable: "/x", harnessCli: "/y" }));
});

test("OpenCode native updates keep the managed home when T3 overrides HOME for curl", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "provider-opencode-home-"));
  try {
    const home = path.join(dir, "owner's home");
    const executable = path.join(dir, "opencode"), harnessCli = path.join(dir, "updater");
    for (const [file, target] of [[executable, "agent"], [harnessCli, "manager"]]) {
      writeFileSync(file, `#!${process.execPath}\nconsole.log(JSON.stringify({ target: '${target}', home: process.env.HOME, args: process.argv.slice(2) }));\n`, { mode: 0o700 });
    }
    const integration = createProviderIntegration({
      home, env: {}, baseDir: path.join(home, ".t3"),
      harness: fakeHarness([fact("opencode", { runnable: true, executable })]), harnessCli,
    });
    assert.equal((await integration.sync()).ok, true);
    const settings = JSON.parse(readFileSync(path.join(home, ".t3", "userdata", "settings.json"), "utf8"));
    const file = settings.providerInstances.opencode.config.binaryPath;
    // T3 0.1.10 points curl's HOME at the apparent native install's root.
    const nativeHome = file.slice(0, -"/.opencode/bin/opencode".length);
    const invoke = (args) => {
      const result = spawnSync(file, args, { encoding: "utf8", env: { ...process.env, HOME: nativeHome } });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    for (const args of [["upgrade", "--method", "curl"], ["upgrade"]]) {
      assert.deepEqual(invoke(args), { target: "manager", home, args: ["update", "opencode"] });
    }
    assert.deepEqual(invoke(["--version"]), { target: "agent", home: nativeHome, args: ["--version"] }, "normal agent calls keep their environment");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent and updater processes cannot inherit the supervisor's Node IPC descriptor", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "provider-launcher-ipc-"));
  try {
    const target = path.join(dir, "target"), file = path.join(dir, "launcher");
    // Inspect the environment in sh, before Node can consume its IPC variables.
    // Then start real Node to catch the startup failure seen with Pi on ARM.
    writeFileSync(target, `#!/bin/sh
if [ "\${NODE_CHANNEL_FD+x}" = x ] || [ "\${NODE_CHANNEL_SERIALIZATION_MODE+x}" = x ]; then exit 41; fi
exec '${process.execPath}' -e 'console.log(JSON.stringify({key:process.env.T3_GATEWAY_KEY,args:process.argv.slice(1)}))' -- "$@"
`, { mode: 0o700 });
    for (const [id, launcher] of Object.entries(LAUNCHERS)) {
      writeFileSync(file, launcherScript({ id, name: id, executable: target, harnessCli: target }), { mode: 0o700 });
      for (const args of [["--version"], ...(launcher.update ? [launcher.update] : [])]) {
        const result = spawnSync(file, args, { encoding: "utf8", env: { ...process.env,
          NODE_CHANNEL_FD: "3", NODE_CHANNEL_SERIALIZATION_MODE: "json", T3_GATEWAY_KEY: "fixture-key" } });
        assert.ifError(result.error);
        assert.equal(result.status, 0, `${id}: ${result.stderr}`);
        assert.deepEqual(JSON.parse(result.stdout), { key: "fixture-key", args: args === launcher.update ? ["update", id] : args });
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Pi's npm shell shim reaches the image Node dispatcher before unselected Mise shims", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-launcher-node-"));
  try {
    const file = path.join(dir, "pi"), executable = path.join(dir, "npm-pi"), cli = path.join(dir, "pi-cli.js"), runtimeDir = path.join(dir, "runtime");
    mkdirSync(runtimeDir);
    writeFileSync(path.join(dir, "node"), '#!/bin/sh\necho "No version is set for shim: node" >&2\nexit 91\n', { mode: 0o700 });
    writeFileSync(path.join(runtimeDir, "node"), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o700 });
    writeFileSync(cli, 'console.log(JSON.stringify({path:process.env.PATH,args:process.argv.slice(2)}));\n');
    writeFileSync(executable, `#!/bin/sh\n# npm may install a shell shim, rather than a JS symlink.\nexec node '${cli}' "$@"\n`, { mode: 0o700 });
    writeFileSync(file, launcherScript({ id: "pi", name: "Pi", executable, harnessCli: "/unused", nodeRuntimeDir: runtimeDir }), { mode: 0o700 });
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, NODE_CHANNEL_FD: "3", NODE_CHANNEL_SERIALIZATION_MODE: "json" };
    const result = spawnSync(file, ["--version"], { env, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { path: `${runtimeDir}:${env.PATH}`, args: ["--version"] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the CLI resolves, reports exit codes, and syncs through the real file IO", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "provider-integration-"));
  try {
    const harnessModule = path.join(dir, "fake-harness.mjs");
    writeFileSync(
      harnessModule,
      [
        "export function createHarnessManager() {",
        "  const facts = {",
        "    claude: { id: 'claude', runnable: true, executable: process.env.FAKE_EXE },",
        "    codex: { id: 'codex', runnable: false, executable: null },",
        "  };",
        "  return {",
        "    async resolve(id) { return facts[id] ?? { id, runnable: false, executable: null }; },",
        "    async status() { return { harnesses: Object.values(facts), degraded: [] }; },",
        "  };",
        "}",
      ].join("\n"),
    );
    const exe = path.join(dir, "claude");
    writeFileSync(exe, "#!/bin/sh\necho claude \"$@\"\n", { mode: 0o755 });
    const harnessCli = path.join(dir, "t3-harness");
    writeFileSync(harnessCli, "#!/bin/sh\necho t3-harness \"$@\"\n", { mode: 0o755 });
    const cli = new URL("../docker/provider-integration/cli.mjs", import.meta.url).pathname;
    const env = {
      ...process.env,
      FAKE_EXE: exe,
      T3_HARNESS_MODULE: harnessModule,
      T3_HARNESS_CLI: harnessCli,
      HOME: dir,
      T3CODE_HOME: path.join(dir, ".t3"),
    };
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });

    const resolved = run("resolve", "claude");
    assert.equal(resolved.status, 0);
    assert.equal(resolved.stdout.trim(), exe);

    const missing = run("resolve", "codex");
    assert.equal(missing.status, 3);
    assert.equal(missing.stdout, "");

    const synced = run("sync", "--json");
    assert.equal(synced.status, 0);
    const report = JSON.parse(synced.stdout);
    const launched = path.join(dir, ".local", "share", "t3-harness", "launchers", "claude", ".local", "bin", "claude");
    assert.deepEqual(report.applied, [{ id: "claude", driver: "claudeAgent", executable: launched, target: exe }]);
    const settings = JSON.parse(
      readFileSync(path.join(dir, ".t3", "userdata", "settings.json"), "utf8"),
    );
    assert.equal(settings.providerInstances.claudeAgent.config.binaryPath, launched);

    // Run as T3 runs it: anything goes to the managed executable, T3's update
    // call to the manager.
    const launch = (...args) => spawnSync(launched, args, { env, encoding: "utf8" });
    assert.equal(launch("--version").stdout, "claude --version\n");
    assert.equal(launch("update", "--force").stdout, "claude update --force\n", "claude's own update with other words is claude's");
    assert.equal(launch("update").stdout, "t3-harness update claude\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ownSignIns names the agents T3 signs in itself, and an unreadable file names none", async () => {
  const fs = memoryFs({ [SETTINGS]: JSON.stringify({
    providerInstances: { codex: { driver: "codex", config: { setupMode: "managed" } }, cursor: { driver: "cursor", config: {} } },
  }) });
  const integration = createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness: fakeHarness([]) });
  assert.deepEqual(await integration.ownSignIns(), ["codex"]);
  fs.files.set(SETTINGS, JSON.stringify({ providers: { codex: { setupMode: "managed" } } }));
  assert.deepEqual(await integration.ownSignIns(), ["codex"], "the legacy map counts too");
  fs.files.set(SETTINGS, JSON.stringify({ providerInstances: { codex: { driver: "codex", config: { setupMode: "existing" } } } }));
  assert.deepEqual(await integration.ownSignIns(), []);
  fs.files.set(SETTINGS, "{ not json");
  assert.deepEqual(await integration.ownSignIns(), []);
  fs.files.set(SETTINGS, "[]");
  assert.deepEqual(await integration.ownSignIns(), []);
  fs.files.delete(SETTINGS);
  assert.deepEqual(await integration.ownSignIns(), []);
});

test("useCliSignIn changes only the mode, then points T3 at the managed Codex", async () => {
  const executable = "/home/t3/.local/share/mise/installs/codex/0.159.1/bin/codex";
  const fs = memoryFs({ [SETTINGS]: JSON.stringify({
    theme: "dark",
    providers: { codex: { enabled: false, setupMode: "managed", other: 1 } },
    providerInstances: {
      codex: { driver: "codex", enabled: false, displayName: "Work", config: { enabled: false, setupMode: "managed", model: "m" } },
      "codex-personal": { driver: "codex", config: { setupMode: "managed" } },
    },
  }) });
  const harness = fakeHarness([fact("codex", { runnable: true, executable })]);
  const integration = createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness });

  // While T3 owns it, sync leaves the executable alone.
  await integration.sync();
  assert.equal(json(fs, SETTINGS).providerInstances.codex.config.binaryPath, undefined);

  const report = await integration.useCliSignIn("codex");
  assert.equal(report.ok, true);
  assert.equal(report.changed, true);
  assert.equal(report.sync.ok, true);
  const written = json(fs, SETTINGS);
  assert.equal(written.theme, "dark");
  assert.equal(written.providers.codex.setupMode, "existing");
  assert.equal(written.providers.codex.enabled, false);
  assert.equal(written.providers.codex.other, 1);
  const instance = written.providerInstances.codex;
  assert.equal(instance.config.setupMode, "existing");
  assert.equal(instance.enabled, false, "enablement stays as it was");
  assert.equal(instance.config.enabled, false);
  assert.equal(instance.displayName, "Work");
  assert.equal(instance.config.model, "m");
  assert.equal(instance.config.binaryPath, launcher("codex"), "the managed executable applies again");
  assert.deepEqual(written.providerInstances["codex-personal"].config, { setupMode: "managed" }, "another account stays on T3's connection");
  assert.deepEqual(await integration.ownSignIns(), []);

  // Pressing it twice changes nothing more.
  const before = fs.files.get(SETTINGS);
  const again = await integration.useCliSignIn("codex");
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.equal(fs.files.get(SETTINGS), before);
});

test("useCliSignIn keeps an unreadable settings file, and a failed sync doesn't undo the switch", async () => {
  const fs = memoryFs({ [SETTINGS]: "{ not json" });
  const integration = createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness: fakeHarness([]) });
  const refused = await integration.useCliSignIn("codex");
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "settings-unreadable");
  assert.equal(fs.files.get(SETTINGS), "{ not json");
  assert.equal((await integration.useCliSignIn("nope")).code, "unknown");

  fs.files.set(SETTINGS, JSON.stringify({ providerInstances: { codex: { driver: "codex", config: { setupMode: "managed" } } } }));
  const broken = createProviderIntegration({ fs, home: HOME, baseDir: BASE, harness: { status: async () => { throw new Error("mise timed out"); } } });
  const report = await broken.useCliSignIn("codex");
  assert.equal(report.ok, true);
  assert.equal(report.sync.ok, false);
  assert.equal(json(fs, SETTINGS).providerInstances.codex.config.setupMode, "existing");
});

test("writeFileAtomic creates its temp file exclusively and retries a stale name", async () => {
  const writes = [];
  let renamed = null;
  let stale = true;
  const fs = {
    async mkdir() {},
    async writeFile(file, data, options) {
      writes.push({ file, options });
      if (stale) {
        stale = false;
        throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
      }
    },
    async rename(from, to) {
      renamed = [from, to];
    },
  };
  await writeFileAtomic(fs, "/base/settings.json", "body");
  assert.equal(writes.length, 2, "the colliding temp name is retried once");
  assert.ok(writes.every((write) => write.options?.flag === "wx"), "no temp file is ever overwritten");
  assert.notEqual(writes[0].file, writes[1].file, "the retry uses a fresh temp name");
  assert.deepEqual(renamed, [writes[1].file, "/base/settings.json"]);
});
