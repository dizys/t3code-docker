import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { filesFixture } from './lib/files-fixture.mjs';
import { readText } from '../docker/setup/files/text.mjs';
import { renameExclusive } from '../docker/setup/files/entries.mjs';

test('mkdir and rename treat names as data and never clobber a racing destination',async t=>{
  const {workspace,changes}=await filesFixture(t),name='cash $(touch sentinel) # 日本語';
  const created=await changes.mkdir({parent:workspace,name});assert.equal(created.path,path.join(workspace,name));
  await assert.rejects(changes.mkdir({parent:workspace,name}),{code:'exists'});
  const a=path.join(workspace,'a'),b=path.join(workspace,'b');await fs.writeFile(a,'one');await fs.writeFile(b,'two');
  await assert.rejects(changes.rename({path:a,name:'b'}),{code:'exists'});assert.equal(await fs.readFile(b,'utf8'),'two');
  await assert.rejects(renameExclusive(a,b),{code:'exists'});assert.equal(await fs.readFile(a,'utf8'),'one');
  await changes.rename({path:a,name:'- renamed'});assert.equal(await fs.readFile(path.join(workspace,'- renamed'),'utf8'),'one');
});

test('managed aliases require the exact root, while renaming a link never changes its target',async t=>{
  const {home,workspace,changes}=await filesFixture(t),managed=path.join(home,'.t3'),target=path.join(managed,'userdata');await fs.mkdir(target);
  const link=path.join(workspace,'alias');await fs.symlink(target,link);
  await assert.rejects(changes.rename({path:link,name:'renamed'}),{code:'locked'});
  await changes.rename({path:link,name:'renamed',unlock:managed});assert((await fs.lstat(path.join(workspace,'renamed'))).isSymbolicLink());assert((await fs.stat(target)).isDirectory());
  await assert.rejects(changes.rename({path:managed,name:'moved',unlock:managed}),{code:'locked'});
});

test('sign-in/key consequences and unknown or active processes fail closed',async t=>{
  const f=await filesFixture(t),keys=path.join(f.home,'.ssh');await fs.mkdir(keys);
  await assert.rejects(f.changes.rename({path:keys,name:'keys'}),{code:'conflicts'});
  f.setProcesses({complete:false,processes:[]});await assert.rejects(f.changes.rename({path:keys,name:'keys',confirmed:true}),{code:'in-use'});
  f.setProcesses({complete:true,processes:[{pid:42,label:'Dev server',cwd:keys,openFiles:[]}]});await assert.rejects(f.changes.rename({path:keys,name:'keys',confirmed:true}),error=>error.code==='in-use'&&error.fields.processes[0].pid===42);
  f.setProcesses({complete:true,processes:[]});await f.changes.rename({path:keys,name:'keys',confirmed:true});assert((await fs.stat(path.join(f.home,'keys'))).isDirectory());
});

test('renaming a Pi profile requires explicit sign-in confirmation and preserves its contents',async t=>{
  const f=await filesFixture(t),profile=path.join(f.home,'.pi'),auth=path.join(profile,'agent/auth.json');
  await fs.mkdir(path.dirname(auth),{recursive:true});await fs.writeFile(auth,'fixture credentials',{mode:0o600});
  await assert.rejects(f.changes.rename({path:profile,name:'pi-backup'}),error=>error.code==='conflicts'&&error.fields.consequence.signIns.includes('Pi'));
  assert.equal(await fs.readFile(auth,'utf8'),'fixture credentials','unconfirmed actions do not change the profile');
  await f.changes.rename({path:profile,name:'pi-backup',confirmed:true});
  assert.equal(await fs.readFile(path.join(f.home,'pi-backup/agent/auth.json'),'utf8'),'fixture credentials');
});

