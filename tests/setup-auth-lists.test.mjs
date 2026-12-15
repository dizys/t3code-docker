// Real HTTP service with gated CLI processes: an unfinished read must never
// become an empty verdict or multiply when several browsers poll together.
import { startSetup } from "./lib/setup-server.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
test('status shares slow auth reads, warms later polls, and invalidates revoked devices', { timeout: 30000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 't3-auth-lists-'));
  const launcher = path.join(root, 't3');
  await fs.writeFile(launcher, `#!${process.execPath}
import fs from 'node:fs/promises';
const root=${JSON.stringify(root)};
const [auth,kind,action]=process.argv.slice(2);
if(auth!=='auth') process.exit(1);
await fs.appendFile(root+'/environments', JSON.stringify({key:process.env.T3_SETUP_KEY??null,source:process.env.T3_SETUP_KEY_SOURCE??null})+'\\n');
if(action==='list') {
 await fs.appendFile(root+'/calls',kind+'\\n');
 while(true){try{await fs.access(root+'/release');break}catch{await new Promise(r=>setTimeout(r,20))}}
 let revoked=false;try{await fs.access(root+'/revoked');revoked=true}catch{}
 console.log(JSON.stringify(kind==='session'&&!revoked?[{sessionId:'phone',subject:'device',createdAt:new Date().toISOString()}]:[]));
} else if(action==='revoke') await fs.writeFile(root+'/revoked','yes');
`, { mode: 0o700 });
  // Use .mjs semantics even on older Node versions without syntax detection.
  await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  const { base } = await startSetup(t, root, { env: { T3_INFRA_LAUNCHER: launcher } });
  const request = async (route, body) => {
    const response = await fetch(`${base}${route}`, { method: body ? 'POST' : 'GET', headers: { 'x-t3-setup-key': 'fixture', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    assert.equal(response.status, 200); return response.json();
  };

  const initial = await Promise.all([request('/status'),request('/status')]);
  for(const s of initial){assert.equal(s.authLists.session.available,false);assert.equal(s.authLists.session.refreshing,true);assert.ok(!s.degraded.some(d=>/pairing|devices/.test(d.what)));}
  assert.deepEqual((await fs.readFile(path.join(root,'calls'),'utf8')).trim().split('\n').sort(), ['pairing','session']);
  const environments = (await fs.readFile(path.join(root, 'environments'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(environments.length >= 2);
  for (const env of environments) assert.deepEqual(env, { key: null, source: null }, 'Setup authenticates without handing its key to CLI children');
  await fs.writeFile(path.join(root,'release'),'yes');
  let warm;
  // The two CLI reads complete independently; wait for both snapshots.
  for(let i=0;i<100;i++){warm=await request('/status');if(warm.authLists.session.available && warm.authLists.pairing.available)break;await pause(20)}
  assert.equal(warm.sessions[0].sessionId,'phone');assert.equal(warm.authLists.session.stale,false);
  assert.deepEqual(warm.pairings,[]);assert.equal(warm.authLists.pairing.available,true);
  await request('/revoke',{kind:'session',id:'phone'});
  // A fast refresh may already have completed; either way the revoked row
  // must disappear from the first status response after the mutation.
  const invalidated=await request('/status');assert.deepEqual(invalidated.sessions,[]);
  for(let i=0;i<100;i++){warm=await request('/status');if(warm.authLists.session.available)break;await pause(20)}
  assert.equal(warm.authLists.session.available,true);assert.deepEqual(warm.sessions,[]);
  // Native hosts get only registry-derived navigation, never status internals.
  const anonymous = await (await fetch(`${base}/hello`)).json();
  assert.deepEqual(anonymous, { service: 't3-setup', signedIn: false });
  const hellos = await Promise.all(Array.from({length: 4}, () => request('/hello')));
  for (const hello of hellos) {
    assert.equal(hello.protocol, 2); assert.equal(hello.signedIn, true);
    assert.equal(hello.nav.attention, hello.attention); assert.equal(hello.nav.current, null);
    const pages = hello.nav.groups.flatMap(g => g.pages);
    assert.equal(pages.length, 15); assert(pages.some(page => page.route === 'services')); assert(hello.palette.some(p => p.route === 'files'));
    assert.deepEqual(Object.keys(hello.icons).sort(), [...new Set([...pages, ...hello.palette].map(p => p.icon))].sort());
    assert(!('paths' in hello)); assert(!('server' in hello));
  }
  for (const hello of hellos.slice(1)) assert.deepEqual(hello, hellos[0], 'concurrent hosts share one cached navigation snapshot');
  // A browser without scripts retains only the allowed embedding enums.
  const login = async values => fetch(`${base}/login`, {
    method:'POST', redirect:'manual', body:new URLSearchParams(values),
  });
  const good = await login({key:'fixture',embed:'t3',host:'tab',layout:'wide'});
  assert.equal(good.status,303); assert.equal(good.headers.get('location'),'/?embed=t3&host=tab&layout=wide');
  const bad = await login({key:'wrong',embed:'t3',host:'tab',layout:'malicious'});
  assert.equal(bad.status,303); assert.equal(bad.headers.get('location'),'/?embed=t3&host=tab&layout=compact&error=1');
  const alone = await login({key:'fixture',host:'tab',layout:'wide'});
  assert.equal(alone.headers.get('location'),'/');
});
