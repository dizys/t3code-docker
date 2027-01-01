// What the managed daemon needs around T3CODE_TAILSCALE_SERVE: with it, `t3`
// may use Tailscale; without it, whatever an earlier opt-in left is removed.
import { promises as fs, constants } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { tailscaleSocket } from "./paths.mjs";

/** The `serve` arguments that turn off each route T3 Code published for its own port. */
export function staleRoutes(status, port) {
  const targets = new Set(["127.0.0.1", "localhost", "[::1]"].map(host => `http://${host}:${port}`));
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
export async function prepareTailscale({ cli, destination, operator, port, command, check, signal, socket = tailscaleSocket(), wait = delay }) {
  await check(cli, { directory: false });
  await check(path.dirname(destination));
  const run = async (...args) => (await command(cli, ["--socket=" + socket, ...args], { signal })).stdout;
  for (let pause = 100; !signal.aborted; pause = Math.min(pause * 2, 30000)) {
    try {
      if (operator) {
        await run("set", "--operator=" + operator);
        const temporary = destination + ".new";
        await fs.rm(temporary, { force: true });
        try {
          await fs.copyFile(cli, temporary, constants.COPYFILE_EXCL);
          await fs.chmod(temporary, 0o755);
          if (!signal.aborted) await fs.rename(temporary, destination);
        } finally { await fs.rm(temporary, { force: true }); }
      } else if (JSON.parse(await run("debug", "prefs")).OperatorUser) {
        // The saved operator marks an earlier opt-in, so it goes last: a route
        // that could not be removed is found again on the next attempt.
        for (const args of staleRoutes(JSON.parse(await run("serve", "status", "--json")), port)) await run(...args);
        await run("set", "--operator=");
      }
      return;
    } catch { await wait(pause, null, { signal }).catch(() => {}); }
  }
}