test('editor writes preserve mode, detect stale contents, save copies and deduplicate request identities',async t=>{
  const {workspace,changes}=await filesFixture(t),file=path.join(workspace,'script.sh');await fs.writeFile(file,'before\n',{mode:0o750});
  const before=await readText(file,{edit:true});await fs.writeFile(file,'outside\n');
  await assert.rejects(changes.write({path:file,text:'mine\n',etag:before.etag}),error=>error.code==='changed'&&error.fields.current.text==='outside\n');
  assert.equal(await fs.readFile(file,'utf8'),'outside\n');
  const copy=await changes.write({path:file,text:'mine\n',mode:'copy'});assert.match(copy.path,/script \(copy\)\.sh$/);assert.equal(await fs.readFile(copy.path,'utf8'),'mine\n');
  const input={path:file,text:'saved\n',mode:'overwrite',requestId:'r_12345678-1234-4234-8234-123456789abc'};
  const first=await changes.invoke('write',input),inode=(await fs.stat(file)).ino,second=await changes.invoke('write',input);assert.equal(first.etag,second.etag);assert.equal((await fs.stat(file)).ino,inode);assert.equal((await fs.stat(file)).mode&0o777,0o750);
  await assert.rejects(async()=>changes.invoke('write',{...input,text:'different'}),{code:'changed'});
  assert.equal((await fs.readdir(workspace)).some(name=>name.startsWith('.t3-write-')),false);
});

test('moving with replacement retains the destination in Trash, and Undo refuses newer edits',async t=>{
  const {workspace,changes,trash}=await filesFixture(t),source=path.join(workspace,'one'),dest=path.join(workspace,'dest');await fs.mkdir(dest);await fs.writeFile(source,'new');await fs.writeFile(path.join(dest,'one'),'old');
  await assert.rejects(changes.move({paths:[source],dest}),{code:'conflicts'});
  const result=await changes.move({paths:[source],dest,onConflict:'replace'});assert.equal(result.moved,1);assert.equal((await trash.list()).items.length,1);assert.equal(await fs.readFile(path.join(dest,'one'),'utf8'),'new');
  await fs.writeFile(path.join(dest,'one'),'edited');await assert.rejects(changes.move({undo:result.undo}),{code:'stale'});assert.equal(await fs.readFile(path.join(dest,'one'),'utf8'),'edited');
});

test('copy jobs keep folder structure and symlinks, then publish complete copies only',{timeout:15000},async t=>{
  const {workspace,changes,jobs}=await filesFixture(t),source=path.join(workspace,'source'),dest=path.join(workspace,'dest');await fs.mkdir(source);await fs.mkdir(dest);await fs.writeFile(path.join(source,'file.txt'),'copy me');await fs.symlink('../outside',path.join(source,'link'));await fs.writeFile(path.join(workspace,'outside'),'untouched');
  const target=Buffer.from([0x66,0xff]);await fs.symlink(target,path.join(source,'raw-link'));
  const result=await changes.move({paths:[source],dest,copy:true}),job=await jobs.settled(result.job);assert.equal(job.state,'done',job.error);assert.equal(await fs.readFile(path.join(dest,'source/file.txt'),'utf8'),'copy me');assert((await fs.lstat(path.join(dest,'source/link'))).isSymbolicLink());assert.equal(await fs.readFile(path.join(workspace,'outside'),'utf8'),'untouched');assert.equal((await fs.readdir(dest)).some(name=>name.startsWith('.t3-copy-')),false);
  assert.deepEqual(await fs.readlink(path.join(dest,'source/raw-link'),{encoding:'buffer'}),target);
});

test('Undo restores the replaced destination as well as the moved source',async t=>{
  const f=await filesFixture(t),source=path.join(f.workspace,'one'),dest=path.join(f.workspace,'dest');await fs.mkdir(dest);await fs.writeFile(source,'new');await fs.writeFile(path.join(dest,'one'),'old');
  const result=await f.changes.move({paths:[source],dest,onConflict:'replace'});await f.changes.move({undo:result.undo});assert.equal(await fs.readFile(source,'utf8'),'new');assert.equal(await fs.readFile(path.join(dest,'one'),'utf8'),'old');assert.equal((await f.trash.list()).items.length,0);
});

