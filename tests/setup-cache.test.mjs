import assert from "node:assert/strict";
import test from "node:test";

import {
  createProviderCache,
  createHarnessCache,
  createListCache,
  createTtlCache,
} from "../docker/setup/cache.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const manualClock = () => {
  let at = 1_700_000_000_000;
  return { now: () => at, advance: (ms) => { at += ms; } };
};

function providerWorld({ disk = null, fetchList = null, clock = manualClock() } = {}) {
  const world = {
    clock,
    disk,
    writes: [],
    fetches: 0,
    fetchGate: null, // when set, fetch waits for release()
  };
  const deps = {
    now: clock.now,
    ttlMs: 60_000,
    minRefreshIntervalMs: 0,
    fallback: [{ id: "bundled", name: "Bundled" }],
    readFile: async () => {
      if (world.disk === null) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return world.disk;
    },
    writeFile: async (data) => { world.writes.push(data); },
    mkdir: async () => {},
    fetchList: async () => {
      world.fetches += 1;
      if (world.fetchGate) await world.fetchGate;
      if (fetchList) return fetchList();
      return [{ id: "live", name: "Live" }];
    },
  };
  return { world, deps };
}

test("a cold provider cache serves the bundled fallback and refreshes behind it", async () => {
  const { world, deps } = providerWorld();
  const cache = createProviderCache(deps);
  const [snap, concurrent] = await Promise.all([cache.snapshot(), cache.snapshot()]);
  assert.equal(concurrent.source, "bundled");
  assert.deepEqual(snap.list, [{ id: "bundled", name: "Bundled" }]);
  assert.equal(snap.source, "bundled");
  assert.equal(snap.stale, true);
  assert.equal(snap.at, null);
  // The refresh was kicked off without blocking the answer.
  await settle();
  assert.equal(world.fetches, 1);
  const warmed = await cache.snapshot();
  assert.equal(warmed.stale, false);
  await settle();
  assert.equal(world.fetches, 1);
  assert.equal(warmed.source, "live");
  assert.deepEqual(warmed.list, [{ id: "live", name: "Live" }]);
  assert.equal(world.writes.length, 1);
  assert.equal(JSON.parse(world.writes[0]).list[0].id, "live");
});

test("a warm disk cache is served immediately, even when stale", async () => {
  const diskList = [{ id: "disk", name: "Disk" }];
  const { world, deps } = providerWorld({
    disk: JSON.stringify({ at: 1_000, list: diskList }),
  });
  // Gate the fetch so the test can prove the answer did not wait on it.
  let release = null;
  world.fetchGate = new Promise((resolve) => { release = resolve; });
  const cache = createProviderCache(deps);
  const snap = await cache.snapshot();
  assert.deepEqual(snap.list, diskList);
  assert.equal(snap.source, "disk");
  assert.equal(snap.stale, true);
  release();
  await settle();
  assert.deepEqual(cache.peek().list, [{ id: "live", name: "Live" }]);
});

test("a failed catalogue fetch keeps serving the fallback", async () => {
  const { world, deps } = providerWorld({
    fetchList: async () => { throw new Error("offline"); },
  });
  const cache = createProviderCache(deps);
  const first = await cache.snapshot();
  assert.equal(first.source, "bundled");
  await settle();
  assert.equal(world.fetches, 1);
  // A later poll still answers; the failure never rejects the endpoint.
  const second = await cache.snapshot();
  assert.deepEqual(second.list, [{ id: "bundled", name: "Bundled" }]);
  await settle();
  assert.equal(world.fetches, 2);
});

// ---------------------------------------------------------------------------
// Harness facts

function harnessWorld({ fullFails = false, cheapFails = false, clock = manualClock() } = {}) {
  const world = {
    clock,
    fullCalls: 0,
    cheapCalls: 0,
    fullGate: null,
  };
  const rows = (kind) => [{ id: "claude", signedIn: kind === "full" }];
  const deps = {
    now: clock.now,
    budgetMs: 50,
    refreshIntervalMs: 1_000,
    liveTtlMs: 500,
    full: async () => {
      world.fullCalls += 1;
      if (world.fullGate) await world.fullGate;
      if (fullFails) throw new Error("probe failed");
      return { harnesses: rows("full"), degraded: [] };
    },
    cheap: async () => {
      world.cheapCalls += 1;
      if (cheapFails) throw new Error("mise gone");
      return { harnesses: rows("cheap"), degraded: [] };
    },
  };
  return { world, deps };
}

