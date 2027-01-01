// Launchers: what T3 Code's `binaryPath` points at for a managed agent.
//
// T3 Code offers its own "Update now" for a provider only when it can tell
// from the executable's path who installed it (src/provider/
// providerMaintenance.ts in T3 Code 0.0.45): Claude's native installer
// (`…/.local/bin/claude`), Codex's standalone tree (`…/packages/standalone/…`),
// OpenCode's (`…/.opencode/bin/opencode`), or an npm, bun, pnpm or Homebrew
// install. It refuses a mise install outright, so that it never runs a
// package manager against an install it did not create. Grok it offers
// `<path> update` for wherever it is, which, pointed at the mise install, ran
// Grok's own updater over it behind the manager's back. (Its rule for Cursor
// is the same, though 0.0.45 reports no update for it here; Cursor's launcher
// is ready for when it does.)
//
// A launcher is a small script at a path of the shape T3 recognises. It
// runs the exact executable the harness manager installed, with whatever
// arguments it was given, except the exact call T3 makes to update it (`update`,
// OpenCode's `upgrade --method curl` or legacy `upgrade`, Pi's `update --self`,
// Copilot's `--no-auto-update update` or fx's `upgrade`), which it hands to
// `t3-harness update <id>`:
// the same managed update as the setup page's: newest stable immediately,
// never implicitly older, under its lock, with its exact
// version record and rollback. That update syncs the provider settings, which
// writes the launcher again for the new release, so T3's check after the
// update finds the version it moved to.
//
// T3 0.1.10 leaves Claude wrappers manual-only. Setup > Agents still updates
// Claude through the same manager; older T3 versions' launcher calls stay managed.
//
// Only T3's `binaryPath` points here. `claude` in a terminal is still the mise
// shim, and its own `claude update` is untouched.
import path from "node:path";

/**
 * Where each agent's launcher goes, under the launcher directory: a path T3's
 * check for that provider accepts, ending in the agent's own command name.
 * `update` is the arguments T3 runs it with to update it; `legacyUpdates`
 * retains exact calls from older T3 versions sharing the persistent home.
 */
export const LAUNCHERS = Object.freeze({
  claude: { path: ["claude", ".local", "bin", "claude"], update: ["update"] },
  codex: { path: ["codex", "packages", "standalone", "codex"], update: ["update"] },
  opencode: { path: ["opencode", ".opencode", "bin", "opencode"], update: ["upgrade", "--method", "curl"], legacyUpdates: [["upgrade"]] },
  grok: { path: ["grok", "grok"], update: ["update"] },
  cursor: { path: ["cursor", "cursor-agent"], update: ["update"] },
  // T3 only offers Muse updates for its official auto-updating launcher.
  // This standalone binary is updated from Setup → Agents instead.
  muse: { path: ["muse", "muse"], update: null },
  copilot: { path: ["copilot", "copilot"], update: ["--no-auto-update", "update"] },
  // fx and Kiro also replace themselves in the background. `env` turns that
  // off, so the checksum-pinned release stays the one that runs.
  fx: { path: ["fx", "fx"], update: ["upgrade"], env: { FX_AUTO_UPGRADE: "0" } },
  kiro: { path: ["kiro", "kiro-cli"], update: null, env: { KIRO_NO_AUTO_UPDATE: "1" } },
  pi: { path: ["pi", "pi"], update: ["update", "--self"] },
});

/** The launcher directory: beside the harness manager's own links. */
export function launcherDirFor(env = {}, home) {
  const explicit = typeof env.T3_LAUNCHER_DIR === "string" ? env.T3_LAUNCHER_DIR.trim() : "";
  return explicit || path.join(home, ".local", "share", "t3-harness", "launchers");
}

/** One agent's launcher path, or null for an id without one. */
export function launcherPathFor(dir, id) {
  const launcher = LAUNCHERS[id];
  return launcher ? path.join(dir, ...launcher.path) : null;
}

/** A word for sh, whatever it holds. */
const quote = (word) => `'${String(word).replaceAll("'", "'\\''")}'`;

// The supervisor's IPC pipe belongs to T3. Reusing its descriptor in a Node
// agent can attach to an unrelated pipe and abort inside libuv before startup.
const isolateIpc = "unset NODE_CHANNEL_FD NODE_CHANNEL_SERIALIZATION_MODE";

/**
 * The launcher for one agent: run `executable`, except T3's update call,
 * which goes to `harnessCli update <id>`.
 */
export function launcherScript({ id, name, executable, harnessCli, home, nodeRuntimeDir = ['pi', 'copilot'].includes(id) ? '/usr/local/lib/t3-node-runtime' : null }) {
  const launcher = LAUNCHERS[id];
  if (!launcher) throw new Error(`no launcher for ${id}`);
  // A login shell can move unselected Mise shims ahead of the image's Node
  // dispatcher. Pi's npm executable may itself be a shell shim, so keep its
  // normal execution and restore the dispatcher first. It honors declared
  // project/global Node selections and falls back only when none is selected.
  const nodeRuntime = nodeRuntimeDir ? [`PATH=${quote(nodeRuntimeDir)}:"\${PATH:-/usr/local/bin:/usr/bin:/bin}"`, 'export PATH'] : [];
  const environment = Object.entries(launcher.env ?? {}).map(([name, value]) => `export ${name}=${quote(value)}`);
  const execute = `exec ${quote(executable)} "$@"`;
  const update = launcher.update;
  if (!update) return [
    "#!/bin/sh",
    `# ${name} for T3 Code, written by the setup service. Update from Setup > Agents.`,
    isolateIpc,
    ...environment,
    ...nodeRuntime,
    execute,
    "",
  ].join("\n");
  // OpenCode's native curl updater overrides HOME with the apparent install
  // root. Our manager and provider sync must use the home that owns the tools.
  const managedUpdate = `${home ? `HOME=${quote(home)} ` : ""}exec ${quote(harnessCli)} update ${quote(id)}`;
  const updates = [update, ...(launcher.legacyUpdates ?? [])].map((args) => {
    const isUpdate = [`[ "$#" -eq ${args.length} ]`, ...args.map((arg, index) => `[ "$${index + 1}" = ${quote(arg)} ]`)].join(" && ");
    return `if ${isUpdate}; then ${managedUpdate}; fi`;
  });
  return [
    "#!/bin/sh",
    `# ${name} for T3 Code, written by the setup service: runs the release the`,
    "# setup page installed. T3 Code's own Update runs this with",
    `# \`${update.join(" ")}\`, which updates it the setup page's way. Rewritten on every`,
    "# install and update; edits here do not last.",
    isolateIpc,
    ...environment,
    ...nodeRuntime,
    ...updates,
    execute,
    "",
  ].join("\n");
}
