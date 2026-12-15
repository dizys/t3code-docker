// Regression tests for setup/harness robustness: atomic policy writes
// and cheap-by-default status polls.
//
//   node --test tests/setup-harness-robustness.test.mjs
import { MemoryFs, RecordingFs } from "./lib/memory-fs.mjs";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_POLICY,
  normalizePolicy,
  readPolicy,
  readUpdateState,
  writePolicy,
  writeUpdateState,
} from "../docker/setup/auto-update.mjs";
import { createHarnessCache } from "../docker/setup/cache.mjs";
import { createHarnessManager } from "../docker/harness/index.mjs";

const STATE_DIR = "/home/t3/.local/state/mise";

test("a crash between temp write and rename keeps the prior policy", async () => {
  // Seed a complete policy with a working fs, then fail renames to simulate
  // power loss mid-commit.
  const seed = new MemoryFs();
  const enabled = normalizePolicy({ providers: { enabled: true, checkMinutes: 60, idleMinutes: 10 } });
  await writePolicy(seed, STATE_DIR, { providers: { enabled: true, checkMinutes: 60, idleMinutes: 10 } });
  const committed = await seed.readFile(`${STATE_DIR}/setup/auto-update.json`);
  assert.ok(committed.includes('"enabled": true'));

  seed.rename = async () => { throw Object.assign(new Error("power loss"), { code: "EIO" }); };
  await assert.rejects(() => writePolicy(seed, STATE_DIR, { providers: { enabled: false } }), { code: "EIO" });
  // The target still holds the whole prior document: readers never see a mix.
  assert.equal(await seed.readFile(`${STATE_DIR}/setup/auto-update.json`), committed);
  assert.deepEqual(await readPolicy(seed, STATE_DIR), enabled);
});

test("concurrent policy writes land whole, never torn", async () => {
  const fs = new RecordingFs();
  const a = { providers: { enabled: true, checkMinutes: 60, idleMinutes: 10 } };
  const b = { toolchains: { enabled: true, checkMinutes: 120, idleMinutes: 20 } };
  await Promise.all([writePolicy(fs, STATE_DIR, a), writePolicy(fs, STATE_DIR, b)]);
  const raw = await fs.readFile(`${STATE_DIR}/setup/auto-update.json`);
  const parsed = JSON.parse(raw);
  assert.ok(
    (parsed.providers.enabled === true && parsed.toolchains.enabled === false) ||
    (parsed.providers.enabled === false && parsed.toolchains.enabled === true),
    `expected one whole write to win, got ${raw}`,
  );
  // Unique temp names per write: no shared pid-only path to interleave on.
  assert.ok(fs.writtenTemps.length >= 2, `expected temp files, got ${fs.writtenTemps}`);
  assert.equal(new Set(fs.writtenTemps).size, fs.writtenTemps.length, "temp names collided");
  assert.ok(fs.writtenTemps.every((tmp) => !tmp.endsWith(`.tmp.${process.pid}`)), "pid-only temp name used");
});

test("a torn policy file recovers to defaults (schedules stay off, never half-on)", async () => {
  const fs = new MemoryFs();
  fs.seedFile(`${STATE_DIR}/setup/auto-update.json`, '{"version":2,"providers":{"enabled":tru');
  assert.deepEqual(await readPolicy(fs, STATE_DIR), JSON.parse(JSON.stringify(DEFAULT_POLICY)));
  const stateFs = new MemoryFs();
  stateFs.seedFile(`${STATE_DIR}/setup/auto-update-state.json`, '{"lastProviderCheckAt":12');
  const state = await readUpdateState(stateFs, STATE_DIR);
  assert.equal(state.lastProviderCheckAt, null);
  assert.equal(state.lastProviderRunAt, null);
});

