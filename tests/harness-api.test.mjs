import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { CATALOGUE } from "../docker/harness/catalogue.mjs";
import { startSetup } from "./lib/setup-server.mjs";

test("prefixed lifecycle routes require authentication and expose every managed agent", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "t3-harness-api-"));
  const { base } = await startSetup(t, root, { prefix: "/__setup" });
  const headers = { "x-t3-setup-key": "fixture", "content-type": "application/json" };
  assert.equal((await fetch(base + "/harnesses")).status, 401);
  for (const route of ["/harnesses", "/status"]) {
    const response = await fetch(base + route, { headers });
    assert.equal(response.status, 200, route);
    const { harnesses } = await response.json();
    if (route === "/harnesses") assert.equal(harnesses.length, CATALOGUE.length);
    for (const { id } of CATALOGUE) {
      const row = harnesses.find(agent => agent.id === id);
      assert.ok(row, id);
      for (const field of ["runnable", "installedVersion", "failed", "inProgress", "executable"]) {
        assert.ok(field in row, `${route} missing ${id}.${field}`);
      }
    }
  }
  for (const action of ["install", "update", "uninstall"]) {
    const url = base + "/harnesses/" + action;
    const request = { method: "POST", body: JSON.stringify({ id: "unknown-agent" }) };
    assert.equal((await fetch(url, request)).status, 401, action);
    const response = await fetch(url, { ...request, headers });
    assert.equal(response.status, 404, action);
    assert.equal((await response.json()).code, "unknown-harness", action);
  }
});
