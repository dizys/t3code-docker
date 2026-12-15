import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const source = file => fileURLToPath(new URL("../../docker/" + file, import.meta.url));

export async function startSetup(t, root, {
  home = path.join(root, "home"), key = "fixture", prefix = "", env = {},
} = {}) {
  await mkdir(home, { recursive: true });
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const base = `http://127.0.0.1:${port}${prefix}`;
  const environment = {
    ...process.env, HOME: home, T3CODE_HOME: path.join(home, ".t3"), T3_WORKSPACE: root,
    CODEX_HOME: path.join(home, ".codex"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    XDG_CONFIG_HOME: path.join(home, ".config"), MISE_CONFIG_DIR: path.join(home, ".config/mise"),
    MISE_DATA_DIR: path.join(home, ".local/share/mise"), MISE_STATE_DIR: path.join(home, ".local/state/mise"),
    T3_HARNESS_MODULE: source("harness/index.mjs"), T3_RUNTIME_MODULE: source("runtime/manager.mjs"),
    T3_SETUP_PORT: String(port), T3CODE_PORT: "1", T3_INFRA_LAUNCHER: "/bin/false",
    T3_SETUP_KEY: key, T3_SETUP_KEY_SOURCE: "env", ...env,
  };
  let child, closed, logs = "";
  const stop = async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  };
  t.after(async () => {
    await stop();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const restart = async () => {
    await stop();
    child = spawn(process.execPath, [source("setup/server.mjs")], {
      stdio: ["ignore", "pipe", "pipe"], env: environment,
    });
    closed = once(child, "close");
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { logs += chunk; });
    for (let i = 0; i < 200 && child.exitCode === null && child.signalCode === null; i++) {
      const response = await fetch(base + "/hello").catch(() => null);
      if (response?.ok) return;
      await pause(20);
    }
    throw new Error("Setup did not start: " + logs);
  };
  await restart();
  return { base, home, env: environment, get pid() { return child.pid; }, logs: () => logs, restart };
}