test('a destination appearing after move planning is never replaced without a new decision',async t=>{
 const f=await filesFixture(t),source=path.join(f.workspace,'file'),dest=path.join(f.workspace,'dest'),target=path.join(dest,'file');await fs.mkdir(dest);await fs.writeFile(source,'source');
 const original=f.guard.run;let injected=false;f.guard.run=async(input,specs,work)=>{if(!injected){injected=true;await fs.writeFile(target,'arrived later');}return original(input,specs,work);};
 await assert.rejects(f.changes.move({paths:[source],dest}),{code:'stale'});assert.equal(await fs.readFile(target,'utf8'),'arrived later');assert.equal(await fs.readFile(source,'utf8'),'source');
});
test('replacement choices bind the reviewed destination revision',async t=>{
 const f=await filesFixture(t),source=path.join(f.workspace,'file'),dest=path.join(f.workspace,'dest'),target=path.join(dest,'file');await fs.mkdir(dest);await fs.writeFile(source,'source');await fs.writeFile(target,'original');let reviewed;
 try{await f.changes.move({paths:[source],dest});}catch(error){reviewed=error.fields.conflicts[0].existing.revision;}
 await fs.writeFile(target,'newer');await assert.rejects(f.changes.move({paths:[source],dest,onConflict:'replace',expected:{file:reviewed}}),{code:'stale'});assert.equal(await fs.readFile(target,'utf8'),'newer');
});


test('exclusive rename normalizes GNU refused-replacement exits and verifies successful inode transitions',async t=>{
 const {workspace}=await filesFixture(t),a=path.join(workspace,'source'),b=path.join(workspace,'taken');await fs.writeFile(a,'keep source');await fs.writeFile(b,'keep destination');
 const refusal=Object.assign(new Error('mv: not replacing destination'),{code:1});await assert.rejects(renameExclusive(a,b,{run:async()=>{throw refusal;}}),{code:'exists'});assert.equal(await fs.readFile(a,'utf8'),'keep source');assert.equal(await fs.readFile(b,'utf8'),'keep destination');
 const moved=path.join(workspace,'moved');await renameExclusive(a,moved,{run:async()=>{await fs.rename(a,moved);throw Object.assign(new Error('late CLI exit'),{code:1});}});assert.equal(await fs.readFile(moved,'utf8'),'keep source');assert.equal(await fs.stat(a).then(()=>true,()=>false),false);
});

for(const change of ['edit','replacement','nested edit','no change']){
  test('cross-disk move with '+change+' after publication',async t=>{
    const {workspace,home,guard,jobs,changes}=await filesFixture(t);
    const source=path.join(workspace,'source'),nested=change==='nested edit'||change==='no change';
    if(nested)await fs.mkdir(source);
    const file=nested?path.join(source,'file'):source;
    await fs.writeFile(file,'original');
    const replacement=path.join(workspace,'replacement');
    if(change==='replacement')await fs.writeFile(replacement,'new file');

    const forPath=guard.mounts.forPath;
    guard.mounts.forPath=async(value,options)=>{
      const facts=await forPath(value,options);
      return value===home?{...facts,mount:{...facts.mount,id:'other'}}:facts;
    };
    const add=jobs.add;
    jobs.add=(kind,label,work,facts)=>add(kind,label,context=>work({...context,progress:update=>{
      context.progress(update);
      if(!update.publishedPaths||change==='no change')return;
      if(change==='replacement')renameSync(replacement,file);
      else writeFileSync(file,'edited after publication');
    }}),facts);

    const result=await changes.move({paths:[source],dest:home}),job=await jobs.settled(result.job);
    assert.equal(await fs.readFile(path.join(home,path.relative(workspace,file)),'utf8'),'original');
    if(change==='no change'){
      assert.equal(job.state,'done',job.error);
      assert.deepEqual(await fs.readdir(workspace),[]);
    }else{
      assert.equal(await fs.readFile(file,'utf8'),change==='replacement'?'new file':'edited after publication');
      assert.equal(job.state,'failed');
      assert.equal(job.code,'changed');
      assert.match(job.error,/Published copies were kept/);
    }
  });
}

