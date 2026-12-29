import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, promises as fs, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createArtifactService } from '../docker/setup/files/artifacts.mjs';
import { createBenchmarkScratch } from '../docker/setup/files/artifact-benchmarks.mjs';

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(),'artifact-review-'));
  t.after(() => fs.rm(tmp,{recursive:true,force:true}));
  const stateDir = path.join(tmp,'state'), workspace = path.join(tmp,'workspace');
  const running = { complete:true, processes:[] };
  const clock = { time:Date.now()+5000 };
  const service = createArtifactService({tmp,stateDir,workspace,processes:async()=>running,now:()=>clock.time});
  const preview = (days={benchmarks:0}) => service.run('preview',{days});
  const clean = (plan,ids=plan.items.map(i=>i.id)) => service.run('clean',{token:plan.token,ids});
  const folder = await createBenchmarkScratch(tmp);
  await fs.writeFile(path.join(folder,'data.db'),'test');
  return {tmp,folder,preview,clean,clock,running};
}

test('review cleans only the chosen folders and excludes shared blocks',async t=>{
  const {tmp,folder,preview,clean}=await fixture(t);
  const retained=await createBenchmarkScratch(tmp);
  await fs.link(path.join(folder,'data.db'),path.join(retained,'shared'));
  const plan=await preview();
  assert.equal(plan.items.length,2);
  const item=plan.items.find(i=>i.path===folder);
  assert.equal(item.bytes,(await fs.stat(folder)).blocks*512+(await fs.stat(path.join(folder,'.t3-disposable-benchmark'))).blocks*512);
  assert.deepEqual(await clean(plan,[item.id]),{ok:true,count:1,removedBytes:item.bytes});
  await assert.rejects(fs.stat(folder),{code:'ENOENT'});
  assert.equal(await fs.readFile(path.join(retained,'shared'),'utf8'),'test');
  assert.equal((await clean(plan)).code,'stale-preview');
});

test('rejects unknown categories, forged IDs, expired reviews and changed descendants',async t=>{
  const {folder,preview,clean,clock}=await fixture(t);
  for(const days of [{},{constructor:0},{builds:-1},{fixtures:0.5},{benchmarks:3651}]) assert.equal((await preview(days)).code,'invalid-options');
  assert.equal((await clean(await preview(),[folder])).code,'invalid-options');
  const old=await preview();
  clock.time+=300001;
  assert.equal((await clean(old)).code,'stale-preview');
  const plan=await preview();
  await fs.writeFile(path.join(folder,'data.db'),'changed');
  assert.equal((await clean(plan)).code,'stale-preview');
  await fs.access(folder);
});

test('keeps recent, active and unverifiable folders even after a successful review',async t=>{
  const {folder,preview,clean,running}=await fixture(t);
  const recent=await preview({benchmarks:1});
  assert.match(recent.items[0].reason,/recent/);
  assert.equal((await clean(recent)).ok,false);
  const plan=await preview();
  running.processes.push({openFiles:[path.join(folder,'data.db')]});
  assert.equal((await clean(plan)).code,'stale-preview');
  running.complete=false;
  assert.match((await preview()).items[0].reason,/verify/);
  await fs.access(folder);
});

test('temporary build cleanup frees only tagged output and preserves source and unrelated data', async t => {
  const {tmp,preview,clean}=await fixture(t);
  const project=path.join(tmp,'example'), target=path.join(project,'target');
  await fs.mkdir(target,{recursive:true});
  await fs.writeFile(path.join(project,'Cargo.toml'),'[workspace]\n');
  await fs.writeFile(path.join(target,'CACHEDIR.TAG'),
    'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n');
  await fs.writeFile(path.join(target,'output'),Buffer.alloc(8*1024*1024,1));
  await fs.writeFile(path.join(tmp,'notes20000.db'),Buffer.alloc(1024*1024,2));
  const allocated=async()=> {
    let bytes=0;
    for(const name of await fs.readdir(tmp,{recursive:true})) bytes+=(await fs.lstat(path.join(tmp,name))).blocks*512;
    return bytes;
  };
  const before=await allocated();
  const plan=await preview({builds:0});
  assert.deepEqual(plan.items.map(row=>row.path),[target]);
  const result=await clean(plan);
  assert.equal(result.ok,true);
  const after=await allocated();
  assert.equal(before-after,result.removedBytes);
  assert.equal(await fs.readFile(path.join(project,'Cargo.toml'),'utf8'),'[workspace]\n');
  assert.equal((await fs.stat(path.join(tmp,'notes20000.db'))).size,1024*1024);
  t.diagnostic(JSON.stringify({before,after,removed:result.removedBytes}));
});

test('a folder that cannot be verified is kept without making the scan incomplete',async t=>{
  const {tmp,folder,preview,clean}=await fixture(t);
  const bare=path.join(folder,'mirror');
  await fs.mkdir(path.join(bare,'objects'),{recursive:true});
  await fs.writeFile(path.join(bare,'HEAD'),'ref: refs/heads/main\n');
  const other=await createBenchmarkScratch(tmp);
  const plan=await preview();
  assert.equal(plan.partial,false);
  assert.match(plan.items.find(row=>row.path===folder).reason,/verify/);
  assert.equal((await clean(plan,[plan.items.find(row=>row.path===other).id])).count,1);
  await fs.access(path.join(bare,'HEAD'));
});

test('a file written after the last check puts the folder back',async t=>{
  const {tmp,folder,running}=await fixture(t);
  let calls=0;
  const service=createArtifactService({tmp,stateDir:path.join(tmp,'state'),workspace:path.join(tmp,'workspace'),now:()=>Date.now()+5000,
    processes:async()=>{ if(++calls===2) await fs.writeFile(path.join(folder,'late'),'new'); return running; }});
  const plan=await service.run('preview',{days:{benchmarks:0}});
  assert.equal((await service.run('clean',{token:plan.token,ids:[plan.items[0].id]})).count,0);
  assert.equal(await fs.readFile(path.join(folder,'late'),'utf8'),'new');
});