test("a crash between temp write and rename keeps the prior update state", async () => {
  const seed = new MemoryFs();
  await writeUpdateState(seed, STATE_DIR, { lastResult: "before" });
  const committed = await seed.readFile(`${STATE_DIR}/setup/auto-update-state.json`);
  seed.rename = async () => { throw Object.assign(new Error("power loss"), { code: "EIO" }); };
  await assert.rejects(() => writeUpdateState(seed, STATE_DIR, { lastResult: "after" }), { code: "EIO" });
  assert.equal(await seed.readFile(`${STATE_DIR}/setup/auto-update-state.json`), committed);
  assert.equal((await readUpdateState(seed, STATE_DIR)).lastResult, "before");
});

// --- cheap-by-default status polls -------------------------------------------

const HOME = "/home/t3";
const INSTALL = path.join(HOME, ".local/share/mise/installs/claude/2.1.0");
const EXECUTABLE = path.join(INSTALL, "claude");

/** Manager world with claude installed; counts non-mise CLI probe subprocesses. */
function probeWorld() {
  const fs = new MemoryFs();
  fs.seedFile(EXECUTABLE, "fixture", 0o755);
  const probes = [];
  const miseListing = {
    claude: [{
      version: "2.1.0",
      requested_version: "2.1.0",
      install_path: INSTALL,
      installed: true,
      active: true,
      source: { type: "mise.toml", path: path.join(HOME, ".config/mise/config.toml") },
    }],
  };
  const run = async (argv) => {
    if (argv[0] === "mise") return { code: 0, stdout: JSON.stringify(miseListing), stderr: "", error: null };
    probes.push(argv);
    if (argv[0] === EXECUTABLE) return { code: 0, stdout: '{"loggedIn":true}', stderr: "", error: null };
    return { code: 0, stdout: "", stderr: "", error: null };
  };
  const manager = createHarnessManager({
    env: {},
    home: HOME,
    fs,
    run,
    now: () => 1_700_000_000_000,
    pid: 4242,
    arch: "x64",
  });
  return { manager, probes };
}

test("status() defaults to cheap: no CLI probes spawned", async () => {
  const { manager, probes } = probeWorld();
  const { harnesses } = await manager.status();
  const claude = harnesses.find((row) => row.id === "claude");
  assert.equal(claude.installed, true);
  assert.equal(claude.authenticated, null, "cheap polls report no verdict, not a fresh probe");
  assert.deepEqual(probes, [], "default status() must not fork CLI probes");
});

test("status({ authenticate: true }) still probes for a fresh verdict", async () => {
  const { manager, probes } = probeWorld();
  const { harnesses } = await manager.status({ authenticate: true });
  const claude = harnesses.find((row) => row.id === "claude");
  assert.equal(claude.authenticated, true);
  assert.ok(probes.some((argv) => argv[0] === EXECUTABLE), "expected a CLI probe");
});

test("resolve() still probes by default, for callers that need fresh auth", async () => {
  const { manager, probes } = probeWorld();
  const facts = await manager.resolve("claude");
  assert.equal(facts.authenticated, true);
  assert.ok(probes.some((argv) => argv[0] === EXECUTABLE), "expected a CLI probe");
});

test("auth refresh happens only on TTL expiry or mutation", async () => {
  let fullCalls = 0;
  let clock = 1_000_000;
  const cache = createHarnessCache({
    full: async () => {
      fullCalls += 1;
      return { harnesses: [{ id: "claude", signedIn: true }], degraded: [] };
    },
    cheap: async () => ({ harnesses: [{ id: "claude", signedIn: false }], degraded: [] }),
    budgetMs: 1000,
    refreshIntervalMs: 15 * 60 * 1000,
    now: () => clock,
  });
  await cache.snapshot();
  assert.equal(fullCalls, 1);
  // Polls inside the 15-minute window reuse the warm verdicts, no refresh.
  for (let poll = 0; poll < 5; poll += 1) {
    clock += 15_000;
    const snap = await cache.snapshot();
    assert.equal(snap.source, "cache");
    assert.deepEqual(snap.harnesses, [{ id: "claude", signedIn: true }]);
  }
  assert.equal(fullCalls, 1, "polls must not re-probe inside the TTL");
  // A mutation invalidates: the next poll refreshes immediately.
  await cache.invalidate();
  assert.equal(fullCalls, 2);
});