for(const kind of ['folders','files','a file and a folder']){
  test('cross-disk move of '+kind+' that share a hard link removes every source',async t=>{
    const {workspace,home,guard,jobs,changes}=await filesFixture(t);
    const forPath=guard.mounts.forPath;
    guard.mounts.forPath=async(value,options)=>{
      const facts=await forPath(value,options);
      return value===home?{...facts,mount:{...facts.mount,id:'other'}}:facts;
    };
    const a=path.join(workspace,'a'),b=path.join(workspace,'b');
    const first=kind==='folders'?path.join(a,'file'):a,second=kind==='files'?b:path.join(b,'file');
    if(kind==='folders')await fs.mkdir(a);
    if(kind!=='files')await fs.mkdir(b);
    await fs.writeFile(first,'shared');
    await fs.link(first,second);

    const result=await changes.move({paths:[a,b],dest:home}),job=await jobs.settled(result.job);
    assert.equal(job.state,'done',job.error);
    assert.deepEqual(await fs.readdir(workspace),[]);
    for(const file of [first,second])assert.equal(await fs.readFile(path.join(home,path.relative(workspace,file)),'utf8'),'shared');
  });
}

test('a change to one moved source keeps every source',async t=>{
  const {workspace,home,guard,jobs,changes}=await filesFixture(t);
  const forPath=guard.mounts.forPath;
  guard.mounts.forPath=async(value,options)=>{
    const facts=await forPath(value,options);
    return value===home?{...facts,mount:{...facts.mount,id:'other'}}:facts;
  };
  const a=path.join(workspace,'a'),b=path.join(workspace,'b');
  for(const dir of [a,b]){await fs.mkdir(dir);await fs.writeFile(path.join(dir,'file'),'original');}
  const add=jobs.add;
  jobs.add=(kind,label,work,facts)=>add(kind,label,context=>work({...context,progress:update=>{
    context.progress(update);
    if(update.publishedPaths?.length===2)writeFileSync(path.join(b,'file'),'edited after publication');
  }}),facts);

  const result=await changes.move({paths:[a,b],dest:home}),job=await jobs.settled(result.job);
  assert.equal(job.state,'failed');
  assert.equal(job.code,'changed');
  assert.deepEqual((await fs.readdir(workspace)).sort(),['a','b']);
  assert.equal(await fs.readFile(path.join(a,'file'),'utf8'),'original');
  assert.equal(await fs.readFile(path.join(b,'file'),'utf8'),'edited after publication');
});

test('a moved source that cannot be put back is reported where it is now',async t=>{
  const {workspace,home,guard,jobs,changes}=await filesFixture(t);
  const forPath=guard.mounts.forPath;
  guard.mounts.forPath=async(value,options)=>{
    const facts=await forPath(value,options);
    return value===home?{...facts,mount:{...facts.mount,id:'other'}}:facts;
  };
  const parent=path.join(workspace,'parent'),renamedParent=path.join(workspace,'renamed'),source=path.join(parent,'source');
  await fs.mkdir(parent);await fs.writeFile(source,'original');
  const rename=fs.rename;
  t.mock.method(fs,'rename',async(from,to)=>{
    await rename(from,to);
    if(!to.includes('.t3-move-'))return;
    await rename(parent,renamedParent);
    await fs.writeFile(path.join(renamedParent,'source'),'new entry');
  });

  const result=await changes.move({paths:[source],dest:home}),job=await jobs.settled(result.job);
  assert.equal(job.state,'failed');
  const saved=/saved item at (.+?item)\./.exec(job.error)?.[1];
  assert.ok(saved?.startsWith(renamedParent+path.sep),job.error);
  assert.equal(await fs.readFile(saved,'utf8'),'original');
  assert.equal(await fs.readFile(path.join(renamedParent,'source'),'utf8'),'new entry');
});