test('a changed folder that cannot be put back is kept and named',async t=>{
  const {tmp,folder,running}=await fixture(t);
  let calls=0;
  const service=createArtifactService({tmp,stateDir:path.join(tmp,'state'),workspace:path.join(tmp,'workspace'),now:()=>Date.now()+5000,
    processes:async()=>{ if(++calls===2) await fs.writeFile(path.join(folder,'late'),'new'); return running; }});
  const plan=await service.run('preview',{days:{benchmarks:0}});
  // Take the old name as soon as the folder moves away.
  let stop=false;
  const retake=(async()=>{ while(!stop){ try{ await fs.mkdir(folder); return; }catch{ await new Promise(setImmediate); } } })();
  const result=await service.run('clean',{token:plan.token,ids:[plan.items[0].id]});
  stop=true; await retake;
  assert.equal(result.ok,false);
  const hidden=(await fs.readdir(tmp)).find(name=>name.startsWith('.t3-clean-'));
  if(hidden){
    assert.ok(result.error.includes(path.join(tmp,hidden)));
    assert.equal(await fs.readFile(path.join(tmp,hidden,'late'),'utf8'),'new');
  } else assert.equal(await fs.readFile(path.join(folder,'late'),'utf8'),'new');
});

test('multiple approved folders are checked again independently',async t=>{
  const {tmp,preview,clean}=await fixture(t);
  await createBenchmarkScratch(tmp);
  const plan=await preview();
  assert.equal(plan.items.length,2);
  assert.equal((await clean(plan)).count,2);
});

test('worktree activity blocks removal even when Git and the filesystem look idle',async t=>{
  const {tmp}=await fixture(t);
  const workspace=path.join(tmp,'workspace'), repo=path.join(workspace,'project');
  const tree=path.join(tmp,'state/worktrees/project/feature');
  const {createCommandRunner}=await import('../docker/setup/files/io.mjs');
  const run=createCommandRunner({PATH:process.env.PATH,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'});
  const git=(...args)=>run('git',['-c','user.name=Fixture','-c','user.email=test@example.org',...args],{cwd:repo});
  await fs.mkdir(repo,{recursive:true});
  await git('init','-b','main');
  await git('commit','--allow-empty','-m','base');
  await git('worktree','add','-b','feature',tree);
  let active=false;
  const service=createArtifactService({workspace,stateDir:path.join(tmp,'state'),
    processes:async()=>({complete:true,processes:[]}),
    t3:{first:async()=>({projects:[{id:'p',workspaceRoot:repo}],threads:[{
      projectId:'p',worktreePath:tree,updatedAt:'2025-01-01',status:active?'running':'completed'
    }]})}});
  const preview=()=>service.run('preview',{days:{worktrees:0}});
  const plan=await preview();
  assert.equal(plan.items[0].wholeWorktree,true);
  assert.equal(plan.items[0].reason,null);
  active=true;
  assert.equal((await service.run('clean',{token:plan.token,ids:[plan.items[0].id]})).code,'stale-preview');
  await fs.access(tree);
  active=false;
  // An empty folder is invisible to Git but still changes the reviewed tree.
  const changed=await preview();
  let calls=0;
  const racing=createArtifactService({workspace,stateDir:path.join(tmp,'state'),t3:{first:async()=>({projects:[],threads:[]})},
    processes:async()=>{ if(++calls===2) await fs.mkdir(path.join(tree,'late')); return {complete:true,processes:[]}; }});
  const raced=await racing.run('preview',{days:{worktrees:0}});
  assert.equal((await racing.run('clean',{token:raced.token,ids:[raced.items[0].id]})).count,0);
  await fs.rmdir(path.join(tree,'late'));
  assert.equal((await service.run('clean',{token:changed.token,ids:[changed.items[0].id]})).code,'stale-preview');
  // A dist folder created after Git's status but before the fingerprint is in the
  // reviewed tree, so only the manual-only state shows that it is new.
  await fs.writeFile(path.join(repo,'.git/info/exclude'),'dist/\n');
  await fs.writeFile(path.join(tree,'package.json'),'{"scripts":{"build":"vite build"}}');
  await run('git',['add','package.json'],{cwd:tree});
  await run('git',['-c','user.name=Fixture','-c','user.email=test@example.org','commit','-m','web'],{cwd:tree});
  await git('merge','--ff-only','feature');
  let snapshots=0;
  const late=createArtifactService({workspace,stateDir:path.join(tmp,'state'),processes:async()=>({complete:true,processes:[]}),
    t3:{first:async()=>({projects:[],threads:[]})},mounts:{snapshot:async()=>({available:true,get mounts(){
      if(++snapshots===1){ mkdirSync(path.join(tree,'dist')); writeFileSync(path.join(tree,'dist/draft'),'mine'); }
      return [];
    }})}});
  const unseen=await late.run('preview',{days:{worktrees:0}});
  const whole=unseen.items.find(row=>row.wholeWorktree);
  assert.equal(whole.reason,null); assert.equal(whole.manualOnly,undefined);
  assert.equal((await late.run('clean',{token:unseen.token,ids:[whole.id]})).code,'stale-preview');
  assert.equal(await fs.readFile(path.join(tree,'dist/draft'),'utf8'),'mine');
  await fs.rm(path.join(tree,'dist'),{recursive:true});
  const idle=await preview();
  assert.equal((await service.run('clean',{token:idle.token,ids:[idle.items[0].id]})).count,1);
  await git('rev-parse','--verify','feature');
});
