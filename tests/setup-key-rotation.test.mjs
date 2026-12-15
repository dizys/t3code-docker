// Run key replacement through the real HTTP server, including its returned
// cookie and a new server process reading the same persistent key file.
import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startSetup } from "./lib/setup-server.mjs";

test('key rotation keeps its browser signed in, rejects old keys and survives a Setup restart', { timeout: 20000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 't3-key-rotation-'));
  const home = path.join(root, 'home'), state = path.join(home, '.t3'), keyFile = path.join(state, 'setup-key');
  await fs.mkdir(state, { recursive: true });
  const oldKey = 'rotation-fixture-old-key';
  await fs.writeFile(keyFile, oldKey + '\n', { mode: 0o600 });
  const { base, logs, restart } = await startSetup(t, root, {
    key: oldKey, prefix: '/__setup', env: { T3_SETUP_KEY_SOURCE: 'volume', T3_RUN_DIR: path.join(root, 'run') },
  });
  const post = (route, headers, body = '{}') => fetch(base + route, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', ...headers }, body });
  const login = await fetch(base + '/login', { method: 'POST', headers: { accept: 'application/json' }, body: new URLSearchParams({ key: oldKey }) });
  assert.equal(login.status, 200);
  const oldCookie = login.headers.get('set-cookie').split(';')[0];
  const response = await post('/setup-key/replace', { cookie: oldCookie });
  assert.equal(response.status, 200, 'replacement must finish after writing the new key');
  const result = await response.json();
  assert.equal(result.ok, true); assert.notEqual(result.key, oldKey);
  assert.equal(await fs.readFile(keyFile, 'utf8'), result.key + '\n');
  const newCookie = response.headers.get('set-cookie').split(';')[0];
  assert.equal(newCookie, `t3setup=${encodeURIComponent(result.key)}`);
  assert.match(response.headers.get('set-cookie'), /; Path=\/__setup;/);
  assert.equal((await post('/setup-key/reveal', { cookie: oldCookie })).status, 401);
  assert.equal((await post('/setup-key/reveal', { 'x-t3-setup-key': oldKey })).status, 401);
  const reveal = await post('/setup-key/reveal', { cookie: newCookie });
  assert.equal(reveal.status, 200); assert.equal((await reveal.json()).key, result.key);
  assert.equal((await post('/setup-key/reveal', { 'x-t3-setup-key': result.key })).status, 200);
  await restart();
  assert.equal((await post('/setup-key/reveal', { cookie: oldCookie })).status, 401);
  const after = await post('/setup-key/reveal', { cookie: newCookie });
  assert.equal(after.status, 200); assert.equal((await after.json()).key, result.key);
  assert.equal(logs().includes(oldKey), false); assert.equal(logs().includes(result.key), false);
});