test("a fast authenticated refresh is served live", async () => {
  const { world, deps } = harnessWorld();
  const cache = createHarnessCache(deps);
  const [snap, concurrent] = await Promise.all([cache.snapshot(), cache.snapshot()]);
  assert.equal(concurrent.source, "live");
  assert.equal(snap.source, "live");
  assert.equal(snap.stale, false);
  assert.deepEqual(snap.harnesses, [{ id: "claude", signedIn: true }]);
  assert.ok(typeof snap.at === "number");
  assert.equal(world.fullCalls, 1);
});

test("a slow refresh serves cheap local facts and warms the next poll", async () => {
  const { world, deps } = harnessWorld();
  const gate = deferred();
  world.fullGate = gate.promise;
  const cache = createHarnessCache(deps);
  const first = await cache.snapshot();
  assert.equal(first.source, "cheap");
  assert.equal(first.stale, true);
  assert.deepEqual(first.harnesses, [{ id: "claude", signedIn: false }]);
  assert.equal(first.refreshing, true, "the refresh keeps running in the background");
  // Let the slow refresh land, then poll again inside the warm window.
  gate.resolve();
  await settle();
  const second = await cache.snapshot();
  assert.equal(second.source, "cache");
  assert.deepEqual(second.harnesses, [{ id: "claude", signedIn: true }]);
  assert.equal(world.fullCalls, 1, "the second poll reused the landed refresh");
});

test("the refresh interval gates background work", async () => {
  const { world, deps } = harnessWorld();
  const cache = createHarnessCache(deps);
  await cache.snapshot();
  assert.equal(world.fullCalls, 1);
  // Still inside the 1s interval: no new refresh, warm facts served as cache.
  const second = await cache.snapshot();
  assert.equal(world.fullCalls, 1);
  assert.equal(second.source, "cache");
  assert.equal(second.stale, false, "seconds-old facts are not called stale");
  // Past the interval and past the live TTL: a new refresh starts.
  world.clock.advance(60_000);
  const third = await cache.snapshot();
  assert.equal(world.fullCalls, 2);
  assert.equal(third.source, "cache");
  assert.equal(third.refreshing, true);
});

for (const slower of ["local", "auth"]) {
  test("one auth failure is reported when " + slower + " finishes last", async () => {
    const gate = deferred();
    const local = [{ id: "codex", installed: true }];
    const cache = createHarnessCache({
      full: async () => {
        if (slower === "auth") await gate.promise;
        throw new Error("authentication unavailable");
      },
      cheap: async () => {
        if (slower === "local") await gate.promise;
        return { harnesses: local, degraded: [] };
      },
    });
    const pending = cache.snapshot();
    await settle();
    gate.resolve();
    const result = await pending;
    assert.equal(result.source, "cheap");
    assert.equal(result.stale, true);
    assert.deepEqual(result.harnesses, local);
    assert.deepEqual(result.degraded, [{ what: "harness refresh", error: "authentication unavailable" }]);
  });
}

test("total probe failure is unavailable, never a rejection", async () => {
  const { deps } = harnessWorld({ fullFails: true, cheapFails: true });
  const cache = createHarnessCache(deps);
  const snap = await cache.snapshot();
  assert.equal(snap.source, "unavailable");
  assert.deepEqual(snap.harnesses, []);
  assert.equal(snap.stale, true);
  assert.ok(snap.degraded.length > 0);
});

test("explicit cheap polls never start an authenticated refresh", async () => {
  const { world, deps } = harnessWorld();
  const cache = createHarnessCache(deps);
  const snap = await cache.snapshotCheap();
  assert.equal(snap.source, "cheap");
  assert.equal(snap.stale, false);
  assert.equal(world.fullCalls, 0);
  assert.equal(world.cheapCalls, 1);
});

test("invalidate refreshes now so the next poll cannot serve pre-write facts", async () => {
  const { world, deps } = harnessWorld();
  const cache = createHarnessCache(deps);
  const first = await cache.snapshot();
  assert.equal(first.source, "live");
  assert.equal(world.fullCalls, 1);

  // A credential write lands between the two polls. Without the invalidation
  // the warm snapshot (refreshIntervalMs has not elapsed) would answer the
  // second poll with the verdict from before the write.
  await cache.invalidate();
  assert.equal(world.fullCalls, 2, "invalidate refreshes instead of clearing only");

  const second = await cache.snapshot();
  assert.deepEqual(second.harnesses, first.harnesses);
  assert.equal(second.stale, false);
  assert.equal(world.fullCalls, 2, "the next poll reused the invalidated refresh");
});

