// Real setup routes with a gated release source: reopening a picker and
// checking manually must not reuse an older list or an older pending read.
import assert from "node:assert/strict";
import test from "node:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { startSetup } from "./lib/setup-server.mjs";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "t3-update-versions-"));
  const harness = path.join(root, "harness.mjs");
  await fs.writeFile(harness, `
    export * from ${JSON.stringify(new URL("../docker/harness/index.mjs", import.meta.url).href)};
    import { promises as fs } from 'node:fs';
    const root = ${JSON.stringify(root)}, calls = {};
    const versions = async (id) => {
      const call = calls[id] = (calls[id] || 0) + 1;
      if (id === 'codex' && call === 1) {
        await fs.writeFile(root + '/started', 'yes');
        while (true) {
          try { await fs.access(root + '/release'); break; }
          catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
        }
      }
      return { latest: String(call), releases: [{ version: String(call) }] };
    };
    export const createHarnessManager = () => ({
      async install(id, { onStarted, signal }) {
        onStarted();
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        return { ok: false, code: "cancelled" };
      },
      versions, latestRelease: async () => ({ version: '1' }),
      toolchains: { latestRelease: async () => ({ version: '1' }) },
      packages: { versions }, paths: { stateDir: root },
    });
  `);
  const { base, logs } = await startSetup(t, root, { env: { T3_HARNESS_MODULE: harness } });
  const request = (route, body) => fetch(base + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-t3-setup-key": "fixture", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { root, base, logs, request };
}

test("a running install returns early, rejects duplicates and allows queued and active cancellation", { timeout: 15000 }, async t => {
  const { request } = await fixture(t);
  for (const [action, id, status, code] of [
    ["install", "claude", 202, "started"],
    ["install", "claude", 409, "busy"],
    ["install", "codex", 202, "queued"],
    ["cancel", "codex", 200, "cancelled"],
    ["cancel", "codex", 404, "not-running"],
    ["cancel", "claude", 202, "cancelling"],
  ]) {
    const response = await request("/harnesses/" + action, { id });
    assert.equal(response.status, status, code);
    assert.equal((await response.json()).code, code);
  }
});

test("version routes refresh reopened pickers and detach reads after a manual check", { timeout: 15000 }, async (t) => {
  const { root, base, logs, request } = await fixture(t);
  const read = async (id, target = "harnesses") => {
    const response = await request(`/${target}/versions?id=${id}`);
    assert.equal(response.status, 200, logs());
    return response.json();
  };
  assert.equal((await fetch(base + "/harnesses/versions?id=claude")).status, 401);
  for (const [id, target] of [["claude", "harnesses"], ["jq", "packages"]]) {
    assert.equal((await read(id, target)).latest, "1");
    assert.equal((await read(id, target)).latest, "2", "reopening fetches a new list");
  }
  const old = read("codex");
  for (let i = 0; i < 100; i++) {
    try { await fs.access(path.join(root, "started")); break; } catch { await pause(10); }
  }
  await fs.access(path.join(root, "started"));
  assert.equal((await request("/updates/check", {})).status, 202);
  assert.equal((await read("codex")).latest, "2", "manual check detaches the older pending list");
  await fs.writeFile(path.join(root, "release"), "yes");
  assert.equal((await old).latest, "1");
  assert.equal((await read("codex")).latest, "3", "old completion cannot become the next picker result");
});
