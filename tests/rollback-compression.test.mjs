import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("../scripts/compress-rollback-archive.sh", import.meta.url));
const linux = process.platform === "linux";
const skip = !linux || spawnSync("zstd", ["--version"]).status !== 0;

function fixture(t) {
  const root = mkdtempSync(tmpdir() + "/rollback-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = root + "/pre update";
  mkdirSync(dir);
  const archive = dir + "/state.tar";
  const backup = archive + ".zst";
  writeFileSync(root + "/state", "rollback contents");
  execFileSync("tar", ["-cf", archive, "-C", root, "state"]);
  const bytes = readFileSync(archive);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const env = { ...process.env, PATH: root + ":" + process.env.PATH };
  const run = (...args) => spawnSync("bash", [script, ...args], { encoding: "utf8", env });
  const remove = () => run("--apply", "--remove-source", digest, archive);
  return { root, dir, archive, backup, bytes, digest, run, remove };
}

test("preview is read-only and rejects unsafe paths and links", { skip: !linux }, (t) => {
  const { root, dir, archive, backup, run, remove } = fixture(t);
  const preview = run(archive);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Dry run/);
  assert.match(preview.stdout, /Required for compression/);
  assert.notEqual(remove().status, 0);
  assert.deepEqual(readdirSync(dir), ["state.tar"]);
  writeFileSync(root + "/state.tar", "unrelated");
  symlinkSync(dir, root + "/pre-alias");

  for (const path of [root + "/state.tar", root + "/pre-alias/state.tar", "pre/state.tar"]) {
    assert.notEqual(run(path).status, 0);
  }
  symlinkSync(root + "/missing", backup);
  assert.notEqual(run(archive).status, 0);
  rmSync(backup);
  linkSync(archive, root + "/other");
  assert.notEqual(run(archive).status, 0);
});

test("insufficient space and compressor failure leave only the original", { skip: !linux }, (t) => {
  const { root, dir, archive, bytes, run } = fixture(t);
  writeFileSync(root + "/df", "#!/bin/sh\necho 0\n", { mode: 0o700 });
  assert.match(run("--apply", archive).stderr, /Insufficient free space/);
  rmSync(root + "/df");
  writeFileSync(root + "/zstd", "#!/bin/sh\necho partial\nexit 1\n", { mode: 0o700 });
  assert.notEqual(run("--apply", archive).status, 0);
  assert.deepEqual(readdirSync(dir), ["state.tar"]);
  assert.deepEqual(readFileSync(archive), bytes);
});

test("compress, retry, confirm separately and restore the exact tar", { skip }, (t) => {
  const { dir, archive, backup, bytes, digest, run, remove } = fixture(t);
  const result = run("--apply", archive);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(digest));
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  const inode = statSync(backup).ino;
  assert.equal(run("--apply", archive).status, 0);
  assert.equal(statSync(backup).ino, inode);
  assert.notEqual(run("--remove-source", digest, archive).status, 0);
  assert.notEqual(run("--apply", "--remove-source", "0".repeat(64), archive).status, 0);
  assert.deepEqual(readFileSync(archive), bytes);
  const removed = remove();
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(readdirSync(dir), ["state.tar.zst"]);
  assert.deepEqual(execFileSync("zstd", ["-dc", backup]), bytes);
});

test("invalid tar, corrupt zstd and valid but unrelated zstd never replace or remove files", { skip }, (t) => {
  const { root, archive, backup, bytes, run, remove } = fixture(t);
  writeFileSync(archive, "invalid tar");
  assert.notEqual(run("--apply", archive).status, 0);
  assert.equal(existsSync(backup), false);
  writeFileSync(archive, bytes);
  for (const data of [
    execFileSync("zstd", ["-c", archive]).subarray(0, -1),
    execFileSync("gzip", ["-c", archive]),
    execFileSync("zstd", ["-c", root + "/state"]),
  ]) {
    writeFileSync(backup, data);
    assert.notEqual(run("--apply", archive).status, 0);
    assert.notEqual(remove().status, 0);
    assert.deepEqual(readFileSync(backup), data);
    assert.deepEqual(readFileSync(archive), bytes);
  }
});