test("invalidate is bounded: a stalled refresh leaves the next poll a cheap answer", async () => {
  const { world, deps } = harnessWorld();
  const gate = deferred();
  world.fullGate = gate.promise;
  const cache = createHarnessCache(deps);
  assert.equal(await cache.invalidate(), false);
  assert.equal((await cache.snapshot()).source, "cheap");
  gate.resolve();
  await settle();
  const later = await cache.snapshot();
  assert.deepEqual(later.harnesses, [{ id: "claude", signedIn: true }]);
  assert.ok(world.fullCalls >= 1, "a refresh was attempted");
});

test("invalidate does not reuse a refresh that began before the write", async () => {
  const clock = manualClock();
  let signedIn = false;
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let held = false;
  const cache = createHarnessCache({
    now: clock.now,
    budgetMs: 50,
    refreshIntervalMs: 1_000,
    liveTtlMs: 500,
    full: async () => {
      // Capture the verdict at the start, the way a real probe batch does.
      const captured = signedIn;
      calls.push(captured);
      if (!held) {
        held = true;
        await gate;
      }
      return { harnesses: [{ id: "claude", signedIn: captured }], degraded: [] };
    },
    cheap: async () => ({ harnesses: [{ id: "claude", signedIn }], degraded: [] }),
  });

  signedIn = false;
  const pending = cache.snapshot();       // starts a refresh with pre-write facts
  await settle();
  assert.deepEqual(calls, [false], "the in-flight refresh captured the old verdict");
  signedIn = true;                         // the credential write lands
  const invalidating = cache.invalidate(); // must not just join that refresh
  assert.equal(await invalidating, false, "the wait is bounded");
  release();
  await pending;
  await settle();
  const after = await cache.snapshot();
  assert.equal(after.harnesses[0].signedIn, true, "the next poll must see the write");
  assert.deepEqual(calls, [false, true], "a refresh started after the write");
});

test("one poll answers within its budget even when the refresh never lands", async () => {
  const cache = createHarnessCache({
    full: () => new Promise(() => {}), // a probe that hangs for ever
    cheap: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { harnesses: [{ id: "claude" }], degraded: [] };
    },
    budgetMs: 400,
    cheapReserveMs: 150,
  });
  const started = Date.now();
  const snap = await cache.snapshot();
  const took = Date.now() - started;
  assert.equal(snap.source, "cheap");
  assert.deepEqual(snap.harnesses, [{ id: "claude" }]);
  assert.ok(took < 520, `answered in ${took}ms, budget 400ms`);
});

// Auth list reads must outlive a status request, without duplicate CLI work.
const settle = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

test('list snapshots return immediately, share pending reads, and warm later polls', async () => {
  const clock = manualClock(); const gate = deferred(); let calls = 0;
  const cache = createListCache({ read: () => { calls++; return gate.promise; }, now: clock.now });
  const first = cache.snapshot();
  assert.equal(first.value, null); assert.equal(first.refreshing, true); assert.equal(first.error, null);
  await settle(); clock.advance(6000);
  for (let i = 0; i < 20; i++) cache.snapshot();
  assert.equal(calls, 1);
  gate.resolve([{ sessionId: 'phone' }]); await settle();
  assert.deepEqual(cache.snapshot().value, [{ sessionId: 'phone' }]);
  assert.equal(cache.snapshot().stale, false); assert.equal(cache.snapshot().refreshing, false);
});

test('list refresh failures retain previous rows, report stale state, and throttle retries', async () => {
  const clock = manualClock(); let calls = 0; let fail = false;
  const cache = createListCache({ now: clock.now, read: async () => { calls++; if (fail) throw new Error('CLI timeout'); return [{ id: 'link' }]; } });
  cache.snapshot(); await settle(); fail = true; clock.advance(15000);
  const pending = cache.snapshot(); assert.equal(pending.stale, true); assert.equal(pending.value.length, 1);
  await settle(); const failed = cache.snapshot();
  assert.equal(failed.error, 'CLI timeout'); assert.equal(failed.value.length, 1);
  for (let i = 0; i < 20; i++) cache.snapshot(); assert.equal(calls, 2);
  fail = false; clock.advance(15000); cache.snapshot(); await settle();
  assert.equal(cache.snapshot().error, null); assert.equal(cache.snapshot().stale, false);
});

