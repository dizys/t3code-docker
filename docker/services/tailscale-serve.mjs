// What the managed daemon needs around T3CODE_TAILSCALE_SERVE: with it, `t3`
// may use Tailscale; without it, whatever an earlier opt-in left is removed.
import { promises as fs, constants } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { tailscaleSocket } from "./paths.mjs";

/** The `serve` arguments that turn off each route T3 Code published for a port it listened on. */
export function staleRoutes(status, ports) {
  const targets = new Set(ports.flatMap(port => ["127.0.0.1", "localhost", "[::1]"].map(host => `http://${host}:${port}`)));
  return Object.entries(status?.Web || {}).flatMap(([address, site]) => {
    if (!targets.has(site?.Handlers?.["/"]?.Proxy?.replace(/\/$/, ""))) return [];
    const listen = address.slice(address.lastIndexOf(":") + 1);
    return [["serve", (status.TCP?.[listen]?.HTTP ? "--http=" : "--https=") + listen, "--set-path=/", "off"]];
  });
}

/**
 * Apply the setting to a daemon that has just started, retrying until it
 * answers or stops. A failure here never stops the daemon: SSH, published
 * routes and an exit node don't depend on T3 Code's own HTTPS route.
 */
export async function prepareTailscale({ cli, destination, record, operator, port, command, check, signal, socket = tailscaleSocket(), wait = delay }) {
  await check(cli, { directory: false });
  await check(path.dirname(destination));
  const run = async (...args) => (await command(cli, ["--socket=" + socket, ...args], { signal })).stdout;
  // T3CODE_PORT can change along with the opt-out, so every port used is kept.
  const recorded = () => fs.readFile(record, "utf8").then(JSON.parse).catch(() => null);
  const ports = async () => {
    const saved = await recorded();
    return [...new Set([...(Array.isArray(saved) ? saved : []), port])];
  };
  for (let pause = 100; !signal.aborted; pause = Math.min(pause * 2, 30000)) {
    try {
      if (operator) {
        await fs.writeFile(record, JSON.stringify(await ports()), { mode: 0o600 });
        await run("set", "--operator=" + operator);
        const temporary = destination + ".new";
        await fs.rm(temporary, { force: true });
        try {
          await fs.copyFile(cli, temporary, constants.COPYFILE_EXCL);
          await fs.chmod(temporary, 0o755);
          if (!signal.aborted) await fs.rename(temporary, destination);
        } finally { await fs.rm(temporary, { force: true }); }
      } else if (await recorded() || JSON.parse(await run("debug", "prefs")).OperatorUser) {
        // Until the tailnet is connected, `serve status` lists no routes even
        // when some are saved. Only root reaches the socket while this waits.
        if (JSON.parse(await run("status", "--json")).BackendState !== "Running") throw new Error("not connected");
        // The marks of an earlier opt-in go last: a route that could not be
        // removed is found again on the next attempt.
        for (const args of staleRoutes(JSON.parse(await run("serve", "status", "--json")), await ports())) await run(...args);
        await run("set", "--operator=");
        await fs.rm(record, { force: true });
      }
      return;
    } catch { await wait(pause, null, { signal }).catch(() => {}); }
  }
}