test('fresh local facts retain cached auth without retaining old connection modes or versions',async()=>{
  let calls=0,clock=1_000_000;
  const cleared=[];
  let row={id:'codex',executable:'/managed/codex/1/bin',version:'1',installed:true,runnable:true,credentialsPresent:true,t3OwnSignIn:false};
  const cache=createHarnessCache({freshLocal:true,onLocalChange:id=>cleared.push(id),now:()=>clock,refreshIntervalMs:15*60*1000,
    full:async()=>{calls++;return {harnesses:[{...row,signedIn:true}],degraded:[]};},
    cheap:async()=>({harnesses:[{...row,signedIn:null}],degraded:[]})});
  assert.equal((await cache.snapshot()).harnesses[0].signedIn,true);
  row={...row,t3OwnSignIn:true,operation:'external-update'};clock+=15_000;
  const mode=await cache.snapshot();
  assert.equal(mode.harnesses[0].t3OwnSignIn,true);
  assert.equal(mode.harnesses[0].operation,'external-update');
  assert.equal(mode.harnesses[0].signedIn,true);
  assert.equal(calls,1,'native mode changes need no new authentication probes');
  assert.deepEqual(cleared,[],'connection mode changes leave the matching CLI verdict cached');
  row={...row,version:'2',executable:'/managed/codex/2/bin'};clock+=15_000;
  const updated=await cache.snapshot();
  assert.equal(updated.harnesses[0].version,'2');
  assert.equal(updated.harnesses[0].signedIn,null,'a new executable cannot inherit the old sign-in verdict');
  assert.deepEqual(cleared,['codex'],'clear the manager verdict before the next full read can reuse it');
  await cache.snapshot();
  assert.equal(calls,2,'an installation change makes the next authentication refresh due');
});

test('fresh local inventories remove missing agents and report local read failures honestly',async()=>{
  let rows=[{id:'codex',installed:true,executable:'/managed/codex',version:'1',runnable:true}],fail=false;
  const cache=createHarnessCache({freshLocal:true,
    full:async()=>({harnesses:rows.map(row=>({...row,signedIn:true})),degraded:[]}),
    cheap:async()=>{if(fail)throw new Error('local inventory unavailable');return {harnesses:rows.map(row=>({...row,signedIn:null})),degraded:[]};}});
  await cache.snapshot();rows=[];
  assert.deepEqual((await cache.snapshot()).harnesses,[],'a cached row cannot resurrect an agent removed locally');
  fail=true;
  const unavailable=await cache.snapshot();
  assert.equal(unavailable.stale,true);
  assert.ok(unavailable.degraded.some(row=>String(row.error).includes('local inventory unavailable')));
});

test('fresh local reads share the status budget and cannot hang a warm response',async()=>{
  let stalled=false;
  const row={id:'codex',installed:true,runnable:true,executable:'/managed/codex',version:'1'};
  const cache=createHarnessCache({freshLocal:true,budgetMs:400,
    full:async()=>({harnesses:[{...row,signedIn:true}],degraded:[]}),
    cheap:async()=>{if(stalled)return new Promise(()=>{});return {harnesses:[{...row,signedIn:null}],degraded:[]};}});
  await cache.snapshot();stalled=true;
  const started=Date.now(),answer=await cache.snapshot();
  assert.ok(Date.now()-started<550,'one local read must not add a second request budget');
  assert.equal(answer.harnesses[0].signedIn,true);
  assert.equal(answer.stale,true);
  assert.ok(answer.degraded.some(row=>row.what==='harness probes'));
});