test('invalidation discards pre-mutation reads and clears rows until a fresh read', async () => {
  const old = deferred(); let calls = 0;
  const cache = createListCache({ read: () => ++calls === 1 ? old.promise : Promise.resolve([]) });
  cache.snapshot(); await settle(); cache.invalidate();
  assert.equal(cache.snapshot().value, null);
  old.resolve([{ sessionId: 'revoked' }]); await settle();
  assert.equal(cache.snapshot().value, null); await settle();
  assert.deepEqual(cache.snapshot().value, []); assert.equal(calls, 2);
});

test('invalid list responses are unavailable, while a verified empty list is available', async () => {
  let response = {}; const clock = manualClock();
  const cache = createListCache({ read: async () => response, now: clock.now });
  cache.snapshot(); await settle();
  assert.equal(cache.snapshot().value, null); assert.match(cache.snapshot().error, /Expected a list/);
  response = []; clock.advance(15000); cache.snapshot(); await settle();
  assert.deepEqual(cache.snapshot().value, []); assert.equal(cache.snapshot().error, null);
});


test("release-list cache shares pending reads but refreshes each new opening", async () => {
  const cache = createTtlCache({ ttlMs: 0 });
  let finish, calls = 0;
  const load = () => { calls++; return new Promise((resolve) => { finish = resolve; }); };
  const first = cache("claude", load);
  const concurrent = cache("claude", load);
  assert.equal(first, concurrent);
  await Promise.resolve();
  finish("1");
  assert.deepEqual(await Promise.all([first, concurrent]), ["1", "1"]);
  const reopened = cache("claude", load);
  await Promise.resolve();
  finish("2");
  assert.equal(await reopened, "2");
  assert.equal(calls, 2);
});

for (const rejectOld of [false, true]) test(`clearing release lists ignores an older ${rejectOld ? "failure" : "success"}`, async () => {
  const cache = createTtlCache({ ttlMs: 1000 });
  let finish, fail;
  const old = cache("claude", () => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
  await Promise.resolve();
  cache.clear();
  assert.equal(await cache("claude", async () => "new"), "new");
  if (rejectOld) {
    fail(new Error("old read failed"));
    await assert.rejects(old, /old read failed/);
  } else { finish("old"); await old; }
  assert.equal(await cache("claude", async () => "unexpected reload"), "new");
});

test("metadata cache retains successful results until expiry and retries failures", async () => {
  const clock = manualClock();
  const cache = createTtlCache({ ttlMs: 1000, now: clock.now });
  assert.equal(await cache("tool", async () => "first"), "first");
  clock.advance(999);
  assert.equal(await cache("tool", async () => "too soon"), "first");
  clock.advance(1);
  await assert.rejects(cache("tool", async () => { throw new Error("offline"); }), /offline/);
  assert.equal(await cache("tool", async () => "recovered"), "recovered");
});


test("warm status never waits for a stalled authentication refresh", async () => {
  const { world, deps } = harnessWorld();
  const cache = createHarnessCache(deps);
  const first = await cache.snapshot();
  let release;
  world.fullGate = new Promise(resolve => { release = resolve; });
  world.clock.advance(16000);
  try {
    const result = await Promise.race([cache.snapshot(), sleep(50).then(() => null)]);
    assert.ok(result, "cached facts should arrive before the auth probe settles");
    assert.deepEqual(result.harnesses, first.harnesses);
    assert.equal(result.refreshing, true);
    const concurrent = await cache.snapshot();
    assert.deepEqual(concurrent.harnesses, first.harnesses);
    assert.equal(world.fullCalls, 2);
  } finally { release(); }
});

test("cold status starts local facts alongside authentication", async () => {
  const cache = createHarnessCache({
    full: () => new Promise(() => {}),
    cheap: async () => ({ harnesses: [{ id: 'codex' }], degraded: [] }),
  });
  const result = await Promise.race([cache.snapshot(), sleep(300).then(() => null)]);
  assert.ok(result, "local inventory must not wait for the auth budget");
  assert.equal(result.source, 'cheap');
  assert.equal(result.refreshing, true);
});
