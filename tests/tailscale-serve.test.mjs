import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { tailscaleSocket } from "../docker/services/paths.mjs";
import { prepareTailscale, staleRoutes } from "../docker/services/tailscale-serve.mjs";

const routes = {
  TCP: { 443: { HTTPS: true }, 8099: { HTTP: true }, 8443: { HTTPS: true }, 2222: { TCPForward: "127.0.0.1:2222" } },
  Web: {
    "box.tail.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3773" }, "/docs": { Proxy: "http://127.0.0.1:9000" } } },
    "box.tail.ts.net:8099": { Handlers: { "/": { Proxy: "http://localhost:3773/" } } },
    "box.tail.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:37730" } } },
  },
};
const off = [["serve", "--https=443", "--set-path=/", "off"], ["serve", "--http=8099", "--set-path=/", "off"]];

async function fixture(t, { operator = "", saved = "", status = {}, failures = 0, onCommand, port = 3773, ports, states = [] } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "t3-tailscale-serve-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cli = path.join(root, "cli"), destination = path.join(root, "tailscale"), record = path.join(root, "ports.json"), calls = [], controller = new AbortController();
  await fs.writeFile(cli, "verified", { mode: 0o700 });
  let connected = false;
  if (ports) await fs.writeFile(record, JSON.stringify(ports));
  const prepare = () => prepareTailscale({
    cli, destination, record, operator, port, check: async () => {}, signal: controller.signal, socket: "/s", wait: async () => {},
    command: async (file, [socket, ...args]) => {
      assert.equal(file, cli); assert.equal(socket, "--socket=/s");
      calls.push(args); onCommand?.(calls, controller);
      if (failures-- > 0) throw new Error("not ready");
      if (args[0] === "set") saved = args[1].slice("--operator=".length);
      if (args[0] === "status") {
        const BackendState = states.shift() || "Running"; connected = BackendState === "Running";
        return { stdout: JSON.stringify({ BackendState }) };
      }
      // Like tailscaled: saved routes appear once the tailnet is connected.
      if (args[1] === "status" && !connected) return { stdout: "{}" };
      return { stdout: JSON.stringify(args[0] === "debug" ? { OperatorUser: saved } : args[1] === "status" ? status : {}) };
    },
  });
  return { prepare, destination, record, calls, saved: () => saved, exists: file => fs.access(file).then(() => true, () => false) };
}

test("only an opted-in daemon listens where t3 can reach it", () => {
  assert.equal(tailscaleSocket({ T3CODE_TAILSCALE_SERVE: "1" }), "/run/t3code-services/tailscale.sock");
  for (const value of [undefined, "", "0", "true"]) assert.equal(tailscaleSocket({ T3CODE_TAILSCALE_SERVE: value }), "/run/t3code-services/private/tailscale.sock");
});

test("only root routes to T3 Code's own port are stale", () => {
  assert.deepEqual(staleRoutes(routes, [3773]), off);
  assert.deepEqual(staleRoutes({}, [3773]), []);
  assert.deepEqual(staleRoutes(null, [3773]), []);
});

test("opting in grants t3 and copies the verified CLI once the daemon answers", async t => {
  const f = await fixture(t, { operator: "t3", failures: 3 });
  await f.prepare();
  assert.equal(f.saved(), "t3"); assert.equal(f.calls.length, 4);
  assert.equal(await fs.readFile(f.destination, "utf8"), "verified");
  assert.equal((await fs.stat(f.destination)).mode & 0o777, 0o755);
  assert.equal(await f.exists(f.destination + ".new"), false);
});

test("a deployment that never opted in is only read", async t => {
  const f = await fixture(t, { status: routes });
  await f.prepare();
  assert.deepEqual(f.calls, [["debug", "prefs"]]);
  assert.equal(await f.exists(f.destination), false);
});

test("opting out removes T3 Code's routes before the operator that marks them", async t => {
  const f = await fixture(t, { saved: "t3", status: routes });
  await f.prepare();
  assert.deepEqual(f.calls, [["debug", "prefs"], ["status", "--json"], ["serve", "status", "--json"], ...off, ["set", "--operator="]]);
  assert.equal(f.saved(), "");
});

test("opting out waits for the tailnet, including a later sign-in that already reset the operator", async t => {
  const f = await fixture(t, { saved: "", status: routes, ports: [3773], states: ["NoState", "NeedsLogin", "Starting"] });
  await f.prepare();
  assert.deepEqual(f.calls.filter(args => args[0] === "serve"), [["serve", "status", "--json"], ...off]);
  assert.equal(f.calls.filter(args => args[0] === "status").length, 4);
  assert.equal(await f.exists(f.record), false);
});

test("a port changed together with the opt-out still clears the earlier route", async t => {
  const before = await fixture(t, { operator: "t3", ports: [3000] });
  await before.prepare();
  const ports = JSON.parse(await fs.readFile(before.record, "utf8"));
  assert.deepEqual(ports, [3000, 3773]);
  const f = await fixture(t, { saved: "t3", status: routes, port: 4000, ports });
  await f.prepare();
  assert.deepEqual(f.calls.slice(2), [...off, ["set", "--operator="]]);
  assert.equal(await f.exists(f.record), false);
});

test("a daemon that stops ends the retries and never gets a CLI", async t => {
  const f = await fixture(t, { operator: "t3", failures: 50, onCommand: (calls, controller) => { if (calls.length === 3) controller.abort(); } });
  await f.prepare();
  assert.equal(f.calls.length, 3); assert.equal(await f.exists(f.destination), false);
});
