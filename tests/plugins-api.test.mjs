import { startSetup } from "./lib/setup-server.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

test('plugin API protects reads, reviews and writes and never executes inventory content', {timeout:30000},async t=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'t3-plugins-api-'));
 const source=path.join(home,'.codex/plugins/cache/fixture/sample/1.0.0');
 await fs.mkdir(path.join(source,'.codex-plugin'),{recursive:true});
 await fs.writeFile(path.join(source,'.codex-plugin/plugin.json'),JSON.stringify({name:'sample',version:'1.0.0'}));
 const sentinel=path.join(home,'executed');
 await fs.writeFile(path.join(source,'index.mjs'),`require('fs').writeFileSync(${JSON.stringify(sentinel)},'ran')`);
 const harness=path.join(home,'harness.mjs');
 await fs.writeFile(harness,'export const createHarnessManager = () => ({status:async()=>({harnesses:[],degraded:[]})});');
 const { base } = await startSetup(t, home, {
   home, key: 'plugins-fixture', prefix: '/__setup',
   env: { PATH: '/usr/bin:/bin', T3_WORKSPACE: path.join(home,'workspace'), T3_HARNESS_MODULE: harness },
 });
 const headers = { 'x-t3-setup-key': 'plugins-fixture' };
 const post=(route,body,extra={})=>fetch(base+route,{method:'POST',headers:{...headers,'content-type':'application/json',...extra},body:JSON.stringify(body)});
 for(const route of ['/context/plugins','/context/plugins/read','/context/plugins/job'])assert.equal((await fetch(base+route)).status,401);
 for(const route of ['/context/plugins/source','/context/plugins/plan','/context/plugins/apply','/context/plugins/discard']){
  assert.equal((await fetch(base+route,{method:'POST'})).status,401);
  assert.equal((await post(route,{}, {'sec-fetch-site':'cross-site'})).status,403);
  assert.equal((await post(route,null)).status,400);
 }
 const response=await fetch(base+'/context/plugins',{headers});assert.equal(response.status,200);
 const data=await response.json();assert(data.plugins.some(p=>p.name==='sample'));
 assert.equal(await fs.stat(sentinel).catch(()=>null),null);
 assert.equal((await fetch(base+'/context/plugins/read?id=/etc/passwd',{headers})).status,400);
 assert.equal((await fetch(base+'/context/plugins/apply',{headers})).status,405);
 const preview=await (await post('/context/plugins/source',{source})).json();assert.equal(preview.ok,true);
 const refused=await post('/context/plugins/plan',{previewId:preview.previewId,prefix:''});assert.equal(refused.status,403);
 assert.equal((await post('/context/plugins/apply',{planId:'forged'})).status,409);
 assert.equal(await fs.stat(sentinel).catch(()=>null),null);
});
