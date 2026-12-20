// Plugins share the Skills visual language, while package ownership and native
// lifecycle stay separate. Opening this library performs passive reads only.
const T3PluginsUI = (() => {
  'use strict';
  const { html, raw, icon } = Kit;
  // These views used comma-separated lists in English.
  const list = items => T3I18n.locale === 'en' ? items.join(', ') : T3I18n.list(items, { type: 'unit' });
  const off = value => value ? raw(' disabled') : '';
  const names = {codex:'Codex',claude:'Claude Code',opencode:'OpenCode',cursor:'Cursor',grok:'Grok Build',muse:'Muse Code',pi:'Pi',antigravity:'Antigravity'};
  const packageFileCount = count => t('{count} package files', { count: T3I18n.number(count, { useGrouping: false }) });
  const changeLabel = status => ({ added: t('new file'), modified: t('changed'), unchanged: t('unchanged'), removed: t('removed') })[status] || status || '';
  const coverageLabel = coverage => ({ filesystem: t('Found on disk'), partial: t('Partly scanned'), unavailable: t('Not supported') })[coverage] || coverage || '';
  const fileSize = file => file.executable ? t('{size} · executable', { size: T3Model.formatBytes(file.bytes) }) : T3Model.formatBytes(file.bytes);
  const mark = id => html`<span class="tc-tile tc-tile--mark tc-tile--xs" aria-hidden="true">${raw(T3C.agentMark(id))}</span>`;
  const create = ({api,getStatus,render,reviewHooks}) => {
    let data=null,error=null,loading=false,started=false,query='',provider='',active=null,section='all',scannedAt=null;
    const checks = new Map(), collapsed = new Set();
    let checking=false, cardView=false, showAll=false, unified=false, hideBundled=false;
    try { cardView=localStorage.getItem('t3-console-plugin-view')==='cards'; showAll=localStorage.getItem('t3-console-plugin-columns')==='all'; unified=localStorage.getItem('t3-console-plugin-unified')==='true'; hideBundled=localStorage.getItem('t3-console-plugin-hide-bundled')==='true'; } catch {}
    const remember=(key,value)=>{try{localStorage.setItem('t3-console-plugin-'+key,String(value));}catch{}};
    const installed=()=>Object.keys(names).filter(id=>getStatus?.()?.harnesses?.some(h=>h.id===id&&h.installed)||(data?.plugins||[]).some(p=>p.provider===id));
    const columns=()=>Object.keys(names).filter(id=>showAll||installed().includes(id));
    const attention=row=>row.status&&row.status!=='installed';
    const paint=()=>render();
    const load=async()=>{
      if(loading)return;
      started=true;loading=true;error=null;paint();
      try{const response=await api('/context/plugins');if(response.ok){data=response.data;scannedAt=Date.now();}else error=response.error;}
      catch(e){error=e.message||t('The connection was interrupted.');}
      finally{loading=false;paint();}
    };
    const call=async(route,body)=>{
      const response=await api('/context/plugins/'+route,{body});
      if(!response.ok){const error=Error(response.error||t('The plugin operation failed.'));error.status=response.status||0;throw error;}
      return response.data;
    };
    const close=()=>{
      if(active?.pending){Kit.announce(t('Wait for the plugin operation to finish'));return false;}
      active?.layer.close();return true;
    };
    const badge=row=>row.status&&row.status!=='installed'?t('Needs attention'):row.stateCoverage==='discovery-links'&&typeof row.enabled==='boolean'?(row.enabled?t('Registered'):t('Not registered')):row.enabled===true?(row.stateCoverage==='user-settings'?t('On in user settings'):t('Enabled')):row.enabled===false?(row.stateCoverage==='user-settings'?t('Off in user settings'):t('Disabled')):t('Found on disk');
    const open=(row,operation=null)=>{
      if(!close())return;
      const view={row,plan:null,result:null,error:null,pending:false,layer:null,closed:false};active=view;
      const alive=()=>active===view&&!view.closed;
      const draw=()=>{if(alive())view.layer.render();};
      const title=()=>view.result?t('Plugin operation'):view.plan?({install:t('Review installation'),update:t('Review update'),state:t('Review plugin setting'),remove:t('Review removal'),reconcile:t('Check installation')}[view.plan.operation]):view.row?view.row.name:t('Add plugin');
      const agentName=names[row?.provider]||'Codex';
      const labels={install:t('Install for {agent}', { agent: agentName }),update:t('Update for {agent}', { agent: agentName }),state:t('Save plugin setting'),remove:t('Remove from {agent}', { agent: agentName }),reconcile:t('Check installation')};
      const safe=task=>async()=>{
        if(view.pending)return;view.error=null;view.pending=true;draw();
        try{await task();}catch(e){if(alive())view.error=e.message;}
        finally{view.pending=false;draw();}
      };
      const plan=async args=>{view.plan=await call('plan',args);};
      const apply=safe(async()=>{
        const result=await call('apply',{planId:view.plan.planId});
        // The server job survives a sheet navigation or a lost apply response.
        for(let i=0;i<360;i++){
          const response=await api('/context/plugins/job?id='+encodeURIComponent(result.jobId));
          if(!response.ok)throw Error(t('{error} Refresh the library before retrying.', { error: response.error }));
          if(response.data.state!=='running'){
            view.result=response.data;
            if(response.data.state==='failed')view.error=response.data.error;
            await load();return;
          }
          await new Promise(resolve=>setTimeout(resolve,500));
        }
        throw Error(t('This job is taking longer than expected. Refresh to inspect its current state before retrying.'));
      });
      const manifest=p=>html`<p>${p.description||t('No description provided.')}</p><dl class="tc-plugin-facts"><dt>${t('Agent')}</dt><dd>${t('{agent} · Personal, in this container', { agent: names[p.provider] || agentName })}</dd><dt>${tc('field', 'Source')}</dt><dd>${p.source||''}</dd><dt>${t('Revision')}</dt><dd><code>${p.commit||p.digest||t('Local snapshot')}</code></dd><dt>${tc('field', 'Version')}</dt><dd>${p.version||t('Not declared')}</dd></dl>`;
      const components=p=>html`<div class="tc-plugin-components">${(p.components||[]).map(c=>html`<span class="tc-badge">${t('{type}: {name}', { type: c.type, name: c.name })}</span>`)}</div>`;
      const review=p=>html`${manifest(p)}${components(p)}<div class="tc-notice tc-notice--warn"><div class="tc-notice-body"><strong>${t('Review what will change')}</strong><ul>${p.effects.map(effect=>html`<li>${effect}</li>`)}</ul></div></div>${(p.blocked||[]).map(reason=>html`<p class="tc-notice tc-notice--danger" role="alert">${reason}</p>`)}${(p.hooks||[]).length?html`<h3>${t('Automatic commands')}</h3><p class="tc-hint">${row.provider==='codex'?t('{agent} hooks need separate trust. Review their exact definitions before turning them on.', { agent: 'Codex' }):t('This agent may run these hooks automatically in a new session. Review every command and its access before applying.')}</p>${p.hooks.map(h=>html`<div><strong>${h.event}</strong><pre class="tc-code tc-plugin-code" tabindex="0">${h.command||t('Review this {type} hook in the native agent.', { type: h.handlerType })}</pre></div>`)}`:''}<details><summary>${p.changes ? t('{files} · {count} changed', { files: packageFileCount(p.files.length), count: T3I18n.number(p.changes.filter(f=>f.status!=='unchanged').length, { useGrouping: false }) }) : packageFileCount(p.files.length)}</summary><ul class="tc-plugin-file-list">${p.files.map(f=>html`<li><details><summary><code>${f.name}</code><span>${changeLabel(p.changes?.find(c=>c.name===f.name)?.status)} ${fileSize(f)}</span></summary>${p.changes?.find(c=>c.name===f.name)?.beforeText?html`<p class="tc-hint">${t('Installed version')}</p><pre class="tc-code tc-plugin-code" tabindex="0">${p.changes.find(c=>c.name===f.name).beforeText}</pre><p class="tc-hint">${t('Incoming version')}</p>`:''}${typeof f.text==='string'?html`<pre class="tc-code tc-plugin-code" tabindex="0">${f.text}</pre>`:html`<p class="tc-hint">${t('Text preview unavailable for this binary or large file.')}</p>`}</details></li>`)}</ul>${p.changes?.filter(f=>f.status==='removed').map(f=>html`<details><summary><code>${f.name}</code> ${t('removed')}</summary>${typeof f.beforeText==='string'?html`<p class="tc-hint">${t('Installed version · will be removed')}</p><pre class="tc-code tc-plugin-code" tabindex="0">${f.beforeText}</pre>`:html`<p class="tc-hint">${t('Text preview unavailable for this binary or large file.')}</p>`}</details>`)||''}</details>`;
      const body=()=>view.result?html`<div class="tc-empty"><span class="tc-empty-icon">${icon(view.result.state==='succeeded'?'check':'triangle-alert')}</span><span class="tc-empty-title">${view.result.state==='succeeded'?t('Saved for {agent}', { agent: agentName }):t('The operation needs attention')}</span><span class="tc-empty-desc">${view.result.message||view.result.error}</span></div><p class="tc-hint">${row.provider==='opencode' ? t('{agent} can load or reload changes in running sessions. Native permissions and service sign-in remain separate.', { agent: 'OpenCode' }) : t('Start a new {agent} session after changing plugins. Native permissions and service sign-in remain separate.', { agent: agentName })}</p>`
        :view.plan?review(view.plan)
        :html`<p>${view.row.description||t('This package was found on disk.')}</p><dl class="tc-plugin-facts"><dt>${t('Agent')}</dt><dd>${names[view.row.provider]||view.row.provider}</dd><dt>${t('Scope')}</dt><dd>${t('Personal · this container')}</dd><dt>${tc('field', 'Source')}</dt><dd>${view.row.source||t('Native agent files')}</dd><dt>${tc('field', 'Status')}</dt><dd>${view.row.enabled===null||view.row.stateCoverage==='discovery-links' ? t('{status} · loading is not verified', { status: badge(view.row) }) : badge(view.row)}</dd><dt>${tc('field', 'Version')}</dt><dd>${view.row.version||t('Not declared')}</dd>${view.row.path?html`<dt>${t('Location')}</dt><dd><code>${view.row.path}</code></dd>`:''}</dl>${components(view.row)}<p class="tc-hint">${view.row.owned?t('{product} owns this repository snapshot. Updates are reviewed manually; runtime dependencies are not installed.', { product: 'Setup' }):view.row.readOnlyReason||t('Manage this package through its native agent. {product} has not verified a safe lifecycle interface for this installation.', { product: 'Setup' })}</p>${view.row.status&&view.row.status!=='installed'?html`<p class="tc-notice tc-notice--warn">${t('A previous operation did not complete. Inspect the native agent before retrying.')}</p>`:''}`;
      view.layer=Kit.open({kind:'sheet',returnTo:document.activeElement,panel:{class:'tc-sheet tc-sheet--inset tc-plugin-sheet',role:'dialog','aria-modal':'true','aria-labelledby':'plugin-title'},focus:'[data-plugin-close]',backdrop:'ignore',onEscape:close,onClose:()=>{view.closed=true;if(active===view)active=null;for(const id of [view.plan?.planId])if(id)void call('discard',{planId:id}).catch(()=>{});},render:()=>html`<div class="tc-insp-head"><span class="tc-tile tc-tile--icon">${icon('puzzle')}</span><div class="tc-insp-title"><h2 id="plugin-title">${title()}</h2><div class="tc-insp-meta">${view.row?names[view.row.provider]:t('Reviewed repository snapshot')}</div></div><button class="tc-btn tc-btn--ghost tc-btn--icon" type="button" data-plugin-close aria-label="${t('Close plugin inspector')}"${off(view.pending)}>${icon('x')}</button></div><div class="tc-insp-body tc-plugin-body" aria-busy="${String(view.pending)}">${view.error?html`<p class="tc-notice tc-notice--danger" role="alert">${view.error}</p>`:''}${body()}</div><div class="tc-sheet-foot">${view.pending?html`<span class="tc-hint" role="status"><span class="tc-spinner"></span> ${view.plan?t('Working…'):t('Reading source…')}</span>`:''}<span class="tc-spacer"></span>${!view.result&&view.row&&!view.plan?html`${view.row.provider==='codex'?html`<button class="tc-btn" type="button" data-plugin-hooks${off(view.pending)}>${t('Review hooks')}</button>`:''}${view.row.owned&&view.row.status!=='installed'?html`<button class="tc-btn" type="button" data-plugin-operation="reconcile"${off(view.pending)}>${t('Check installation')}</button>`:''}${view.row.owned&&view.row.status==='installed'?html`<button class="tc-btn" type="button" data-plugin-operation="update"${off(view.pending)}>${t('Review update')}</button><button class="tc-btn" type="button" data-plugin-operation="state"${off(view.pending||view.row.enabled===null||view.row.capabilities?.state===false)}>${view.row.enabled?t('Disable'):t('Enable')}</button><button class="tc-btn tc-btn--danger" type="button" data-plugin-operation="remove"${off(view.pending)}>${t('Remove…')}</button>`:''}`:''}${view.plan&&!view.result?html`<button class="tc-btn" type="button" data-plugin-back${off(view.pending)}>${tc('button', 'Back')}</button><button class="tc-btn ${view.plan.operation==='remove'?'tc-btn--danger':'tc-btn--primary'}" type="button" data-plugin-apply${off(view.pending||!view.plan.canApply)}>${labels[view.plan.operation]||t('Apply')}</button>`:''}<button class="tc-btn tc-btn--ghost" type="button" data-plugin-close${off(view.pending)}>${tc('button', 'Done')}</button></div>`});
      if(operation)void safe(()=>plan({id:row.id,revision:row.revision,operation,enabled:!row.enabled}))();
      view.layer.panel.addEventListener('click',e=>{
        const b=e.target.closest('button');if(!b||b.disabled)return;
        if(b.hasAttribute('data-plugin-close'))close();
        else if(b.hasAttribute('data-plugin-operation'))void safe(()=>plan({id:view.row.id,revision:view.row.revision,operation:b.dataset.pluginOperation,enabled:!view.row.enabled}))();
        else if(b.hasAttribute('data-plugin-apply'))void apply();
        else if(b.hasAttribute('data-plugin-back')){const id=view.plan.planId;view.plan=null;void call('discard',{planId:id}).catch(()=>{});draw();}
        else if(b.hasAttribute('data-plugin-hooks')){const id=view.row.nativeId;close();reviewHooks(id);}
      });
    };
    const install = (options={}) => {
      if(!close())return;
      const view={source:options.source||'',preview:null,prefix:null,provider:options.provider||'',plans:[],result:null,error:null,pending:false,step:1,selected:new Set(),agents:new Set(options.provider?[options.provider]:[]),queue:[],completed:[],started:false,retryInstall:false,consent:false,closed:false,layer:null,railOpen:!Kit.isPhone()};
      active=view;
      const draw=(step=false)=>{if(view.closed)return;view.layer.render();if(step){const main=view.layer.panel.querySelector('.tc-wizard-main');main.scrollTop=0;const heading=main.querySelector('h3')||main;heading.tabIndex=-1;heading.focus({preventScroll:true});}};
      const chosen=()=>view.preview?.packages.find(p=>p.prefix===view.prefix);
      const selected=()=>(view.preview?.packages||[]).filter(p=>view.selected.has(p.prefix));
      const support=(pkg,id)=>pkg?.providers?.find(p=>p.id===id)||{id,detected:false,compatible:false,reason:t('This source has no detected integration for this agent.')};
      const compatible=id=>selected().length>0&&selected().every(p=>support(p,id).compatible);
      const resetQueue=()=>{view.queue=[];};
      const dispose=id=>id?call('discard',{planId:id}).catch(()=>{}):Promise.resolve();
      const invalidate=()=>{view.plans=[];view.consent=false;view.result=null;};
      const safe=task=>async()=>{if(view.pending)return;const previousStep=view.step;view.pending=true;view.error=null;draw();try{await task();}catch(e){if(!view.closed)view.error=e.message;}finally{view.pending=false;draw(view.step!==previousStep);}};
      const readSource=safe(async()=>{
        invalidate();dispose(view.preview?.previewId);view.preview=null;view.prefix=null;view.selected.clear();resetQueue();view.step=1;
        const response=await call('source',{source:view.source.trim()});
        if(view.closed){dispose(response.previewId);return;}
        view.preview=response;
        if(response.packages.length===1){view.prefix=response.packages[0].prefix;view.selected.add(view.prefix);}
      });
      const buildQueue=()=>{view.queue=selected().flatMap(p=>[...view.agents].map(provider=>({prefix:p.prefix,provider})));};
      const planAll=safe(async()=>{
        view.plans=[];view.consent=false;view.result=null;view.completed=[];
        if(!view.queue.length)buildQueue();
        if(!view.queue.length)throw Error(t('Choose at least one compatible agent.'));
        if(![...view.agents].every(compatible))throw Error(t('One selected agent has no compatible package. Deselect it to continue.'));
        for(const target of view.queue){
          try{
            const plan=await call('plan',{previewId:view.preview.previewId,prefix:target.prefix,provider:target.provider});
            // Retain the review's contents, not a live server plan for every
            // destination. The server bounds concurrent previews to six.
            await dispose(plan.planId);
            if(view.closed)return;
            view.plans.push({...target,plan});
          }catch(e){view.plans.push({...target,error:e.message});}
          draw();
        }
        const first=view.plans.find(entry=>entry.plan);
        if(first){view.prefix=first.prefix;view.provider=first.provider;}
      });
      // Only the plan ID and expiry may differ when rebasing the next operation
      // on settings changed by this batch. Bind consent to every public field.
      const reviewedPlan=({planId,expiresAt,...content})=>JSON.stringify(content);
      const finish=(target,result,plan)=>{
        target.result=result;
        view.completed.push({name:plan?.name||selected().find(p=>p.prefix===target.prefix)?.name||target.prefix,prefix:target.prefix,provider:target.provider,state:result.state,message:result.error||result.message,digest:plan?.digest,source:plan?.source});
      };
      const runAll=safe(async()=>{
        view.started=true;
        view.retryInstall=true;draw();
        for(const target of view.queue){
          if(target.result)continue;
          if(!target.operation){
            let plan;
            try{
              plan=await call('plan',{previewId:view.preview.previewId,prefix:target.prefix,provider:target.provider});
              const previous=view.plans.find(entry=>entry.prefix===target.prefix&&entry.provider===target.provider)?.plan;
              if(!previous||reviewedPlan(previous)!==reviewedPlan(plan))throw Error(t('Changed since review for {agent}. Review this destination again before installing.', { agent: names[target.provider] }));
              if(!plan.canApply)throw Error((plan.blocked||[]).join(' ')||t('Not installable for {agent}', { agent: names[target.provider] }));
              target.operation=plan;
            }catch(e){
              await dispose(plan?.planId);
              finish(target,{state:'failed',error:e.message},plan);
              draw();continue;
            }
          }
          // A lost apply response may already have started the job. Retain
          // this exact plan and any job ID; stop the queue until it is known.
          view.retryInstall=true;
          if(!target.jobId){
            try{const response=await call('apply',{planId:target.operation.planId});target.jobId=response.jobId;}
            catch(e){
              if(e.status>=400&&e.status<500){view.retryInstall=false;finish(target,{state:'failed',error:e.message},target.operation);draw();continue;}
              throw Error(t('{error} Recover this installation to confirm its result before continuing.', { error: e.message }));
            }
          }
          let settled=null;
          for(let i=0;i<360;i++){
            const status=await api('/context/plugins/job?id='+encodeURIComponent(target.jobId));
            if(!status.ok)throw Error(t('{error} Recover this installation using the same operation. If {product} restarted, inspect the library before trying a new installation.', { error: status.error||t('The connection was interrupted.'), product: 'Setup' }));
            if(status.data.state!=='running'){settled=status.data;break;}
            await new Promise(resolve=>setTimeout(resolve,500));
          }
          if(!settled)throw Error(t('The job is still running. Recover this installation to check the same operation.'));
          view.retryInstall=false;
          finish(target,settled,target.operation);
          draw();
        }
        view.retryInstall=false;
        const ok=view.completed.length>0&&view.completed.every(entry=>entry.state==='succeeded');
        const agentList=list([...new Set(view.completed.filter(entry=>entry.state==='succeeded').map(entry=>names[entry.provider]))]);
        view.result={state:ok?'succeeded':'failed',message:ok?t('Installed for {agents}', { agents: agentList }):t('Some installations need attention.'),error:ok?null:view.error};
        view.step=3;
        await load();
        for(const entry of view.completed){
          if(entry.state!=='succeeded'||entry.provider!=='codex'||entry.nativeId)continue;
          const rows=(data?.plugins||[]).filter(p=>p.provider==='codex'&&p.owned&&p.name===entry.name&&p.source===entry.source&&p.digest===entry.digest&&p.nativeId);
          if(rows.length===1)entry.nativeId=rows[0].nativeId;
        }
      });
      const packageFiles=p=>html`<details class="tc-plugin-files"><summary>${packageFileCount(p.files?.length || 0)}</summary><ul class="tc-plugin-file-list">${(p.files||[]).map(f=>html`<li><details><summary><code>${f.name}</code><span>${fileSize(f)}</span></summary>${typeof f.text==='string'?html`<pre class="tc-code tc-plugin-code" tabindex="0">${f.text}</pre>`:html`<p class="tc-hint">${t('Text preview unavailable for this binary or large file.')}</p>`}</details></li>`)}</ul></details>`;
      const integrations=p=>{
        const found=(p.providers||[]).filter(a=>a.detected||a.compatible),ready=found.filter(a=>a.compatible),manual=found.filter(a=>!a.compatible);
        const chips=agents=>html`<div class="tc-plugin-components">${agents.map(a=>html`<span class="tc-badge" title="${a.reason||a.format||''}">${a.experimental ? t('{agent} · Experimental', { agent: names[a.id] }) : names[a.id]}</span>`)}</div>`;
        return html`${ready.length?html`<span class="tc-hint">${t('Install with {product}', { product: 'Setup' })}</span>${chips(ready)}`:''}${manual.length?html`<span class="tc-hint">${t('Other detected integrations · native setup required')}</span>${chips(manual)}${p.files?.some(f=>/^readme(?:\.md)?$/i.test(f.name))?html`<span class="tc-hint">${t('Check the package {file} below for native setup.', { file: 'README' })}</span>`:''}`:''}`;
      };
      const sourcePicker=()=>html`<div class="tc-source"><label class="tc-label" for="plugin-source">${t('Repository or container folder')}</label><div class="tc-source-input">${icon('link')}<input class="tc-input" id="plugin-source" data-key="plugin-source" value="${view.source}" placeholder="${t('https://github.com/microsoft/TokenEconomizer')}" maxlength="2048" autocapitalize="none" spellcheck="false"${off(view.pending)}><button class="tc-btn tc-btn--sm" type="button" data-plugin-read${off(view.pending||!view.source.trim())}>${view.preview?t('Read again'):t('Read')}</button></div><p class="tc-hint">${t('Public {host} repositories and absolute folders in this container. Reading a source never runs its plugin code.', { host: 'GitHub' })}</p></div>
        ${view.preview?html`<div class="tc-source-found">${icon('check')}<strong>${t('Source read')}</strong><code>${view.preview.source}</code><span>· ${T3SkillModel.ungrouped(view.preview.packages.length, tn(view.preview.packages.length, '{count} plugin', '{count} plugins'))}</span></div><div class="tc-picklist"><div class="tc-picklist-head"><span class="tc-hint">${t('Choose complete packages')}</span></div><div class="tc-picklist-body">${view.preview.packages.map((p,i)=>html`<div class="tc-pick tc-plugin-pick" data-key="plugin-pick-${i}"><input class="tc-checkbox" id="plugin-pick-${i}" type="checkbox" data-plugin-pick="${p.prefix}"${view.selected.has(p.prefix)?raw(' checked'):''}${off(view.pending)}><div><label class="tc-pick-name" for="plugin-pick-${i}">${p.name}</label><p class="tc-pick-desc">${p.description||t('No description provided.')}</p><span class="tc-hint">${T3SkillModel.ungrouped(p.files?.length || 0, tn(p.files?.length || 0, '{count} file', '{count} files'))} · ${p.version||t('Version not declared')} · ${p.prefix||t('Repository root')}</span>${integrations(p)}${packageFiles(p)}</div></div>`)}</div></div>`:html`<div class="tc-empty"><span class="tc-empty-icon">${icon('puzzle')}</span><span class="tc-empty-title">${t('Install a complete plugin')}</span><span class="tc-empty-desc">${t('Choose a package, choose its agent, then review every change. Skill folders alone belong in Skills.')}</span></div>`}`;
      const reviewAll=()=>{
        const allOk=view.plans.length>0&&view.plans.every(entry=>entry.plan&&entry.plan.canApply);
        const needsCodex=view.plans.some(entry=>entry.provider==='codex'&&entry.plan);
        const needsOpenCode=view.plans.some(entry=>entry.provider==='opencode'&&entry.plan);
        const agents=list(view.plans.map(entry=>names[entry.provider]));
        return html`${view.plans.map(entry=>{
          if(entry.error||!entry.plan)return html`<section class="tc-insp-section"><h3 class="tc-step-title">${t('Review installation for {agent}', { agent: names[entry.provider] })}</h3><p class="tc-notice tc-notice--danger" role="alert">${entry.error||t('Could not review this destination.')}</p></section>`;
          const p=entry.plan;
          return html`<section class="tc-insp-section"><h3 class="tc-step-title">${t('Review {plugin} for {agent}', { plugin: p.name, agent: names[p.provider] })}</h3><p class="tc-hint">${p.description||''}</p><div class="tc-notice tc-notice--warn"><div class="tc-notice-body"><strong>${t('What will change')}</strong><ul>${p.effects.map(effect=>html`<li>${effect}</li>`)}</ul></div></div>${(p.blocked||[]).map(reason=>html`<p class="tc-notice tc-notice--danger" role="alert">${reason}</p>`)}<div class="tc-plugin-components">${(p.components||[]).map(c=>html`<span class="tc-badge">${t('{type}: {name}', { type: c.type, name: c.name })}</span>`)}</div>${p.hooks?.length?html`<h4>${t('Automatic commands')}</h4>${p.hooks.map(h=>html`<div><strong>${h.event}</strong><pre class="tc-code tc-plugin-code" tabindex="0">${h.command||t('Native {type} hook', { type: h.handlerType })}</pre></div>`)}`:''}${packageFiles(p)}</section>`;
        })}<label class="tc-import-consent"><input class="tc-checkbox" type="checkbox" data-plugin-consent${view.consent?raw(' checked'):''}${off(view.pending||view.started||!allOk)}><span><strong>${tn(view.plans.length, 'I reviewed this plugin and its code access for {agents}', 'I reviewed these plugins and their code access for {agents}', { agents })}</strong><span class="tc-hint">${[needsCodex ? t('{agent} hooks still need separate trust.', { agent: 'Codex' }) : '', needsOpenCode ? t('{agent} may immediately load or reload this module, including in running sessions.', { agent: 'OpenCode' }) : '', view.plans.some(entry=>!['codex','opencode'].includes(entry.provider)) ? t('Hooks and extensions may run automatically in a new session.') : '', t('Plugin code can access this container’s projects, home files and network.')].filter(Boolean).join(' ')}</span></span></label>`;
      };
      const agentPicker=()=>html`<div class="tc-import-step-head"><div><h3 class="tc-step-title">${t('Which agents get these plugins?')}</h3><p class="tc-hint">${t('Each agent needs its own package format and permissions. Choose agents now; one review covers all, one install does them all.')}</p></div></div><div class="tc-group tc-route-list">${Object.entries(names).map(([id,name])=>{
        const capability={compatible:compatible(id),detected:selected().every(p=>{const a=support(p,id);return a.detected||a.compatible;})}, reason=selected().map(p=>support(p,id).reason||support(p,id).format||t('Native package')).filter((r,i,a)=>a.indexOf(r)===i).join(' ');
        return html`<label class="tc-route-row"${!view.agents.has(id)?raw(' data-off'):''}><input class="tc-checkbox" type="checkbox" data-plugin-agent="${id}"${view.agents.has(id)?raw(' checked'):''}${off(view.pending||view.started||!capability.compatible)}>${mark(id)}<span class="tc-row-main"><span class="tc-avail-name">${name}</span><span class="tc-avail-note">${!installed().includes(id) ? t('Not detected. {reason}', { reason }) : reason}</span></span>${!capability.compatible?html`<span class="tc-badge">${capability.detected?t('Native setup'):t('No integration')}</span>`:''}</label>`;
      })}</div>${view.queue.length?html`<p class="tc-hint">${T3SkillModel.ungrouped(view.queue.length, tn(view.queue.length, '{count} destination: {agents}.', '{count} destinations: {agents}.', { agents: list(view.queue.map(target=>names[target.provider])) }))}</p>`:''}${view.plans.length?html`${reviewAll()}${!view.started?html`<button class="tc-btn tc-btn--sm" type="button" data-plugin-replan${off(view.pending)}>${t('Review installations again')}</button>`:''}`:html`<p class="tc-hint">${t('Choose available agents, then review every destination and permission change together.')}</p>`}`;
      const resultPage=()=>{
        const ok=view.completed.length>0&&view.completed.every(entry=>entry.state==='succeeded');
        const total=view.queue.length||view.completed.length||1;
        const agentList=list([...new Set(view.completed.map(entry=>names[entry.provider]))]);
        const nextSteps={codex:t('Start a new {agent} session. Review each exact hook definition before trusting it.', { agent: 'Codex' }),claude:t('Start a new {agent} session. Enabled hooks and servers may run automatically.', { agent: 'Claude Code' }),opencode:t('{agent} may load or reload the module in running sessions. Restart it if it has not reloaded.', { agent: 'OpenCode' }),pi:t('Start a new {agent} session or reload packages. Enabled extensions may run automatically.', { agent: 'Pi' })};
        const succeededAgents=[...new Set(view.completed.filter(entry=>entry.state==='succeeded').map(entry=>entry.provider))];
        return html`<div class="tc-result-hero" data-state="${ok?'ok':'partial'}"><span class="tc-result-mark">${icon(ok?'check':'triangle-alert')}</span><div><h3>${ok?(view.completed.length===1?t('Installed for {agents}', { agents: names[view.completed[0].provider] }):t('Installed for {agents}', { agents: agentList })):t('Installation needs attention')}</h3><p class="tc-hint">${ok?t('Installed {installed} of {total}.', { installed: T3I18n.number(view.completed.length, { useGrouping: false }), total: T3I18n.number(total, { useGrouping: false }) }):(view.result?.message||view.result?.error||view.error||t('Some installations need attention.'))}</p></div></div><ul class="tc-plan-list">${view.completed.map(r=>html`<li>${mark(r.provider)}${r.name} · ${names[r.provider]}<span class="tc-plan-end">${r.state==='succeeded'?tc('status', 'Installed'):t('Needs attention')}</span>${r.message&&r.state!=='succeeded'?html`<span class="tc-hint">${r.message}</span>`:''}</li>`)}</ul>${succeededAgents.length?html`<div class="tc-notice tc-notice--info"><div class="tc-notice-body"><strong>${t('Check it works')}</strong><ul>${succeededAgents.map(id=>html`<li><strong>${names[id]}:</strong> ${nextSteps[id]||(t('Start a new {agent} session to use this plugin.', { agent: names[id] }))}</li>`)}</ul>${t('Follow each installed package’s {file} to verify its commands and required setup. Service sign-in and native permissions remain separate.', { file: 'README' })}</div></div>`:''}${view.completed.some(entry=>entry.state==='succeeded'&&entry.provider==='codex'&&entry.nativeId)?html`<p class="tc-hint">${t('{agent} runs hooks only after their exact definitions are trusted. This never happens automatically:', { agent: 'Codex' })} ${view.completed.filter(entry=>entry.state==='succeeded'&&entry.provider==='codex'&&entry.nativeId).map(entry=>html`<button class="tc-btn tc-btn--sm" type="button" data-plugin-trust-hooks="${entry.nativeId}">${t('Review hooks for {plugin}', { plugin: entry.name })}</button>`)}</p>`:''}`;
      };
      const rail=()=>html`<div class="tc-plan-source"><span class="tc-plan-label">${tc('field', 'Source')}</span><code>${view.preview?.source||view.source||t('Choose a source')}</code>${view.preview?.commit?html`<span class="tc-hint">${t('Snapshot {version}', { version: view.preview.commit.slice(0,7) })}</span>`:''}</div><div class="tc-plan-section"><span class="tc-plan-label">${t('Packages')}</span><strong>${list(selected().map(p=>t('{plugin} ({folder})', { plugin: p.name, folder: p.prefix || t('root') })))||t('Choose plugins')}</strong><span class="tc-hint">${chosen()?.version||''}</span></div><div class="tc-plan-section"><span class="tc-plan-label">${t('Agents')}</span>${view.agents.size?html`${[...view.agents].map(id=>html`<span class="tc-plugin-agent-label">${mark(id)}${names[id]}</span>`)}`:html`<span class="tc-hint">${t('Choose on the next step')}</span>`}<p class="tc-plan-note">${t('Personal · this container')}</p></div><p class="tc-plan-note tc-plan-bottom">${t('The reviewed snapshot is held for 10 minutes. Nothing is installed until you approve the exact plan. Plugin packages keep their provider’s native format.')}</p>`;
      const next=async()=>{
        if(view.pending)return;
        if(view.step===1&&view.selected.size){
          view.step=2;view.error=null;
          view.agents=new Set([...view.agents].filter(compatible));
          if(!view.agents.size){const initial=Object.keys(names).find(id=>compatible(id)&&installed().includes(id))||Object.keys(names).find(compatible);if(initial)view.agents.add(initial);}
          buildQueue();draw(true);return;
        }
        if(view.step===2&&!view.plans.length&&view.agents.size&&[...view.agents].every(compatible))return planAll();
        if(view.step===2&&view.plans.length&&view.consent&&view.plans.every(entry=>entry.plan&&entry.plan.canApply))return runAll();
      };
      const reviewLabel=()=>{
        const count=view.queue.length||selected().length*view.agents.size;
        return count ? T3SkillModel.ungrouped(count, tn(count, 'Review {count} installation', 'Review {count} installations')) : t('Review  installations');
      };
      const beforeUnload=e=>{if(view.pending||view.retryInstall){e.preventDefault();e.returnValue='';}};
      view.layer=Kit.open({kind:'center',returnTo:document.activeElement,panel:{class:'tc-wizard tc-skill-import tc-plugin-import'+(Kit.isPhone()?' tc-sheet--bottom':''),role:'dialog','aria-modal':'true','aria-labelledby':'plugin-install-title'},focus:'#plugin-source',backdrop:'ignore',onEscape:close,onClose:()=>{view.closed=true;if(active===view)active=null;dispose(view.preview?.previewId);window.removeEventListener('beforeunload',beforeUnload);},render:()=>html`<div class="tc-wizard-head"><span class="tc-tile tc-tile--icon tc-tile--lg">${icon('download')}</span><div class="tc-sheet-head-text"><h2 class="tc-sheet-title" id="plugin-install-title">${t('Install from source')}</h2><span class="tc-small tc-muted">${t('Complete plugins, with their skills, tools and hooks.')}</span></div><ol class="tc-steps" aria-label="${t('Installation steps')}">${[t('Plugins'),t('Agents'),tc('button', 'Install')].flatMap((label,i)=>[i?html`<li class="tc-step-line"${view.step>i?raw(' data-done'):''} aria-hidden="true"></li>`:'',html`<li class="tc-step" data-state="${view.step===i+1?'active':view.step>i+1?'done':'pending'}"${view.step===i+1?raw(' aria-current="step"'):''}><span class="tc-step-mark">${view.step>i+1?icon('check'):i+1}</span><span>${label}</span></li>`])}</ol><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-plugin-exit aria-label="${t('Close plugin installation')}"${off(view.pending)}>${icon('x')}</button></div><div class="tc-wizard-grid"><div class="tc-wizard-main" aria-busy="${String(view.pending)}">${view.error?html`<p class="tc-notice tc-notice--danger" role="alert">${view.error}</p>`:''}${view.step===1?sourcePicker():view.step===2?agentPicker():resultPage()}${view.pending?html`<p class="tc-hint" role="status"><span class="tc-spinner"></span>${view.step===3||view.retryInstall?t('Applying the reviewed operations…'):t('Reading package information…')}</p>`:''}</div><div class="tc-wizard-rail-wrap"${view.railOpen?raw(' data-open'):''}><button class="tc-wizard-rail-toggle" type="button" data-plugin-rail aria-controls="plugin-install-plan" aria-expanded="${String(view.railOpen)}">${t('Install plan')}${icon('chevron-down')}</button><aside class="tc-wizard-rail" id="plugin-install-plan" aria-label="${t('Install plan')}">${rail()}</aside></div></div><div class="tc-wizard-foot">${view.step===3?html`<button class="tc-btn" type="button" data-plugin-another${off(view.pending)}>${t('Install for another agent')}</button><span class="tc-spacer"></span><button class="tc-btn tc-btn--primary" type="button" data-plugin-exit>${tc('button', 'Done')}</button>`:html`<span class="tc-hint tc-wizard-keyboard">${view.step===1?t('Choose packages to continue'):t('Review permissions before installing')}</span><span class="tc-spacer"></span>${view.step===2?html`<button class="tc-btn" type="button" data-plugin-previous${off(view.pending||view.started)}>${tc('button', 'Back')}</button>`:html`<button class="tc-btn tc-btn--ghost" type="button" data-plugin-exit${off(view.pending)}>${tc('button', 'Close')}</button>`}<button class="tc-btn tc-btn--primary" type="button" data-plugin-next${off(view.pending||(view.step===1?!view.selected.size:view.plans.length?(!view.consent||!view.plans.every(entry=>entry.plan&&entry.plan.canApply)):(!view.agents.size||![...view.agents].every(compatible))))}>${view.step===1?t('Choose agents'):view.retryInstall?t('Recover installation'):view.plans.length?T3SkillModel.ungrouped(view.queue.length, tn(view.queue.length, 'Install {count} plugin', 'Install {count} plugins')):reviewLabel()}</button>`}</div>`});
      window.addEventListener('beforeunload',beforeUnload);
      view.layer.panel.addEventListener('input',e=>{
        if(e.target.id==='plugin-source'){view.source=e.target.value;invalidate();dispose(view.preview?.previewId);view.preview=null;view.prefix=null;view.selected.clear();resetQueue();draw();}
      });
      view.layer.panel.addEventListener('change',e=>{
        if(view.pending)return;
        if(e.target.hasAttribute('data-plugin-pick')){const prefix=e.target.getAttribute('data-plugin-pick');e.target.checked?view.selected.add(prefix):view.selected.delete(prefix);invalidate();resetQueue();}
        if(e.target.hasAttribute('data-plugin-agent')){const id=e.target.getAttribute('data-plugin-agent');e.target.checked?view.agents.add(id):view.agents.delete(id);invalidate();resetQueue();}
        if(e.target.hasAttribute('data-plugin-consent'))view.consent=e.target.checked;
        draw();
      });
      view.layer.panel.addEventListener('click',e=>{
        const b=e.target.closest('button');if(!b||b.disabled)return;
        if(b.hasAttribute('data-plugin-exit'))close();
        else if(b.hasAttribute('data-plugin-trust-hooks')){const nativeId=b.getAttribute('data-plugin-trust-hooks');close();reviewHooks(nativeId);}
        else if(b.hasAttribute('data-plugin-rail')){view.railOpen=!view.railOpen;draw();}
        else if(b.hasAttribute('data-plugin-read'))void readSource();
        else if(b.hasAttribute('data-plugin-next'))void next();
        else if(b.hasAttribute('data-plugin-replan'))void planAll();
        else if(b.hasAttribute('data-plugin-previous')){invalidate();resetQueue();view.step=1;view.error=null;draw(true);}
        else if(b.hasAttribute('data-plugin-another')){invalidate();resetQueue();view.completed=[];view.started=false;view.retryInstall=false;view.agents.clear();view.step=2;view.error=null;draw(true);}
      });
      view.layer.panel.addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target.id==='plugin-source'){e.preventDefault();void readSource();}else if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();void next();}});
      if(options.source)void readSource();
    };
    const physical=()=>data?.plugins||[];
    // Curated provenance is a browsing filter, not a trust or installation claim.
    const bundled=row=>!row.owned&&(row.scope==='system'||row.bundled===true||row.provider==='codex'&&row.nativeId?.endsWith('@openai-curated-remote'));
    const visibleRows=()=>hideBundled?physical().filter(row=>!bundled(row)):physical();
    const toggleBundled=()=>{hideBundled=!hideBundled;remember('hide-bundled',hideBundled);paint();};
    const displayed=()=>{
      if(!unified||section==='updates')return visibleRows().map(p=>({...p,key:p.id,installations:[p]}));
      const groups=new Map();
      for(const p of visibleRows()){
        // Only explicit unified view combines names; native records stay distinct.
        if(!groups.has(p.name))groups.set(p.name,{...p,key:p.id,installations:[]});
        groups.get(p.name).installations.push(p);
      }
      return [...groups.values()];
    };
    const filtered=()=>displayed().filter(p=>(!provider||p.installations.some(r=>r.provider===provider))&&(!query||[p.name,p.description,...p.installations.flatMap(r=>[r.source,names[r.provider]])].join(' ').toLowerCase().includes(query.toLowerCase()))&&(section!=='attention'||p.installations.some(attention))&&(section!=='updates'||p.owned));
    const groups=rows=>{
      const result=new Map();
      for(const row of rows){
        const together=unified&&section!=='updates';
        const id=together?'unified':row.source?'source:'+row.source:'native:'+row.provider;
        if(!result.has(id))result.set(id,{id,label:together?t('All plugins · unified by name'):row.source||t('{agent} · native files', { agent: names[row.provider] }),items:[]});
        result.get(id).items.push(row);
      }
      return [...result.values()];
    };
    const groupHead=g=>html`<button class="tc-mx-group-toggle" type="button" data-cmd="plugins.group" data-id="${g.id}" aria-expanded="${String(!collapsed.has(g.id))}">${icon(collapsed.has(g.id)?'chevron-right':'chevron-down')}${g.label}</button><span>· ${g.items.length}</span>`;
    const stateCell=(p,id)=>{
      const matches=p.installations.filter(r=>r.provider===id),row=matches[0];
      if(!row)return p.source?html`<button class="tc-cell tc-cell--none" type="button" data-cmd="plugins.copy" data-id="${p.id}" data-provider="${id}" aria-label="${t('Install {plugin} for {agent}', { plugin: p.name, agent: names[id] })}"><span class="tc-cell-dash">—</span><span class="tc-cell-add">${icon('plus')}${tc('button', 'Add')}</span></button>`:html`<span class="tc-cell tc-cell--none" aria-label="${t('Not found for {agent}', { agent: names[id] })}">—</span>`;
      if(matches.length===1&&row.owned&&typeof row.enabled==='boolean'&&row.capabilities?.state!==false)return html`<span class="tc-cell tc-cell--switch" title="${badge(row)}"><button class="tc-switch tc-switch--sm" type="button" role="switch" aria-checked="${String(row.enabled)}" aria-label="${t('{agent} setting for {plugin}; review before changing', { agent: names[id], plugin: p.name })}" data-cmd="plugins.state" data-id="${row.id}"></button><span class="tc-small tc-muted">${row.enabled?tc('status', 'On'):tc('status', 'Off')}</span></span>`;
      return html`<button class="tc-cell" type="button" data-cmd="${matches.length>1?'plugins.locations':'plugins.open'}" data-id="${p.id}" data-provider="${id}" title="${row.path||badge(row)}" aria-label="${t('{agent} settings for {plugin}: {status}', { agent: names[id], plugin: p.name, status: badge(row) })}" data-tone="${row.enabled===false?'muted':''}">${matches.length>1?tn(matches.length, '{count} location', '{count} locations'):row.stateCoverage==='discovery-links'?(row.enabled?t('Registered'):t('Not registered')):row.enabled===true?tc('status', 'On'):row.enabled===false?tc('status', 'Off'):attention(row)?t('Attention'):tc('status', 'Found')}${icon('chevron-right')}</button>`;
    };
    const table=rows=>html`<div class="tc-mx-scroll tc-sk-matrix" tabindex="0" aria-label="${t('Plugins by agent')}"><div class="tc-mx" role="table" aria-label="${t('Plugins and agent settings')}" style="--mx-agent-count:${columns().length};${!columns().length?'--mx-cols:minmax(0,1fr);min-width:0;':''}"><div class="tc-mx-head" role="row"><div class="tc-mx-head-label" role="columnheader">${unified?t('Plugin · unified by name'):tc('field', 'Plugin')}</div>${columns().map(id=>html`<div class="tc-mx-agent" role="columnheader"><span class="tc-mx-agent-name">${mark(id)}${names[id]}</span><span class="tc-mx-agent-kind">${installed().includes(id)?t('Personal settings'):t('Not detected')}</span></div>`)}</div>${groups(rows).map(g=>html`<div role="rowgroup"><div role="row"><div class="tc-mx-group" role="cell" aria-colspan="${columns().length+1}">${groupHead(g)}</div></div>${collapsed.has(g.id)?'':g.items.map(p=>html`<div class="tc-mx-row" role="row" data-key="plugin-${p.key}"><div class="tc-mx-skill" role="cell"><div class="tc-mx-skill-copy"><div class="tc-mx-name"><button class="tc-skill-name" type="button" data-cmd="plugins.open" data-id="${p.id}">${p.name}</button>${p.installations.some(attention)?html`<span class="tc-badge tc-badge--warn">${t('Needs attention')}</span>`:''}</div><p class="tc-mx-desc" title="${p.description||''}">${p.description||t('No description provided.')}</p><span class="tc-hint">${p.version||t('Version not declared')} · ${T3SkillModel.ungrouped(p.installations.length, tn(p.installations.length, '{count} location', '{count} locations'))}</span></div></div>${columns().map(id=>html`<div class="tc-cellwrap" role="cell">${stateCell(p,id)}</div>`)}</div>`)}</div>`)}</div></div>`;
    const cards=rows=>html`<div class="tc-skill-cards">${groups(rows).map(g=>html`<section class="tc-skill-cards-group"><div class="tc-mx-group tc-skill-cards-head">${groupHead(g)}</div>${collapsed.has(g.id)?'':html`<div class="tc-skill-grid" role="list" aria-label="${t('Plugins')}">${g.items.map(p=>html`<article class="tc-skill-card tc-group" role="listitem"><button class="tc-skill-card-main" type="button" data-cmd="plugins.open" data-id="${p.id}"><span class="tc-skill-card-top"><span class="tc-skill-card-name">${p.name}</span>${p.installations.some(attention)?html`<span class="tc-badge tc-badge--warn">${t('Needs attention')}</span>`:''}</span><span class="tc-skill-card-desc">${p.description||t('No description provided.')}</span><span class="tc-skill-card-agents"><span class="tc-agent-stack">${[...new Set(p.installations.map(r=>r.provider))].map(mark)}</span><span>${T3SkillModel.ungrouped(p.installations.length, tn(p.installations.length, '{count} location', '{count} locations'))} · ${p.version||t('Local package')}</span></span></button></article>`)}</div>`}</section>`)}</div>`;
    const phones=rows=>html`<div class="tc-sk-phone-list">${groups(rows).map(g=>html`<div class="tc-plist"><div class="tc-plist-group">${groupHead(g)}</div>${collapsed.has(g.id)?'':g.items.map(p=>html`<div class="tc-prow tc-sk-phone-row" data-cmd="plugins.open" data-id="${p.id}"><span class="tc-prow-name-line"><button class="tc-skill-name tc-prow-name" type="button" data-cmd="plugins.open" data-id="${p.id}">${p.name}</button></span><span class="tc-prow-desc">${p.description||t('No description provided.')}</span><span class="tc-prow-agents"><span class="tc-agent-stack">${[...new Set(p.installations.map(r=>r.provider))].map(mark)}</span><span>${p.installations.length===1?badge(p):T3SkillModel.ungrouped(p.installations.length, tn(p.installations.length, '{count} location', '{count} locations'))}</span></span>${icon('chevron-right')}</div>`)}</div>`)}</div>`;
    const checkUpdates=async()=>{
      if(checking)return;checking=true;paint();
      try{for(const row of physical().filter(p=>p.owned&&p.status==='installed')){
        try{const plan=await call('plan',{id:row.id,revision:row.revision,operation:'update'});checks.set(row.id,{status:plan.changes&&!plan.changes.some(f=>f.status!=='unchanged')?'current':plan.canApply?'available':(plan.blocked||[]).some(r=>/matches the installed snapshot/.test(r))?'current':'error',error:plan.canApply?null:(plan.blocked||[]).join(' '),at:Date.now()});await call('discard',{planId:plan.planId});}
        catch(e){checks.set(row.id,{status:'error',error:e.message,at:Date.now()});}
        paint();
      }}finally{checking=false;paint();}
    };
    const updates=rows=>html`<div class="tc-ut" role="table" aria-label="${t('Plugin updates')}"><div class="tc-ut-head" role="row">${[t('Plugin'),t('Repository'),tc('field', 'Status'),t('Agent'),tc('column', 'Actions')].map(label=>html`<span role="columnheader">${label}</span>`)}</div>${rows.map(p=>{
      const check=checks.get(p.id);
      return html`<div class="tc-ut-row" role="row"><div class="tc-ut-skill" role="cell"><button class="tc-skill-name" type="button" data-cmd="plugins.open" data-id="${p.id}">${p.name}</button><code>${p.version||t('Local snapshot')}</code></div><div class="tc-ut-src" role="cell"><code>${p.source}</code></div><div class="tc-ut-status" role="cell" data-tone="${check?.status==='available'?'accent':check?.status==='error'?'warn':'idle'}"><strong>${checking?t('Checking…'):check?.status==='available'?t('Update available'):check?.status==='current'?t('Up to date'):check?.status==='error'?t('Couldn’t check'):t('Not checked yet')}</strong>${check?.error?html`<small>${check.error}</small>`:''}</div><div class="tc-ut-readers" role="cell">${mark(p.provider)}${names[p.provider]}</div><div class="tc-ut-act" role="cell"><button class="tc-btn tc-btn--sm" type="button" data-cmd="plugins.update" data-id="${p.id}"${off(checking)}>${t('Review update…')}</button></div></div>`;
    })}</div><p class="tc-ut-note">${icon('info')}${t('Updates are manual. Review changed files, hooks and native permissions before applying. Existing sessions keep their loaded plugins.')}</p>`;
    const actions=()=>html`<button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="plugins.add">${icon('download')}${t('Install from source')}</button>`;
    const content=()=>{
      const visible=displayed(),rows=filtered(),problems=visibleRows().filter(attention),tracked=visibleRows().filter(p=>p.owned),hidden=hideBundled?physical().filter(bundled).length:0;
      const filters=css=>html`<div class="${css}" role="group" aria-label="${t('Show plugins')}">${[['all',t('All'),visible.length],...(tracked.length?[['updates',t('Updates'),tracked.length]]:[]),...(problems.length?[['attention',t('Needs attention'),problems.length]]:[])].map(([id,label,count])=>html`<button class="${css==='tc-lh-filters'?'tc-lh-filter':'tc-chip-btn'}" type="button" data-cmd="plugins.show" data-id="${id}" aria-pressed="${String(section===id&&!provider)}">${label}<span class="tc-tab-count">${count}</span></button>`)}</div>`;
      return html`<div id="plugin-library" class="tc-skills-library"><div class="tc-sk-toolbar"><label class="tc-sk-search">${icon('search')}<input class="tc-input" type="search" id="plugin-search" data-key="plugin-search" value="${query}" aria-label="${t('Search plugins')}" placeholder="${visible.length ? T3SkillModel.ungrouped(visible.length, tn(visible.length, 'Search {count} plugin', 'Search {count} plugins')) : t('Search plugins')}"></label><button class="tc-btn tc-btn--ghost tc-btn--icon tc-sk-phone-view" type="button" data-cmd="plugins.view-menu" aria-label="${t('View options')}">${icon('sliders-horizontal')}</button><div class="tc-sk-desktop-filters"><button class="tc-btn tc-btn--sm" type="button" data-cmd="plugins.filter" aria-haspopup="menu">${t('Available to')} <span class="tc-btn-value">${provider?names[provider]:t('Any agent')}</span>${icon('chevron-down','tc-chev')}</button></div><span class="tc-spacer"></span><div class="tc-sk-desktop-actions">${actions()}</div></div><div class="tc-chipbar tc-sk-agent-chips" aria-label="${t('Filter plugins')}">${filters('tc-plugin-chip-filters')}${columns().map(id=>html`<button class="tc-chip-btn" type="button" data-cmd="plugins.agent" data-provider="${id}" aria-pressed="${String(provider===id)}">${mark(id)}${names[id]}<span class="tc-tab-count">${visibleRows().filter(p=>p.provider===id).length}</span></button>`)}</div>${error?html`<p class="tc-notice tc-notice--danger" role="alert">${t('Couldn’t read plugins. {error}', { error })}</p>`:''}<div class="tc-group tc-sk-card"><div class="tc-lh">${filters('tc-lh-filters')}<span class="tc-spacer"></span>${section==='updates'?html`<button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-cmd="plugins.check-updates"${off(checking)}>${icon('refresh-cw')}${checking?t('Checking…'):t('Check for updates')}</button>`:html`<div class="tc-seg tc-seg--sm tc-sk-layout" role="group" aria-label="${t('Layout')}">${['table','cards'].map(layout=>html`<button type="button" data-cmd="plugins.layout" data-id="${layout}" aria-pressed="${String(cardView===(layout==='cards'))}">${layout==='table'?t('Table'):t('Cards')}</button>`)}</div><div class="tc-lh-view"><button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-cmd="plugins.view-menu" aria-haspopup="menu">${icon('sliders-horizontal','tc-icon--sm')}${t('View')}</button></div>`}</div>${loading&&!data?html`<div class="tc-empty" role="status">${t('Reading plugin inventories…')}</div>`:!rows.length?html`<div class="tc-empty"><span class="tc-empty-icon">${icon('puzzle')}</span><span class="tc-empty-title">${query||provider||section!=='all'?t('No plugins match these filters'):hidden?t('No plugins to show'):t('No plugins found')}</span><span class="tc-empty-desc">${hidden&&!visibleRows().length?t('Bundled and curated plugins are hidden. Show them below or install from a source.'):physical().length?t('Try another search or clear the library filters.'):t('Install a complete plugin from its repository. Choose its agent before reviewing changes.')}</span>${physical().length?html`<button class="tc-btn" type="button" data-cmd="plugins.clear">${t('Clear filters')}</button>`:actions()}</div>`:section==='updates'?updates(rows):html`${cardView?cards(rows):table(rows)}${phones(rows)}`}${hidden?html`<div class="tc-mx-hidden">${icon('eye-off')}<span>${T3SkillModel.ungrouped(hidden, tn(hidden, '{count} bundled or curated plugin hidden', '{count} bundled or curated plugins hidden'))}</span><span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-cmd="plugins.bundled">${tc('button', 'Show')}</button></div>`:''}<div class="tc-sk-library-foot"><span>${icon('info','tc-icon--sm')}${t('Found on disk does not mean loaded. Changes apply when an agent loads or reloads plugins.')}</span><span class="tc-sk-scan-time">${loading?t('Scanning…'):scannedAt?t('Scanned {time}', { time: T3Model.relTime(scannedAt,Date.now()) }):''}</span><button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-cmd="plugins.refresh"${off(loading)}>${icon('refresh-cw')}${loading?t('Scanning'):t('Rescan')}</button></div></div>${data?html`<details class="tc-plugin-coverage"><summary>${t('Inventory coverage and agent support')}</summary><p class="tc-hint">${data.installNote||t('Each agent uses its own plugin format. Unsupported installation paths stay read-only.')}</p>${data.providers.filter(p=>!provider||p.id===provider).map(p=>html`<div><strong>${p.name}</strong><span class="tc-hint"> · ${coverageLabel(p.coverage)}</span><p class="tc-hint">${p.installReason||p.unsupportedReason||''}</p>${p.warnings?.length?html`<ul>${p.warnings.map(w=>html`<li class="tc-hint">${w}</li>`)}</ul>`:''}</div>`)}${(data.warnings||[]).map(w=>html`<p class="tc-hint">${w}</p>`)}</details>`:''}<div class="tc-sk-phone-actions">${actions()}</div></div>`;
    };
    const find=id=>physical().find(p=>p.id===id);
    const inspect=(id,agent=null)=>{
      const grouped=displayed().find(p=>p.id===id),locations=(grouped?.installations||[find(id)]).filter(p=>p&&(!agent||p.provider===agent));
      if(locations.length===1){open(locations[0]);return;}
      if(!locations.length||!close())return;
      const view={pending:false,layer:null};active=view;
      view.layer=Kit.open({kind:'sheet',panel:{class:'tc-sheet tc-sheet--inset tc-plugin-sheet',role:'dialog','aria-modal':'true','aria-label':t('Choose plugin installation')},backdrop:'ignore',onEscape:close,onClose:()=>{if(active===view)active=null;},render:()=>html`<div class="tc-sheet-head"><h2 class="tc-sheet-title">${t('Choose an installation')}</h2><span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--icon" type="button" data-plugin-location-close aria-label="${t('Close installation choices')}">${icon('x')}</button></div><div class="tc-sheet-body"><p class="tc-hint">${t('Each location keeps its own version and agent permissions.')}</p><div class="tc-list">${locations.map(p=>html`<button class="tc-row tc-plugin-location" type="button" data-plugin-location="${p.id}">${mark(p.provider)}<span class="tc-row-main"><strong>${p.name} · ${names[p.provider]}</strong><span class="tc-status">${p.version||t('Local package')} · ${badge(p)}</span><code class="tc-hint">${p.path||p.nativeId}</code></span>${icon('chevron-right')}</button>`)}</div></div>`});
      view.layer.panel.addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;if(b.hasAttribute('data-plugin-location-close'))close();else if(b.hasAttribute('data-plugin-location')){const row=find(b.getAttribute('data-plugin-location'));if(row)open(row);}});
    };
    const viewMenu=el=>Kit.menu(el,{label:t('Plugin view options'),head:{title:t('Agent columns')},items:[
      {label:t('Installed agents'),description:t('Agents detected here or with plugins on disk.'),radio:true,checked:!showAll,run:()=>{showAll=false;remember('columns','installed');paint();}},
      {label:t('All agents'),description:t('Show every agent, including those without verified install support.'),radio:true,checked:showAll,run:()=>{showAll=true;remember('columns','all');paint();}},
      {sep:true},{label:t('Show bundled and curated plugins'),description:t('Includes {agent} curated marketplace packages, even ones installed separately. {product}-installed plugins stay visible.', { agent: 'Codex', product: 'Setup' }),checkbox:true,checked:!hideBundled,run:toggleBundled},
      {sep:true},{label:t('Unified view · one row per plugin name'),description:t('Keep each agent’s locations and permissions separate.'),checkbox:true,checked:unified,run:()=>{unified=!unified;remember('unified',unified);paint();}},
      ...(Kit.isPhone()?[{sep:true},...Object.entries(names).map(([id,name])=>({label:name,radio:true,checked:provider===id,run:()=>{provider=provider===id?'':id;paint();}}))]:[])
    ],footer:t('Remembered in this browser.')});
    return {content,openNative:async(agent,nativeId)=>{if(!data)await load();const row=physical().find(p=>p.provider===agent&&p.nativeId===nativeId);if(row)open(row);else Kit.toast(t('This plugin is outside the inspected inventory'),{detail:t('Refresh Plugins or review it in its native agent.')});},activate:()=>{if(!started)void load();},refresh:load,add:()=>install(),open:inspect,locations:inspect,update:id=>{const row=find(id);if(row)open(row,'update');},state:id=>{const row=find(id);if(row?.capabilities?.state!==false&&row?.owned&&typeof row.enabled==='boolean')open(row,'state');},copy:(id,target)=>{const row=find(id);if(row?.source)install({source:row.source,provider:target});},search:value=>{query=value;paint();},filter:el=>Kit.menu(el,{label:t('Filter plugins by agent'),items:[{label:t('Any agent'),run:()=>{provider='';paint();}},...Object.entries(names).map(([id,name])=>({label:name,radio:true,checked:provider===id,run:()=>{provider=id;paint();}}))]}),show:id=>{section=id;provider='';paint();},agent:id=>{provider=provider===id?'':id;section='all';paint();},clear:()=>{provider=query='';section='all';hideBundled=false;remember('hide-bundled',false);paint();},layout:id=>{cardView=id==='cards';remember('view',id);paint();},group:id=>{collapsed.has(id)?collapsed.delete(id):collapsed.add(id);paint();},toggleBundled,viewMenu,checkUpdates,beforeNavigate:async()=>close(),count:()=>displayed().length};
  };
  return {create};
})();
