import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const entrypoint = fileURLToPath(new URL("../docker/entrypoint.sh", import.meta.url));
// Stop at the first external command, before any account or volume changes.
const run = (ids) => spawnSync("bash", ["-c", `
  realpath() { printf '%s' "$T3CODE_HOST" >&3; printf 'validated:%s:%s' "$PUID" "$PGID" >&2; return 99; }
  id() { return 99; }
  export -f realpath id
  exec bash "$1" 3>&1
`, "fixture", entrypoint], { encoding: "utf8", env: { PATH: process.env.PATH, T3_RUN_DIR: "/tmp/t3-boot-test/run", T3_STEP_DOWN_LIB: fileURLToPath(new URL("../docker/lib", import.meta.url)), ...ids } });

test("invalid owner ids fail before account tools or volume changes", () => {
  for (const name of ["PUID", "PGID"]) for (const value of ["-1", "abc", "1 2", "1\n2", "4294967295", "9".repeat(100)]) {
    const result = run({ [name]: value });
    assert.equal(result.status, 1, `${name}=${JSON.stringify(value)}`);
    assert.match(result.stderr, new RegExp(`ERROR: ${name} must be`));
    assert.doesNotMatch(result.stderr, /validated:/);
  }
});

test("root user ids fail before account tools or volume changes", () => {
  for (const PUID of ["0", "000"]) {
    const result = run({ PUID, PGID: "0" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ERROR: PUID must be nonzero/);
    assert.doesNotMatch(result.stderr, /validated:/);
  }
});

test("valid owner ids reach boot as decimal integers", () => {
  for (const [ids, expected] of [[{}, "1000:1000"], [{ PUID: "", PGID: "" }, "1000:1000"], [{ PGID: "000" }, "1000:0"], [{ PUID: "0001001", PGID: "4294967294" }, "1001:4294967294"]]) {
    const result = run(ids);
    assert.equal(result.status, 99);
    assert.equal(result.stderr, `validated:${expected}`);
  }
});

const wildcard = "0.0.0.0";
const loopback = "127.0.0.1";

for (const [name, serve, port, direct, host, expected] of [
  ["quickstart", "", "", "", wildcard, wildcard],
  ["direct ports with Serve", "1", "", "0", wildcard, wildcard],
  ["single port without Serve", "0", "8080", "0", wildcard, wildcard],
  ["single port with Serve", "1", "8080", "0", wildcard, loopback],
  ["explicit direct bind", "1", "8080", "1", wildcard, wildcard],
  ["custom address", "1", "8080", "0", "192.0.2.1", "192.0.2.1"],
]) {
  test(name, () => {
    const result = run({ T3CODE_TAILSCALE_SERVE: serve, T3_SINGLE_PORT: port, T3_ALLOW_DIRECT_BIND: direct, T3CODE_HOST: host });
    assert.equal(result.status, 99);
    assert.equal(result.stdout, expected);
  });
}
