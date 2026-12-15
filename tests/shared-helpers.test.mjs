import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { testDirectory } from "./lib/test-directory.mjs";
import path from "node:path";
import test from "node:test";

import { chatterSlice } from "../docker/runtime/releases.mjs";
import { chatterSlice as harnessSlice, jsonFromChatter as harnessJson } from "../docker/harness/chatter-json.mjs";
import { chatterSlice as setupSlice, jsonFromChatter as setupJson } from "../docker/setup/chatter-json.mjs";
import { jsonFrom } from "../docker/setup/connect.mjs";
import { readCappedFile } from "../docker/setup/bounded-read.mjs";
import { writeFileAtomic, writeJsonAtomic } from "../docker/setup/atomic-write.mjs";

test("probes tolerate a log prefix but reject malformed or trailing output", () => {
  const json = '{"nested":{"ok":true}}';
  for (const slice of [chatterSlice, harnessSlice, setupSlice]) {
    assert.equal(slice("starting\n" + json), json);
    assert.equal(slice("no document"), null);
  }
  for (const parse of [harnessJson, setupJson, jsonFrom]) {
    assert.deepEqual(parse("starting\n" + json), { nested: { ok: true } });
    assert.equal(parse(json + " trailing"), null);
    assert.equal(parse("{ broken"), null);
    assert.equal(parse(null), null);
  }
});

test("capped reads enforce limits before open and bound short reads", async (t) => {
  const root = await testDirectory(t, "t3-shared-read-");
  const exact = path.join(root, "exact.md");
  await fs.writeFile(exact, "x".repeat(64));
  assert.equal((await readCappedFile(fs, exact, 64)).bytes, 64);
  const over = path.join(root, "over.md");
  await fs.writeFile(over, "x".repeat(65));
  let opened = 0;
  const guarded = { ...fs, open: async () => { opened += 1; throw new Error("oversized file opened"); } };
  await assert.rejects(readCappedFile(guarded, over, 64), /limit/);
  assert.equal(opened, 0);
  await assert.rejects(readCappedFile(fs, root, 64), /regular/);
  // Symlinks are not followed.
  const link = path.join(root, "link.md");
  await fs.symlink(exact, link);
  await assert.rejects(readCappedFile(fs, link, 64), { code: "ELOOP" });
  // Short reads accumulate until the limit plus one.
  const growing = path.join(root, "growing.md");
  await fs.writeFile(growing, "y".repeat(10));
  let calls = 0;
  const short = { ...fs, open: async (...args) => {
    const handle = await fs.open(...args);
    return { ...handle, stat: () => handle.stat(), close: () => handle.close(),
      read: async (buffer, offset, length, position) => {
        calls += 1;
        if (calls === 2) await fs.writeFile(growing, "y".repeat(100));
        return handle.read(buffer, offset, Math.min(length, 3), position);
      } };
  } };
  await assert.rejects(readCappedFile(short, growing, 64, { tooLarge: (bytes) => Object.assign(new Error("big:" + bytes), { code: "too_large", bytes }) }), { code: "too_large" });
  assert.ok(calls > 3);
  // The plain-"r" open used for the shared instruction file still follows links.
  const via = await readCappedFile(fs, link, 64, { flags: "r" });
  assert.equal(via.bytes, 64);
});

test("atomic writes replace durably with exact modes", async (t) => {
  const root = await testDirectory(t, "t3-shared-atomic-");
  const file = path.join(root, "nested", "store.json");
  await writeJsonAtomic(fs, file, { version: 1, servers: [{ name: "a" }] });
  assert.equal(await fs.readFile(file, "utf8"), '{\n  "version": 1,\n  "servers": [\n    {\n      "name": "a"\n    }\n  ]\n}\n');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await writeFileAtomic(fs, file, "replaced\n", 0o640);
  assert.equal(await fs.readFile(file, "utf8"), "replaced\n");
  assert.equal((await fs.stat(file)).mode & 0o777, 0o640);
  const leftovers = (await fs.readdir(path.dirname(file))).filter((name) => name.includes(".tmp."));
  assert.deepEqual(leftovers, []);
});
