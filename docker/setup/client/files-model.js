// Files' pure presentation model. No DOM or I/O, shared with fixtures/tests.
const T3FilesModel = (() => {
  'use strict';
  const icons = { folder:'folder',code:'file-code',text:'file-text',image:'file-image',video:'file-video',audio:'file-text',archive:'file-archive',pdf:'file-text',secret:'file-key',exec:'terminal',db:'database',link:'link',special:'file-text',file:'file-text' };
  const basename = value => String(value || '').split('/').filter(Boolean).pop() || '/';
  const normalize = value => {
    if(typeof value!=='string'||!value.startsWith('/')||value.includes('\0')||!value.isWellFormed())return null;
    const segments=[];for(const part of value.split('/')){if(!part||part==='.')continue;if(part==='..')segments.pop();else segments.push(part);}return '/'+segments.join('/');
  };
  const parent = value => {const parts=value.split('/');parts.pop();return parts.join('/')||'/';};
  const within = (root,value) => value===root||value.startsWith(root==='/'?'/':root+'/');
  const display = (value,home) => home&&within(home,value)?'~'+value.slice(home.length):value;
  const encode = value => value.split('/').map(encodeURIComponent).join('/');
  const route = (value,{home='/home/t3',workspace='/workspace'}={}) => {
    value=normalize(value);if(!value)return 'files';
    if(within(workspace,value))return 'files/projects'+(value===workspace?'':'/'+encode(value.slice(workspace.length+1)));
    if(within(home,value))return 'files/home'+(value===home?'':'/'+encode(value.slice(home.length+1)));
    return 'files/path/'+encode(value);
  };
  const address = (hash,roots={}) => {
    const parts=String(hash||'').replace(/^#\/?/,'').split('?')[0].split('/');
    const place=parts[1]||'projects';if(place==='trash')return {place:'trash',path:null};
    let tail;try{tail=parts.slice(2).map(decodeURIComponent).join('/');}catch{return {place:'path',path:null,error:t('This folder address is not valid.')};}
    if(!['projects','home','path'].includes(place))return {place:'path',path:null,error:t('This folder address is not valid.')};
    const base=place==='projects'?roots.workspace||'/workspace':place==='home'?roots.home||'/home/t3':'/';
    const value=normalize(place==='path'?(tail.startsWith('/')?tail:'/'+tail):base+'/'+tail);
    return {place,path:value,error:value?null:t('This folder address is not valid.')};
  };
  const partsOf = composition => Array.isArray(composition)?composition:composition?[
    {label:t('Source and data'),part:'kept',bytes:composition.keptBytes},{label:t('{git} history',{git:'Git'}),part:'git',bytes:composition.gitBytes},{label:t('Rebuildable'),part:'rebuild',bytes:composition.rebuildableBytes}]:null;
  const proportion = (bytes,total) => Number.isFinite(bytes)&&total>0?Math.max(0,Math.min(100,bytes/total*100)):0;
  const totalOf = rows => rows.every(row=>Number.isFinite(row.bytes))?rows.reduce((sum,row)=>sum+row.bytes,0):null;
  const rawNumber = value => T3I18n.number(value, { useGrouping: false });
  const ungrouped = (count, message) => T3I18n.locale === 'en' && count >= 1000 ? message.replace(T3I18n.number(count), rawNumber(count)) : message;
  const names = values => T3I18n.locale === 'en' ? values.join(' and ') : T3I18n.list(values);
  const examples = (values, limit) => {
    const shown = values.slice(0, limit);
    const list = T3I18n.locale === 'en' ? shown.join(', ') : T3I18n.list(shown);
    return values.length > limit ? t('{list} and more', { list }) : list;
  };
  // Keep each status independently translatable, including the separator and order.
  const joinParts = (...parts) => parts.filter(Boolean).reduce((first, second) =>
    first ? th('{first} · {second}', { first, second }) : second, null);
  const progress = (row, unit) => Number.isFinite(row.total)
    ? t('{done} of {total} {unit}', { done: T3I18n.number(row.done), total: T3I18n.number(row.total), unit: row.unit || unit })
    : t('{done} {unit}', { done: T3I18n.number(row.done), unit: row.unit || unit });
  const gitLine = git => !git?t('Not a {git} repository',{git:'Git'}):git.loading?t('Reading {git} status…',{git:'Git'}):!git.available&&git.available!==undefined?t('{git} status unavailable',{git:'Git'}):git.noRemote?t('No remote'):git.changed?t('{count} changed', { count: rawNumber(git.changed) }):git.ahead?null:tc('status','Clean');
  const mask = line => {const match=/^([\s]*(?:export\s+)?[\w.-]+\s*[:=]\s*)(.*)$/.exec(line);return match?match[1]+(match[2]?'••••••••':''):line.trim()?'••••••••':'';};
  const tokens = line => { const result = T3CodeText.tokens(line); if (line.length > 4000) result.push({text:' …',tone:'m'}); return result; };
  const state = code => ({
    missing:{icon:'folder-open',title:t('This folder is no longer here'),copy:t('It may have been moved or removed. Open its parent to keep browsing.')},
    'no-access':{icon:'lock',title:t('You can’t open this folder'),copy:t('This console runs as {user}, like agents’ terminals. The owner has not given {user} permission to open it.',{user:'t3'})},
    'read-only':{icon:'eye',title:t('You can look and download here'),copy:t('This filesystem is read-only for {user}.',{user:'t3'})},
    empty:{icon:'folder-open',title:t('This folder is empty'),copy:t('Files and folders placed here will appear in this list.')},
    projects:{icon:'folder',title:t('Your projects live here'),copy:t('Every folder in your workspace appears here, with its disk usage and {git} activity.',{git:'Git'})},
    search:{icon:'search',title:t('No matching files'),copy:t('Try a shorter name, another file type or fewer filters.')},
    trash:{icon:'trash-2',title:t('Trash is empty'),copy:t('Items moved to Trash will appear here before they are removed permanently.')},
    failed:{icon:'circle-alert',title:t('This folder could not be read'),copy:t('Check the connection and try again.')},
  })[code]||{icon:'circle-alert',title:t('This folder could not be read'),copy:t('Check the connection and try again.')};
  const consequences = row => row.keys?t('This download includes private keys. Anyone with them may be able to access your other services.'):row.signIns?.length?t('This download includes {signIns} sign-in credentials. Anyone with them may be able to use those accounts.', { signIns: names(row.signIns) }):row.secret?t('This file may contain secrets. Keep the download somewhere private.'):null;
  const groupTrash=items=>{
    const groups=new Map();for(const item of items){const key=item.batch||item.id;if(!groups.has(key))groups.set(key,[]);groups.get(key).push(item);}
    return [...groups].map(([key,rows])=>rows.length===1?{...rows[0],ids:[rows[0].id],path:'trash:'+key}:{...rows[0],id:key,ids:rows.map(row=>row.id),path:'trash:'+key,name:ungrouped(rows.length,tn(rows.length,'{count} item','{count} items')),names:t('{name} and {count} more', { name: rows[0].name, count: rawNumber(rows.length - 1) }),bytes:totalOf(rows),kind:'folder'});
  };
  return {rawNumber,ungrouped,names,examples,joinParts,progress,groupTrash,icons,basename,normalize,parent,within,display,route,address,encode,partsOf,proportion,totalOf,gitLine,mask,tokens,state,consequences};
})();
