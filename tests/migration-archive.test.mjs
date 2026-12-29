import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import test from "node:test";

const script = readFileSync(new URL("../scripts/offload-migration-archive.sh", import.meta.url), "utf8");
const production = "/var/lib/t3code-migration/source";
const name = "source-tmp.tar.gz";

function fixture(t) {
  const source = mkdtempSync("/dev/shm/migration-");
  t.after(() => rmSync(source, { recursive: true, force: true }));
  const directory = mkdtempSync("/tmp/migration backup-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const archive = source + "/" + name;
  const backup = directory + "/" + name;
  writeFileSync(source + "/catalogue", "keep");
  execFileSync("tar", ["-czf", archive, "-C", source, "catalogue"]);
  const checksum = createHash("sha256").update(readFileSync(archive)).digest("hex");
  const isolated = script.replaceAll(production, source);
  assert.match(isolated, new RegExp("source_dir=" + source));
  const run = (...args) => spawnSync("bash", ["-c", isolated, "fixture", ...args], { encoding: "utf8" });
  const remove = () => run("--apply", "--remove-source", checksum, directory);
  return { source, directory, archive, backup, checksum, run, remove };
}

const skip = process.platform !== "linux" || !existsSync("/dev/shm") ||
  statSync("/dev/shm").dev === statSync("/tmp").dev ||
  execFileSync("stat", ["-f", "-c", "%T", "/tmp"], { encoding: "utf8" }).trim() === "tmpfs";

test("offload previews, verifies, retries and removes only the confirmed archive", { skip }, (t) => {
  const { source, directory, archive, backup, checksum, run, remove } = fixture(t);
  const preview = run(directory);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Dry run/);
  assert.notEqual(remove().status, 0);
  assert.deepEqual(readdirSync(directory), []);
  const copy = run("--apply", directory);
  assert.equal(copy.status, 0, copy.stderr);
  assert.ok(copy.stdout.includes(checksum));
  assert.deepEqual(readFileSync(backup), readFileSync(archive));
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  const inode = statSync(backup).ino;
  assert.equal(run("--apply", directory).status, 0);
  assert.equal(statSync(backup).ino, inode);
  assert.notEqual(run("--remove-source", checksum, directory).status, 0);
  assert.notEqual(run("--apply", "--remove-source", "0".repeat(64), directory).status, 0);
  assert.ok(existsSync(archive));
  const result = remove();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(source), ["catalogue"]);
  assert.equal(readFileSync(source + "/catalogue", "utf8"), "keep");
  assert.equal(execFileSync("tar", ["-xOzf", backup, "catalogue"], { encoding: "utf8" }), "keep");
});

test("refuses same filesystem, links and conflicting backups", { skip }, (t) => {
  const { source, directory, archive, backup, run, remove } = fixture(t);
  assert.match(run("--apply", source).stderr, /separate filesystem/);
  symlinkSync(archive, backup);
  assert.notEqual(remove().status, 0);
  rmSync(backup);
  writeFileSync(backup, "different");
  assert.match(remove().stderr, /mismatch/);
  assert.equal(readFileSync(backup, "utf8"), "different");
  linkSync(archive, source + "/alias");
  assert.match(run("--apply", directory).stderr, /hard links/);
  rmSync(archive);
  symlinkSync(source + "/alias", archive);
  assert.match(run("--apply", directory).stderr, /symlinks/);
});

test("invalid archives stay local", { skip }, (t) => {
  const { archive, directory, run } = fixture(t);
  writeFileSync(archive, "truncated");
  assert.notEqual(run("--apply", directory).status, 0);
  assert.deepEqual(readdirSync(directory), []);
  assert.ok(existsSync(archive));
});

test("source changes after copying prevent removal", { skip }, (t) => {
  const { archive, backup, directory, run, remove } = fixture(t);
  assert.equal(run("--apply", directory).status, 0);
  const saved = readFileSync(backup);
  writeFileSync(archive, "changed");
  assert.match(remove().stderr, /differs from confirmation/);
  assert.deepEqual(readFileSync(backup), saved);
  assert.equal(readFileSync(archive, "utf8"), "changed");
});
