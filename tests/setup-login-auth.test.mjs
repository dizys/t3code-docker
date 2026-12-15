// Real HTTP service: a custom key with punctuation must survive the
// login round-trip, an accepted key must reset the guessing delay however
// it arrived, and a hostile X-Forwarded-Prefix must never become the
// mount. Same harness as setup-auth-lists, against the real server in a
// disposable home.
import { startSetup } from "./lib/setup-server.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { processIdentity, supervisorRecord } from '../docker/runtime/supervision.mjs';

// Exercises every step that used to break: @ and # need decoding, = needs
// the first-= split, ; and % would corrupt an unencoded value.
const KEY = 'p@ss#x=1;100%';

test('punctuated key round-trips, throttle resets on any accepted key, hostile prefix is refused', { timeout: 30000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 't3-login-auth-'));
  const { base, pid } = await startSetup(t, root, { key: `  ${KEY} \n`, env: { T3_RUN_DIR: path.join(root, 'run') } });
  const timed = async (promise) => { const at = Date.now(); const response = await promise; return { response, ms: Date.now() - at }; };
  const login = (key, headers = {}) => fetch(`${base}/login`, {
    method: 'POST', redirect: 'manual', headers, body: new URLSearchParams({ key }),
  });

  // The cookie /login sets is accepted on the next request: before, the
  // encoded value never matched the raw key and this looped to unlock.
  const good = await login(KEY);
  assert.equal(good.status, 303);
  const setCookie = good.headers.get('set-cookie');
  assert.ok(setCookie?.startsWith(`t3setup=${encodeURIComponent(KEY)};`), setCookie);
  const cookie = setCookie.split(';')[0];
  const signedIn = await (await fetch(`${base}/hello`, { headers: { cookie } })).json();
  assert.equal(signedIn.signedIn, true, 'the cookie just set must authenticate');
  const stranger = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const strangerExited = once(stranger, 'exit');
  t.after(async () => { stranger.kill(); await strangerExited; });
  await once(stranger, 'spawn');
  const runDir = path.join(root, 'run'); await fs.mkdir(runDir, { recursive: true });
  await fs.writeFile(path.join(runDir, 't3.pid'), String(stranger.pid));
  await fs.writeFile(path.join(runDir, 'supervisor.json'), JSON.stringify({ ...supervisorRecord(), pid, startTime: processIdentity(pid).startTime }));
  const restart = await fetch(`${base}/t3/restart`, { method: 'POST', headers: { 'x-t3-setup-key': KEY, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(restart.status, 409, 'a live supervisor record cannot authorize a sibling PID');
  assert.equal((await restart.json()).code, 'unsupervised');
  assert.doesNotThrow(() => process.kill(stranger.pid, 0));
  await assert.rejects(fs.access(path.join(runDir, 'restart')), { code: 'ENOENT' });
  const raw = await (await fetch(`${base}/hello`, { headers: { cookie: `t3setup=${KEY}` } })).json();
  assert.equal(raw.signedIn, false, 'the unencoded key is not the cookie (its ; ends the value)');

  // Wrong keys make later answers wait; an accepted header key - how
  // t3-expose and scripts authenticate - clears that wait again, as a
  // successful /login does. Before, only /login cleared it. Each failure
  // adds 250ms to that guess, so four wrong keys make the following
  // guess wait over a second unless a right key reset the count.
  for (let i = 0; i < 4; i++) assert.equal((await login('wrong')).status, 303);
  const throttled = await timed(fetch(`${base}/status`, { headers: { 'x-t3-setup-key': 'wrong' } }));
  assert.equal(throttled.response.status, 401);
  assert.ok(throttled.ms >= 750, `wrong guesses should slow the next answer, took ${throttled.ms}ms`);
  for (let i = 0; i < 3; i++) assert.equal((await login('wrong')).status, 303);
  const viaHeader = await fetch(`${base}/hello`, { headers: { 'x-t3-setup-key': KEY } });
  assert.equal((await viaHeader.json()).signedIn, true);
  const cleared = await timed(fetch(`${base}/status`, { headers: { 'x-t3-setup-key': 'wrong' } }));
  assert.equal(cleared.response.status, 401);
  assert.ok(cleared.ms < 650, `an accepted header key should reset the delay, took ${cleared.ms}ms`);

  // A prefix that is not a plain path on this origin must not become the
  // redirect target or the cookie Path.
  for (const prefix of ['/../evil', '//evil.example', '/a//b']) {
    const response = await login(KEY, { 'x-forwarded-prefix': prefix });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/', prefix);
    assert.match(response.headers.get('set-cookie') ?? '', /; Path=\/;/, prefix);
  }
  const mounted = await login(KEY, { 'x-forwarded-prefix': '/__setup' });
  assert.equal(mounted.headers.get('location'), '/__setup/', 'a plain prefix still mounts');
  assert.match(mounted.headers.get('set-cookie') ?? '', /; Path=\/__setup;/);
});
