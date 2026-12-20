// One on-demand library. Polls cannot morph its owned subtree or rescan files.
const T3SkillsUI = (() => {
  'use strict';
  const { html, raw, icon } = Kit;
  const S = T3SkillModel, M = T3Model;
  const disabled = value => value ? raw(' disabled') : '';
  const mark = id => html`<span class="tc-tile tc-tile--mark tc-tile--xs" aria-hidden="true">${raw(T3C.agentMark(id))}</span>`;
  const create = ({ api, getStatus, render, readMarkdown, downloadMarkdown, viewPlugin }) => {
    const inventories = {}, errors = {}, epochs = {}, loading = new Set(), changing = new Map(), collapsed = new Map();
    let installed = [], reach = null, rows = [], started = false, scan = null, query = '', agent = '', showAll = false, view = 'all', markup = null, highlighted = new Set();
    const filterKey = 't3-console-hide-bundled-skills';
    const viewKey = 't3-console-skill-view';
    const unifiedKey = 't3-console-skill-unified';
    let hideBundled = false, checking = false, checkingSources = 0, hookData = null, hookRead = null, hookResponse = null, cardView = false, unified = false;
    try { hideBundled = localStorage.getItem(filterKey) === 'true'; showAll = localStorage.getItem('t3-console-skill-columns') === 'all'; cardView = localStorage.getItem(viewKey) === 'cards'; unified = localStorage.getItem(unifiedKey) === 'true'; } catch { /* this session only */ }
    const columns = () => S.providers.filter(provider => showAll || installed.includes(provider.id));
    const roots = () => S.rootsFor(inventories, reach);
    // Unified view merges same-named folders into one row; the Updates view
    // always stays physical because each installation tracks its own source.
    const visibleRows = () => hideBundled ? rows.filter(row => row.scope !== 'system') : rows;
    const displayRows = () => unified && view !== 'updates' ? S.unify(visibleRows()) : visibleRows();
    const library = () => ({ rows: displayRows(), physicalRows: rows, inventories, errors, roots: roots(), installed, agents: columns().map(provider => provider.id), home: reach?.home || getStatus()?.paths?.volume,
      unified,
      install: options => importer.open(options), viewPlugin, reviewHooks: pluginId => hooks.open(pluginId), reviewUpdate: reviewSource,
      checkOne: key => checkUpdates([key]), checking: key => checking && (!checkKeys || checkKeys.has(key)), hooksReady: Boolean(hookData), hookSummary: S.hooksSummary(hookData?.hooks) });
    let checkKeys = null;
    // Native hook inventory is deliberately outside /status polling. A sheet shares
    // this read, including an in-flight first read; mutations return fresh revisions.
    const loadHooks = (force = false) => {
      if (hookRead) return hookRead;
      if (hookResponse && !force) return Promise.resolve(hookResponse);
      hookRead = api('/context/skills/hooks').then(response => {
        hookResponse = response; hookData = response.ok ? response.data : null; paint(); return response;
      }).finally(() => { hookRead = null; });
      return hookRead;
    };
    const hooks = T3SkillHooks.create({ api, getInventory: loadHooks, getLibrary: () => library(),
      onChange: data => { hookData = data; hookResponse = { ok: true, data }; paint(); },
      onClose: () => { if (installed.includes('codex')) void loadHooks(true); } });
    const updater = T3SkillUpdate.create({ api, getLibrary: library, downloadMarkdown, refresh: () => loadAll(true), home: () => library().home, showInLibrary: key => {
      highlighted = new Set([key]); query = agent = ''; view = 'all'; paint();
      const field = document.getElementById('skill-search'); if (field) field.value = '';
      requestAnimationFrame(() => [...document.querySelectorAll('.tc-mx-row[data-highlight], .tc-prow[data-highlight], .tc-skill-card[data-highlight]')].find(element => element.getClientRects().length)?.scrollIntoView({ block: 'center', behavior: 'auto' }));
    } });
    const inspector = T3SkillInspector.create({ api, getLibrary: library, getStatus, availability: (...args) => availability(...args), refresh: () => loadAll(true), readMarkdown, downloadMarkdown });
    const importer = T3SkillImport.create({ api, getLibrary: library, refresh: () => loadAll(true), showInLibrary: names => {
      highlighted = new Set(names); query = ''; agent = ''; view = 'all'; paint();
      const field = document.getElementById('skill-search'); if (field) field.value = '';
      requestAnimationFrame(() => [...document.querySelectorAll('.tc-mx-row[data-highlight], .tc-prow[data-highlight], .tc-skill-card[data-highlight]')]
        .find(element => element.getClientRects().length)?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }));
    } });
    const rebuild = () => {
      const current = Object.fromEntries(columns().filter(provider => inventories[provider.id]).map(provider => [provider.id, inventories[provider.id]]));
      rows = S.join(current, reach);
    };
    const paint = () => {
      markup = body(); render();
      const mount = document.getElementById('skill-library'); if (mount) Kit.patch(mount, markup);
      inspector.repaint(); importer.repaint?.();
    };
    const loadProvider = async (id, refresh = false) => {
      if (changing.has(id)) return;
      const epoch = (epochs[id] || 0) + 1; epochs[id] = epoch;
      loading.add(id); delete errors[id]; paint();
      const response = await api('/context/skills?provider=' + encodeURIComponent(id) + (refresh ? '&refresh=1' : ''));
      if (epochs[id] !== epoch) return;
      loading.delete(id);
      if (response.ok) { inventories[id] = response.data; delete errors[id]; }
      else errors[id] = response.error;
      rebuild(); paint();
    };
    const loadAll = (refresh = false) => {
      if (scan) return scan;
      installed = S.providers.filter(provider => getStatus()?.harnesses?.some(row => row.id === provider.id && row.installed)).map(provider => provider.id);
      started = true;
      const ids = showAll ? S.providers.map(provider => provider.id) : installed;
      scan = Promise.allSettled([
        ...ids.map(id => loadProvider(id, refresh)),
        api('/context/skills/reach' + (refresh ? '?refresh=1' : '')).then(response => { if (response.ok) reach = response.data; rebuild(); paint(); }),
      ]).finally(() => { scan = null; paint(); if (installed.includes('codex') && !hookResponse) void loadHooks(); Kit.announce(t('Scanned {skills} across {agents}', { skills: S.ungrouped(rows.length, tn(rows.length, '{count} skill', '{count} skills')), agents: tn(installed.length, '{count} agent', '{count} agents') })); });
      return scan;
    };
    const availability = (skill, provider, full = false) => {
      const row = skill.byProvider[provider], state = S.state(row), busy = changing.has(provider), pending = changing.get(provider) === row?.id;
      const vars = { agent: S.nameOf(provider), skill: skill.name, status: state.label };
      const label = provider === 'claude' ? t('{agent} visibility for {skill}: {status}', vars)
        : provider === 'opencode' ? t('{agent} permission for {skill}: {status}', vars)
          : t('{agent} availability for {skill}: {status}', vars);
      const key = 'skill-cell-' + provider + '-' + (row?.id || encodeURIComponent(skill.key)) + (full ? '-inspector' : '-table');
      if (errors[provider]) return html`<span class="tc-cell tc-cell--none" title="${errors[provider]}" aria-label="${t('{agent} unavailable: {error}', { agent: S.nameOf(provider), error: errors[provider] })}">—</span>`;
      if (skill.unified) {
        const copies = skill.installations.filter(copy => copy.byProvider[provider]);
        const count = copies.filter(copy => S.available(copy.byProvider[provider])).length;
        const summary = t('Available in {available} of {total} locations. Choose a location to view or change its setting.', { available: T3I18n.number(count, { useGrouping: false }), total: T3I18n.number(copies.length, { useGrouping: false }) });
        return html`<button class="tc-cell" type="button" data-key="${key}" data-cmd="skills.view" data-id="${skill.key}" data-tone="${count ? '' : 'muted'}" title="${summary}" aria-label="${t('{agent} availability for {skill}: {summary}', { agent: S.nameOf(provider), skill: skill.name, summary })}">${count ? t('Available') : copies.length ? t('Unavailable') : t('Not found')}${icon('chevron-right')}</button>`;
      }
      if (!row) return html`<button class="tc-cell tc-cell--none" type="button" data-cmd="skills.copy" data-id="${skill.key}" data-provider="${provider}" aria-label="${t('Copy {skill} to {agent}', { skill: skill.name, agent: S.nameOf(provider) })}"><span class="tc-cell-dash" aria-hidden="true">—</span><span class="tc-cell-add">${icon('plus')}${tc('button', 'Add')}</span></button>`;
      if (pending) return html`<span class="tc-cell" role="status"><span class="tc-spinner" aria-hidden="true"></span><span class="tc-sr">${t('Saving {setting}', { setting: label })}</span></span>`;
      if (state.kind === 'policy') return full ? html`<select class="tc-select tc-select--sm" data-key="${key}" data-skill-policy="${row.id}" data-skill-provider="${provider}" aria-label="${label}"${disabled(busy)}>${row.stateOptions.map(option => html`<option value="${option.value}"${option.value === row.state ? raw(' selected') : ''}>${option.label}</option>`)}</select>`
        : html`<button class="tc-cell" data-tone="${state.muted ? 'muted' : ''}" data-key="${key}" type="button" data-cmd="skills.policy" data-provider="${provider}" data-id="${row.id}" aria-label="${label}" aria-haspopup="menu"${disabled(busy)}>${state.label}${icon('chevron-down')}</button>`;
      if (state.kind === 'switch') return html`<span class="tc-cell tc-cell--switch"><button class="tc-switch tc-switch--sm" role="switch" type="button" data-key="${key}" aria-checked="${String(row.state === 'enabled')}" aria-label="${label}" data-cmd="skills.state" data-id="${row.id}" data-provider="${provider}"${disabled(busy)}></button><span class="tc-small tc-muted">${state.label}</span></span>`;
      if (state.kind === 'error') return html`<span class="tc-cell tc-warning" title="${state.reason}">${state.label}</span>`;
      if (state.kind === 'locked') return html`<span class="tc-cell tc-cell--locked" title="${state.reason || t('Managed through its source')}">${state.label}${icon('lock')}</span>`;
      const reason = t('In a folder {agent} reads. {agent} doesn’t report which skills it loads.', { agent: S.nameOf(provider) });
      return html`<span class="tc-cell tc-cell--found" tabindex="0" title="${reason}" aria-describedby="${key}-explanation"><span>${tc('status', 'Found')}</span></span><span class="tc-sr" id="${key}-explanation">${reason}</span>`;
    };
    const setState = async (id, provider, value) => {
      const row = inventories[provider]?.skills.find(row => row.id === id);
      if (!row || changing.has(provider) || !row.canSetState && !row.canToggle) return;
      if (row.canSetState && (!row.stateOptions.some(option => option.value === value) || value === row.state)) return;
      const focusedKey = document.activeElement?.getAttribute('data-key');
      changing.set(provider, id); epochs[provider] = (epochs[provider] || 0) + 1; loading.delete(provider); paint();
      const enabled = row.canToggle ? row.state !== 'enabled' : undefined;
      const response = await api('/context/skills/state', { body: { provider, id, stateRevision: row.stateRevision, enabled, state: value } });
      changing.delete(provider);
      if (response.ok) {
        inventories[provider] = response.data.inventory; delete errors[provider]; rebuild(); paint();
        // A placement move also changes discovery for compatibility readers.
        if (row.stateAuthority === 'placement') await loadAll(true);
        Kit.toast(t('Saved {agent} setting', { agent: S.nameOf(provider) })); Kit.announce(t('Saved {agent}’s skill setting', { agent: S.nameOf(provider) }));
      }
      else { Kit.toast(t('Couldn’t change {agent}’s setting for {skill}', { agent: S.nameOf(provider), skill: row.name }), { tone: 'danger', detail: response.error }); await loadProvider(provider, true); }
      if (focusedKey && (document.activeElement === document.body || document.activeElement?.classList.contains('tc-skill-inspector'))) document.querySelector('[data-key="' + CSS.escape(focusedKey) + '"]')?.focus({ preventScroll: true });
    };
    const policyMenu = (id, provider, trigger) => {
      const row = inventories[provider]?.skills.find(row => row.id === id);
      if (!row?.canSetState || changing.has(provider)) return;
      const explanations = provider === 'claude'
        ? { on: t('{agent} sees its name and description. You can run {command}.', { agent: 'Claude', command: '/' + row.name }), 'name-only': t('{agent} sees its name without the description, which saves context.', { agent: 'Claude' }), 'user-invocable-only': t('Hidden from {agent}. You can still run {command}.', { agent: 'Claude', command: '/' + row.name }), off: t('Hidden from {agent} and from the {command} menu.', { agent: 'Claude', command: '/' }) }
        : { on: t('Available for the agent to discover and use.'), enabled: t('Available for the agent to discover and use.'), 'user-invocable-only': t('Available when you invoke it explicitly.'), off: t('Excluded by your saved skill settings.'), disabled: t('Excluded by your saved skill settings.'), allow: t('The agent can use this skill.'), ask: t('The agent asks before using this skill.'), deny: t('The agent cannot use this skill.') };
      Kit.menu(trigger, { label: t('{agent} skill setting', { agent: S.nameOf(provider) }), head: { title: provider === 'claude' ? t('{agent} · visibility', { agent: S.nameOf(provider) })
          : provider === 'opencode' ? t('{agent} · permission', { agent: S.nameOf(provider) }) : t('{agent} · availability', { agent: S.nameOf(provider) }) },
        items: row.stateOptions.map(option => ({ label: option.label, description: explanations[option.value], radio: true, checked: option.value === row.state, run: () => setState(id, provider, option.value) })),
        footer: html`${row.statePath ? th('Saved in {path}. Applies to new sessions.', { path: html`<code>${S.displayPath(row.statePath, library().home)}</code>` }) : t('Applies to new sessions.')}${row.effectiveStateText ? html`<br>${row.effectiveStateText}` : ''}` });
    };
    const findRow = key => displayRows().find(row => row.key === key) || rows.find(row => row.key === key);
    const expandKeys = keys => {
      if (!keys) return null;
      const expanded = new Set();
      for (const key of keys) {
        if (typeof key === 'string' && key.startsWith('unified:')) {
          const unifiedRow = S.unify(rows).find(row => row.key === key);
          for (const installation of unifiedRow?.installations || []) expanded.add(installation.key);
        } else expanded.add(key);
      }
      return [...expanded];
    };
    const checkUpdates = async (keys = null) => {
      if (checking || scan || loading.size) return;
      const physicalKeys = expandKeys(keys);
      const tracked = rows.filter(row => row.origin && !errors[row.provider] && (!physicalKeys || physicalKeys.includes(row.key))).map(row => ({ key: row.key, provider: row.provider, id: row.byProvider[row.provider].id, origin: row.origin,
        epoch: epochs[row.provider], inventory: inventories[row.provider] }));
      if (!tracked.length) return;
      checking = true; checkKeys = physicalKeys ? new Set([...physicalKeys, ...(keys || [])]) : null; checkingSources = new Set(tracked.map(skill => skill.origin.source)).size; paint();
      try {
        for (const source of new Set(tracked.map(skill => skill.origin.source))) {
          const batch = tracked.filter(skill => skill.origin.source === source && epochs[skill.provider] === skill.epoch && inventories[skill.provider] === skill.inventory);
          if (!batch.length) continue;
          const response = await api('/context/skills/check-update', { body: { skills: batch.map(({ provider, id }) => ({ provider, id })) } });
          for (const skill of batch) {
            if (epochs[skill.provider] !== skill.epoch || inventories[skill.provider] !== skill.inventory) continue;
            const result = response.ok ? response.data.results?.find(row => row.provider === skill.provider && row.id === skill.id) : response;
            const update = result?.ok ? result.update : { ...skill.origin, checkedAt: Date.now(), status: 'error', error: result?.error || t('Could not check this installation. Refresh and try again.') };
            for (const data of Object.values(inventories)) for (const row of data.skills || []) {
              if ((row.resolvedPath || row.path) === skill.key && row.origin?.fingerprint === skill.origin.fingerprint && row.origin.source === skill.origin.source) row.update = update;
            }
            rebuild(); paint();
          }
        }
      } finally { checking = false; checkKeys = null; paint(); }
    };
    const updateBadge = (skill, phone = false) => skill.update?.status === 'available' ? html`<button class="tc-upd" type="button" data-key="update-${skill.key}" data-cmd="skills.update" data-id="${skill.key}" aria-label="${t('Review the update for {skill}', { skill: skill.name })}" title="${t('From {source}. Review the changes before updating.', { source: skill.origin.source })}">${icon('arrow-up')}${t('Update available')}</button>`
      : skill.update?.status === 'error' ? html`<span class="tc-tagline tc-tagline--src" data-tone="warn" title="${skill.update.error}">${icon('triangle-alert')}${phone ? t('Check failed') : html`<code>${skill.origin.source}</code>`}<span class="tc-sr">${t('Update check failed: {error}', { error: skill.update.error })}</span></span>` : '';
    function reviewSource(skill, queue) {
      if (!skill) return;
      if (skill.unified) {
        const installation = skill.installations.find(row => row.key === skill.sourceKey);
        if (!installation) return;
        const physicalQueue = (queue || []).flatMap(key => {
          if (typeof key === 'string' && key.startsWith('unified:')) {
            const unifiedRow = S.unify(rows).find(row => row.key === key);
            return (unifiedRow?.installations || []).filter(row => row.origin).map(row => row.key);
          }
          return [key];
        });
        return updater.open(installation.provider, installation.byProvider[installation.provider].id, { queue: physicalQueue });
      }
      if (skill.origin) updater.open(skill.provider, skill.byProvider[skill.provider].id, { queue });
    }
    const skillBadges = skill => html`${updateBadge(skill)}${skill.packageManaged ? html`<span class="tc-tagline">${icon('lock')}${skill.packageSource ? th('Package {source}', { source: html`<code>${skill.packageSource}</code>` }) : tc('noun', 'Package')}</span>` : !Object.values(skill.byProvider).some(row => row.canEdit) ? html`<span class="tc-tagline">${icon('lock')}${t('Read-only')}</span>` : ''}${skill.metadataError ? html`<span class="tc-badge tc-badge--warn" title="${skill.metadataError}">${t('Check metadata')}</span>` : ''}`;
    const readersLabel = root => {
      const readers = (root.readers || []).filter(id => installed.includes(id));
      const others = readers.filter(id => id !== root.owner);
      return root.owner && others.length ? t('Also read by {agents}', { agents: S.listOf(others.map(S.nameOf)) }) : t('Read by {agents}', { agents: S.listOf(readers.map(S.nameOf)) });
    };
    const actions = () => html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="skills.add">${icon('plus')}${t('New skill')}</button><button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="skills.import">${icon('download')}${t('Install from source…')}</button>`;
    const agentMenu = trigger => Kit.menu(trigger, { label: t('Available to'), items: [{ label: t('Any agent'), radio: true, checked: !agent, run: () => { agent = ''; paint(); } }, ...columns().map(provider => ({ label: provider.name, radio: true, checked: agent === provider.id, run: () => { agent = provider.id; paint(); } }))] });
    const groupClosed = group => collapsed.has(group.key) ? collapsed.get(group.key) : !query && view !== 'attention' && ['system', 'admin'].includes(group.root.scope);
    const attentionNotice = skill => {
      const problem = (skill.installations || [skill]).flatMap(copy => Object.values(copy.byProvider)).find(row => row.error || row.metadataError);
      return html`<div class="tc-notice tc-notice--warn tc-sk-skill-notice" role="status">${icon('triangle-alert')}<div class="tc-notice-body"><span class="tc-notice-title">${t('{skill} may not load', { skill: skill.name })}</span><span class="tc-notice-desc">${problem?.error || problem?.metadataError}</span></div>${Object.values(skill.byProvider).some(row => row.canEdit) ? html`<div class="tc-notice-actions"><button class="tc-btn tc-btn--sm" type="button" data-cmd="skills.edit" data-id="${skill.key}">${t('Fix in {file}', { file: 'SKILL.md' })}</button></div>` : ''}</div>`;
    };
    const pluginOf = group => group.rows.find(row => row.byProvider.codex?.pluginId)?.byProvider.codex.pluginId;
    const groupName = group => pluginOf(group) ? t('{agent} plugin · {plugin}', { agent: 'Codex', plugin: S.pluginName(pluginOf(group)) }) : group.label;
    const hookChip = group => {
      const plugin = S.hooksSummary(hookData?.hooks).plugins.find(plugin => plugin.id === pluginOf(group));
      if (!plugin?.hooks.length) return '';
      return html`<button class="${plugin.waiting.length ? 'tc-hookchip' : 'tc-btn tc-btn--ghost tc-btn--xs'}" type="button" data-cmd="skills.hooks" data-id="${plugin.id}" aria-label="${t('Review {plugin} plugin hooks', { plugin: S.pluginName(plugin.id) })}">${icon(plugin.waiting.length ? 'shield-alert' : 'shield-check')}${plugin.waiting.length ? S.ungrouped(plugin.waiting.length, tn(plugin.waiting.length, '{count} hook to review', '{count} hooks to review')) : S.ungrouped(plugin.hooks.length, tn(plugin.hooks.length, '{count} hook', '{count} hooks'))}</button>`;
    };
    // A folder's header, shared by the table and the cards: the folder, where
    // it lives, who reads it, and a way to copy it to agents that don't.
    // The unified group instead summarizes many folders sharing skill names.
    const unifiedFolders = rows => [...new Set(rows.flatMap(row => row.folders || []))];
    const unifiedReaders = rows => [...new Set(rows.flatMap(row => row.root?.readers || []))];
    const locationsText = skill => {
      const labels = skill.locationLabels || [];
      const copies = S.ungrouped(skill.installations.length, tn(skill.installations.length, '{count} copy', '{count} copies'));
      return labels.length ? t('{copies} · {folders}', { copies, folders: labels.join(', ') }) : copies;
    };
    const locationsLine = skill => skill.unified ? html`<p class="tc-mx-desc" title="${(skill.folders || []).join(', ')}">${locationsText(skill)}</p>` : '';
    const groupHead = group => {
      if (group.key === 'unified') {
        const folders = unifiedFolders(group.rows), readers = unifiedReaders(group.rows).filter(id => installed.includes(id));
        return html`<button class="tc-mx-group-toggle" type="button" data-cmd="skills.group" data-id="${group.key}" aria-expanded="${String(!groupClosed(group))}">${icon(groupClosed(group) ? 'chevron-right' : 'chevron-down')}${t('All skills · unified by name')}</button><code title="${folders.join(', ')}">${S.ungrouped(folders.length, tn(folders.length, '{count} folder', '{count} folders'))}</code><span>·</span><span>${group.rows.length}</span><span>·</span><span class="tc-mx-readers" title="${readers.map(S.nameOf).join(', ')}">${t('Read by {agents}', { agents: S.listOf(readers.map(S.nameOf)) || t('no agent') })}</span><span class="tc-spacer"></span>${hookChip(group)}${groupClosed(group) ? html`<span class="tc-mx-collapsed-names" title="${group.rows.map(row => row.name).join(', ')}">${group.rows.map(row => row.name).join(', ')}</span>` : html`<button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-cmd="skills.unified-off">${t('Show folders')}</button>`}`;
      }
      return html`<button class="tc-mx-group-toggle" type="button" data-cmd="skills.group" data-id="${group.key}" aria-expanded="${String(!groupClosed(group))}">${icon(groupClosed(group) ? 'chevron-right' : 'chevron-down')}${groupName(group)}</button><code title="${group.root.path}">${S.displayPath(group.root.path, library().home)}</code><span>·</span><span>${group.rows.length}</span><span>·</span><span class="tc-mx-readers" title="${(group.root.readers || []).map(S.nameOf).join(', ')}">${readersLabel(group.root)}</span><span class="tc-spacer"></span>${hookChip(group)}${groupClosed(group) ? html`<span class="tc-mx-collapsed-names" title="${group.rows.map(row => row.name).join(', ')}">${group.rows.map(row => row.name).join(', ')}</span>` : !pluginOf(group) && installed.some(id => !(group.root.readers || []).includes(id)) ? html`<button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-cmd="skills.copy-group" data-id="${group.key}">${t('Copy to {agents}…', { agents: S.listOf(installed.filter(id => !(group.root.readers || []).includes(id)).map(S.nameOf)) })}</button>` : ''}`;
    };
    // The agents that can use a skill, and each agent that limits it.
    const access = skill => ({
      readers: installed.filter(id => !errors[id] && S.available(skill.byProvider[id])),
      exceptions: installed.filter(id => skill.byProvider[id] && ['off', 'deny', 'disabled', 'ask', 'name-only', 'user-invocable-only'].includes(skill.byProvider[id].state)).map(id => t('{status} in {agent}', { status: S.state(skill.byProvider[id]).label, agent: S.nameOf(id) })),
    });
    // Cards keep the table's folders, so same-named skills stay apart and
    // bundled skills stay collapsed. Each card says which agents can use the
    // skill and which limit it; the inspector has the rest. Unified cards
    // name every folder sharing the skill name.
    const withExceptions = (status, exceptions) => exceptions.length
      ? t('{availability} · {exceptions}', { availability: status, exceptions: S.listOf(exceptions, { type: 'unit' }) }) : status;
    const card = skill => {
      const { readers, exceptions } = access(skill);
      return html`<article class="tc-skill-card tc-group" role="listitem" data-key="skill-card-${skill.key}"${(highlighted.has(skill.name) || highlighted.has(skill.key)) ? raw(' data-highlight') : ''}>
        <button class="tc-skill-card-main" type="button" data-cmd="skills.view" data-id="${skill.key}">
          <span class="tc-skill-card-top"><span class="tc-skill-card-name">${skill.name}</span>${skill.update?.status === 'available' ? html`<span class="tc-upd">${icon('arrow-up')}${t('Update available')}</span>` : skill.attention ? html`<span class="tc-badge tc-badge--warn">${t('Needs attention')}</span>` : skill.update?.status === 'error' ? html`<span class="tc-tagline" data-tone="warn" title="${skill.update.error}">${icon('triangle-alert')}${t('Check failed')}<span class="tc-sr">${t('Update check failed: {error}', { error: skill.update.error })}</span></span>` : ''}</span>
          <span class="tc-skill-card-desc" title="${skill.description}">${skill.description || t('No description.')}</span>
          ${skill.unified ? html`<span class="tc-hint" title="${(skill.folders || []).join(', ')}">${locationsText(skill)}</span>` : ''}
          <span class="tc-skill-card-agents"><span class="tc-agent-stack" aria-hidden="true">${readers.map(mark)}</span><span>${withExceptions(readers.length ? tn(readers.length, '{count} agent can use it', '{count} agents can use it') : t('No agent can use it yet'), exceptions)}</span></span>
        </button>
      </article>`;
    };
    const cardGrid = filtered => html`<div class="tc-skill-cards">${S.groups(filtered).map(group => html`<section class="tc-skill-cards-group" data-key="card-group-${group.key}" aria-label="${groupName(group)}"><div class="tc-mx-group tc-skill-cards-head">${groupHead(group)}</div>${groupClosed(group) ? '' : html`<div class="tc-skill-grid" role="list" aria-label="${S.ungrouped(group.rows.length, tn(group.rows.length, '{count} skill', '{count} skills'))}">${group.rows.map(card)}</div>`}</section>`)}</div>`;
    const table = filtered => html`<div class="tc-mx-scroll tc-sk-matrix" tabindex="0" aria-label="${t('Skills by agent')}"><div class="tc-mx" role="table" aria-label="${t('Skills and agent settings')}" style="--mx-agent-count:${columns().length};${!showAll && installed.length < S.providers.length && columns().length ? '--mx-cols:minmax(var(--mx-name-width), 1fr) ' + Array(Math.max(0, columns().length - 1)).fill('var(--mx-agent-width)').join(' ') + ' calc(var(--mx-agent-width) + 2.375rem);--mx-more-space:2.375rem' : ''}">
      <div class="tc-mx-head" role="row"><div class="tc-mx-head-label" role="columnheader">${unified && view !== 'updates' ? t('Skill · unified by name') : tc('field', 'Skill')}</div>${columns().map((provider, index) => html`<div class="tc-mx-agent" role="columnheader"${!installed.includes(provider.id) ? html` data-uninstalled title="${t('Adding, editing and importing skills still work.')}"` : ''}><span class="tc-mx-agent-name">${mark(provider.id)}${provider.name}${errors[provider.id] ? html`<span class="tc-dot tc-dot--warn" title="${errors[provider.id]}" aria-label="${t('Couldn’t read {agent} skills', { agent: provider.name })}"></span>` : ''}</span><span class="tc-mx-agent-kind">${loading.has(provider.id) ? t('Reading…') : installed.includes(provider.id) ? provider.control : t('Not detected')}</span>${!showAll && installed.length < S.providers.length && index === columns().length - 1 ? html`<button class="tc-btn tc-btn--ghost tc-btn--xs tc-mx-more" type="button" data-cmd="skills.all-agents" aria-label="${t('Show {agents}, which aren’t detected here', { agents: S.listOf(S.providers.filter(provider => !installed.includes(provider.id)).map(provider => provider.name)) })}">+${S.providers.length - installed.length}</button>` : ''}</div>`)}</div>
      ${S.groups(filtered).map(group => html`<div role="rowgroup" data-key="skill-group-${group.key}"><div role="row"><div class="tc-mx-group" role="cell" aria-colspan="${columns().length + 1}">${groupHead(group)}</div></div>
        ${groupClosed(group) ? '' : group.rows.map(skill => html`<div class="tc-mx-row" role="row" data-key="skill-${skill.key}"${(highlighted.has(skill.name) || highlighted.has(skill.key)) ? raw(' data-highlight') : ''}><div class="tc-mx-skill" role="cell"><div class="tc-mx-skill-copy"><div class="tc-mx-name"><button class="tc-skill-name" type="button" data-key="skill-name-${skill.key}" data-cmd="skills.view" data-id="${skill.key}">${skill.name}</button>${skillBadges(skill)}</div><p class="tc-mx-desc" title="${skill.description}">${skill.description}</p>${locationsLine(skill)}</div><div class="tc-mx-actions"><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--xs" type="button" data-key="skill-menu-${skill.key}" data-cmd="skills.menu" data-id="${skill.key}" aria-label="${t('Actions for {skill}', { skill: skill.name })}">${icon('ellipsis')}</button></div></div>${columns().map(provider => html`<div class="tc-cellwrap" role="cell" data-key="cell-${provider.id}">${availability(skill, provider.id)}</div>`)}</div>`)}</div>`)}
    </div></div>`;
    const phoneList = filtered => html`<div class="tc-sk-phone-list">${S.groups(filtered).map(group => html`<div class="tc-plist" data-key="phone-group-${group.key}"><div class="tc-plist-group"><button class="tc-mx-group-toggle" type="button" data-cmd="skills.group" data-id="${group.key}" aria-expanded="${String(!groupClosed(group))}">${group.key === 'unified' ? t('All skills · unified by name') : groupName(group)}</button><span>· ${group.rows.length}</span><span class="tc-spacer"></span>${group.key === 'unified' ? html`<button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-cmd="skills.unified-off">${t('Show folders')}</button>` : hookChip(group) || html`<span>${S.ungrouped((group.root.readers || []).filter(id => installed.includes(id)).length, tn((group.root.readers || []).filter(id => installed.includes(id)).length, 'Read by {count} agent', 'Read by {count} agents'))}</span>`}</div>${groupClosed(group) ? '' : group.rows.map(skill => {
      const { readers, exceptions } = access(skill);
      return html`<div class="tc-prow tc-sk-phone-row" data-key="phone-skill-${skill.key}" data-cmd="skills.view" data-id="${skill.key}"${(highlighted.has(skill.name) || highlighted.has(skill.key)) ? raw(' data-highlight') : ''}><span class="tc-prow-name-line"><button class="tc-skill-name tc-prow-name" type="button" data-key="phone-skill-open-${skill.key}" data-cmd="skills.view" data-id="${skill.key}">${skill.name}</button>${updateBadge(skill, true)}</span><span class="tc-prow-desc">${skill.description}</span>${skill.unified ? html`<span class="tc-prow-desc" title="${(skill.folders || []).join(', ')}">${locationsText(skill)}</span>` : ''}<span class="tc-prow-agents"><span class="tc-agent-stack" aria-hidden="true">${readers.map(mark)}</span><span>${withExceptions(tn(readers.length, '{count} agent', '{count} agents'), exceptions)}</span></span>${icon('chevron-right')}</div>`;
    })}</div>`)}</div>`;
    const inventoryNotices = () => {
      const failed = new Map();
      for (const id of installed) if (errors[id]) failed.set(errors[id], [...(failed.get(errors[id]) || []), id]);
      const notice = (title, description, tone = 'warn') => html`<div class="tc-notice tc-notice--${tone} tc-sk-provider-notice" role="status">${icon(tone === 'warn' ? 'triangle-alert' : 'info')}<div class="tc-notice-body"><span class="tc-notice-title">${title}</span><span class="tc-notice-desc">${description}</span></div></div>`;
      return html`${[...failed].map(([error, ids]) => notice(ids.length === 1 ? t('{agent} skills are unavailable', { agent: S.nameOf(ids[0]) }) : t('{count} agents’ skills are unavailable', { count: T3I18n.number(ids.length, { useGrouping: false }) }),
        html`${ids.length > 1 ? html`${S.listOf(ids.map(S.nameOf))}<br>` : ''}${error}`))}
        ${columns().flatMap(provider => [
          ...[...(inventories[provider.id]?.nativeError ? [inventories[provider.id].nativeError] : []), ...(inventories[provider.id]?.warnings || [])].map(warning => notice(t('{agent} skills need a look', { agent: provider.name }), warning)),
        ])}`;
    };
    const show = value => { view = value; if (value === 'all' && Kit.isPhone()) agent = ''; paint(); };
    const filteredRows = () => S.filter(agent && errors[agent] ? [] : displayRows(), { query, agent, needsAttention: view === 'attention' });
    const hookNotice = () => {
      const summary = S.hooksSummary(hookData?.hooks), waiting = summary.waiting;
      if (!waiting.length) return '';
      const plugins = summary.plugins.filter(plugin => plugin.waiting.length);
      const events = [...new Set(waiting.map(hook => hook.eventName))].map((event, index) => S.hookTiming(event, index === 0));
      return html`<div class="tc-notice tc-notice--info tc-sk-hook-notice">${icon('shield-alert')}<div class="tc-notice-body"><span class="tc-notice-title">${S.ungrouped(waiting.length, tn(waiting.length, 'A {agent} plugin hook is waiting for review', '{count} {agent} plugin hooks are waiting for review', { agent: 'Codex' }))}</span><span class="tc-notice-desc">${plugins.length === 1 ? t('{plugin} runs commands when {events}. {agent} won’t run them until you trust them.', { plugin: plugins[0].name, events: S.listOf(events), agent: 'Codex' }) : t('{plugins} added commands that run automatically. {agent} won’t run them until you trust them.', { plugins: S.listOf(plugins.map(plugin => plugin.name)), agent: 'Codex' })}</span></div><div class="tc-notice-actions"><button class="tc-btn tc-btn--sm" type="button" data-cmd="skills.hooks">${t('Review hooks')}</button></div></div>`;
    };
    const listHeader = (visible, problems) => {
      const summary = S.updateSummary(visible), inUpdates = view === 'updates';
      return html`<div class="tc-lh"><div class="tc-lh-filters" role="group" aria-label="${tc('button', 'Show')}"><button class="tc-lh-filter" type="button" data-key="skills-all" data-cmd="skills.show" data-id="all" aria-pressed="${String(view === 'all')}">${t('All')} <span class="tc-tab-count">${visible.length}</span></button>${problems.length ? html`<button class="tc-lh-filter" type="button" data-cmd="skills.show" data-id="attention" aria-pressed="${String(view === 'attention')}"><span class="tc-dot tc-dot--warn"></span>${t('Needs attention')} <span class="tc-tab-count">${problems.length}</span></button>` : ''}${summary.tracked.length ? html`<button class="tc-lh-filter" type="button" data-key="skills-updates" data-cmd="skills.show" data-id="updates" data-tone="accent" aria-pressed="${String(inUpdates)}">${summary.available.length ? html`<span class="tc-dot"></span>` : ''}${t('Updates')}${summary.checkedAt ? html`<span class="tc-tab-count">${summary.available.length}</span>` : ''}</button>` : ''}</div><span class="tc-spacer"></span>
        ${summary.tracked.length ? html`<span class="tc-lh-status" role="status"${summary.checkedAt ? html` title="${t('{date}. Results last until the setup service restarts.', { date: M.absTime(summary.checkedAt) })}"` : ''}>${checking ? html`<span class="tc-spinner" aria-hidden="true"></span>${S.ungrouped(checkingSources, tn(checkingSources, 'Checking {count} repository…', 'Checking {count} repositories…'))}` : summary.checkedAt ? html`${icon('clock', 'tc-icon--sm')}${t('Checked {time}', { time: M.relTime(summary.checkedAt, Date.now()) })}` : S.ungrouped(summary.tracked.length, tn(summary.tracked.length, '{count} skill came from a repository', '{count} skills came from a repository'))}</span>${summary.checkedAt || !inUpdates ? html`<button class="tc-btn ${summary.checkedAt ? 'tc-btn--ghost ' : ''}tc-btn--xs" type="button" data-cmd="skills.check-updates"${disabled(checking || Boolean(scan) || loading.size > 0)}>${summary.checkedAt ? t('Check again') : t('Check for updates')}</button>` : ''}${inUpdates && summary.available.length ? html`<button class="tc-btn tc-btn--primary tc-btn--xs" type="button" data-cmd="skills.review-updates"${disabled(checking)}>${S.ungrouped(summary.available.length, tn(summary.available.length, 'Review {count} update', 'Review {count} updates'))}</button>` : ''}` : ''}
        ${!inUpdates ? html`<span class="tc-lh-sep"></span><div class="tc-seg tc-seg--sm tc-sk-layout" role="group" aria-label="${t('Layout')}"><button type="button" data-key="skills-layout-table" data-cmd="skills.layout" data-id="table" aria-pressed="${String(!cardView)}">${t('Table')}</button><button type="button" data-key="skills-layout-cards" data-cmd="skills.layout" data-id="cards" aria-pressed="${String(cardView)}">${t('Cards')}</button></div><div class="tc-lh-view"><button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-key="skills-view-menu" data-cmd="skills.view-menu" aria-haspopup="menu">${icon('sliders-horizontal', 'tc-icon--sm')}${t('View')}</button></div>` : ''}</div>`;
    };
    const updatesTable = filtered => {
      const tracked = filtered.filter(row => row.origin).sort(S.updateOrder), summary = S.updateSummary(rows);
      return html`<div class="tc-ut" role="table" aria-label="${t('Skill updates')}">${!summary.checkedAt ? html`<div class="tc-empty tc-ut-empty"><span class="tc-empty-icon">${icon('git-branch')}</span><span class="tc-empty-title">${S.ungrouped(summary.tracked.length, tn(summary.tracked.length, 'Check {count} skill for updates', 'Check {count} skills for updates'))}</span><span class="tc-empty-desc">${t('These skills remember the repository they were installed from. Checking downloads each repository once and compares the files. Nothing changes until you review an update.')}</span><button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="skills.check-updates"${disabled(checking || Boolean(scan) || loading.size > 0)}>${checking ? html`<span class="tc-spinner" aria-hidden="true"></span>${t('Checking…')}` : html`${icon('refresh-cw')}${t('Check for updates')}`}</button></div>` : !tracked.length ? html`<div class="tc-empty tc-ut-empty"><span class="tc-empty-title">${t('No tracked skills match these filters')}</span><span class="tc-empty-desc">${t('Try another search or clear the library filters.')}</span><button class="tc-btn tc-btn--sm" type="button" data-cmd="skills.clear">${t('Clear filters')}</button></div>` : html`<div class="tc-ut-head" role="row">${[['skill', tc('field', 'Skill')], ['repository', t('Repository')], ['status', tc('field', 'Status')], ['readers', t('Read by')], ['actions', tc('column', 'Actions')]].map(([id, label]) => html`<span role="columnheader"${id === 'actions' ? raw(' class="tc-sr"') : ''}>${label}</span>`)}</div>${tracked.map(skill => {
        const update = skill.update, state = update?.status, readers = installed.filter(id => skill.byProvider[id]), checkingOne = checking && (!checkKeys || checkKeys.has(skill.key));
        return html`<div class="tc-ut-row" role="row" data-key="update-row-${skill.key}" data-tone="${state === 'error' ? 'warn' : ''}"><div class="tc-ut-skill" role="cell"><button class="tc-skill-name" type="button" data-cmd="skills.view" data-id="${skill.key}">${skill.name}</button><code title="${S.directory(skill.path)}">${S.displayPath(S.directory(skill.path), library().home)}</code></div><div class="tc-ut-src" role="cell"><code title="${skill.origin.source}">${skill.origin.source}</code>${update ? html`<small>${icon('git-branch', 'tc-icon--sm')}${update.ref || t('default branch')}</small>` : ''}</div><div class="tc-ut-status" role="cell" data-tone="${state === 'available' ? 'accent' : state === 'error' ? 'warn' : 'idle'}"><strong>${checkingOne ? html`<span class="tc-spinner" aria-hidden="true"></span>${t('Checking…')}` : state === 'available' ? html`<span class="tc-dot"></span>${t('Update available')}` : state === 'error' ? html`${icon('triangle-alert')}${t('Couldn’t check')}` : state === 'current' ? html`${icon('check')}${t('Up to date')}` : t('Not checked yet')}</strong>${update?.checkedAt ? html`<small title="${M.absTime(update.checkedAt)}">${state === 'error' ? t('Tried {time}', { time: M.relTime(update.checkedAt, Date.now()) }) : t('Checked {time}', { time: M.relTime(update.checkedAt, Date.now()) })}</small>` : ''}</div><div class="tc-ut-readers" role="cell" title="${S.listOf(readers.map(S.nameOf))}"><span class="tc-agent-stack" aria-hidden="true">${readers.map(mark)}</span>${readers.length}</div><div class="tc-ut-act" role="cell"><button class="tc-btn ${state === 'available' ? '' : 'tc-btn--ghost '}tc-btn--sm" type="button" data-cmd="${state === 'error' ? 'skills.check-one' : 'skills.update'}" data-id="${skill.key}" aria-label="${state === 'error' ? t('Retry update check for {skill}', { skill: skill.name }) : state === 'available' ? t('Review the update for {skill}', { skill: skill.name }) : t('Review source for {skill}', { skill: skill.name })}"${disabled(checkingOne)}>${state === 'error' ? icon('refresh-cw') : ''}${state === 'available' ? t('Review update…') : state === 'error' ? tc('button', 'Retry') : t('Review source')}</button></div>${state === 'error' ? html`<div class="tc-ut-err" role="cell" aria-colspan="5">${icon('triangle-alert')}<span>${t('{error} Check the repository address and access, then retry.', { error: update.error })}</span></div>` : ''}</div>`;
      })}`}</div><div class="tc-ut-note">${icon('info')}<span>${t('Only skills installed from a repository can be checked. Copies and skills you wrote here aren’t tracked: reinstall one from its repository to track it. Local edits never count as an update.')}</span></div>`;
    };
    const phoneSummary = (visible, problems) => {
      const summary = S.updateSummary(visible), hooks = S.hooksSummary(hookData?.hooks), waiting = hooks.waiting.length;
      return html`<div class="tc-plist tc-pnotes tc-sk-phone-summary">${summary.available.length ? html`<button class="tc-pnote" type="button" data-icon="accent" data-cmd="skills.show" data-id="updates">${icon('arrow-up')}<span><strong>${S.ungrouped(summary.available.length, tn(summary.available.length, '{count} skill update', '{count} skill updates'))}</strong><small>${S.listOf(summary.available.map(row => row.name))}</small></span>${icon('chevron-right')}</button>` : ''}${waiting ? html`<button class="tc-pnote" type="button" data-icon="warn" data-cmd="skills.hooks">${icon('shield-alert')}<span><strong>${S.ungrouped(waiting, tn(waiting, '{count} plugin hook to review', '{count} plugin hooks to review'))}</strong><small>${t('{plugins} won’t run them until you do', { plugins: S.listOf(hooks.plugins.filter(plugin => plugin.waiting.length).map(plugin => plugin.name)) })}</small></span>${icon('chevron-right')}</button>` : ''}${problems.length ? html`<button class="tc-pnote" type="button" data-icon="warn" data-cmd="${problems.length === 1 ? 'skills.view' : 'skills.show'}" data-id="${problems.length === 1 ? problems[0].key : 'attention'}">${icon('triangle-alert')}<span><strong>${problems.length === 1 ? t('{skill} may not load', { skill: problems[0].name }) : t('{count} skills need attention', { count: T3I18n.number(problems.length, { useGrouping: false }) })}</strong><small>${problems.length === 1 ? Object.values(problems[0].byProvider).find(row => row.metadataError || row.error)?.metadataError || t('Open the skill to review the problem.') : t('Review skills that may not load.')}</small></span>${icon('chevron-right')}</button>` : ''}</div>`;
    };
    const body = () => {
      const visible = displayRows(), physicalBundled = rows.filter(row => row.scope === 'system');
      const bundled = unified && view !== 'updates' ? S.unify(physicalBundled) : physicalBundled;
      const filtered = filteredRows(), problems = visible.filter(row => row.attention);
      const failed = installed.some(id => errors[id]), scanning = Boolean(scan) || loading.size > 0;
      const scannedAt = Math.min(...Object.values(inventories).map(inventory => inventory.scannedAt || Date.now()));
      return html`<div class="tc-sk-toolbar"><label class="tc-sk-search">${icon('search')}<input class="tc-input" type="search" id="skill-search" data-key="skill-search" value="${query}" placeholder="${visible.length ? t('Search {count} skills', { count: T3I18n.number(visible.length, { useGrouping: false }) }) : t('Search  skills')}" aria-label="${t('Search skills')}"><kbd class="tc-kbd">/</kbd></label><button class="tc-btn tc-btn--ghost tc-btn--icon tc-sk-phone-view" type="button" data-key="skills-phone-view" data-cmd="skills.view-menu" aria-haspopup="menu" aria-label="${t('View options')}">${icon('sliders-horizontal')}</button><div class="tc-sk-desktop-filters"><button class="tc-btn tc-btn--sm" type="button" data-cmd="skills.filter" aria-haspopup="menu">${t('Available to')} <span class="tc-btn-value">${agent ? S.nameOf(agent) : t('Any agent')}</span>${icon('chevron-down', 'tc-chev')}</button></div><span class="tc-spacer"></span><div class="tc-sk-desktop-actions">${actions()}</div></div>
        <div class="tc-chipbar tc-sk-agent-chips" aria-label="${t('Filter skills')}"><button class="tc-chip-btn" type="button" data-cmd="skills.show" data-id="all" aria-pressed="${String(view === 'all' && !agent)}">${t('All')} <span class="tc-tab-count">${visible.length}</span></button>${visible.some(row => row.origin) ? html`<button class="tc-chip-btn" type="button" data-cmd="skills.show" data-id="updates" aria-pressed="${String(view === 'updates')}">${S.updateSummary(visible).available.length ? html`<span class="tc-dot" data-accent></span>` : ''}${t('Updates')}${S.updateSummary(visible).checkedAt ? html`<span class="tc-tab-count">${S.updateSummary(visible).available.length}</span>` : ''}</button>` : ''}${problems.length ? html`<button class="tc-chip-btn" type="button" data-cmd="skills.show" data-id="attention" aria-pressed="${String(view === 'attention')}"><span class="tc-dot tc-dot--warn"></span>${t('Needs attention')} <span class="tc-tab-count">${problems.length}</span></button>` : ''}${columns().map(provider => html`<button class="tc-chip-btn" type="button" data-cmd="skills.agent" data-provider="${provider.id}" aria-pressed="${String(agent === provider.id)}">${mark(provider.id)}${provider.name}<span class="tc-tab-count">${visible.filter(row => !errors[provider.id] && S.available(row.byProvider[provider.id])).length}</span></button>`)}</div>
        ${phoneSummary(visible, problems)}<div class="tc-sk-notices">${problems.slice(0, 3).map(attentionNotice)}${problems.length > 3 ? html`<button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-cmd="skills.show" data-id="attention">${t('and {count} more', { count: T3I18n.number(problems.length - 3, { useGrouping: false }) })}</button>` : ''}${inventoryNotices()}${hookNotice()}</div>
        <div class="tc-group tc-sk-card" data-view="${view}"${checking ? raw(' data-checking') : ''}>${listHeader(visible, problems)}${view === 'updates' ? updatesTable(filtered) : !rows.length && scanning ? html`<div class="tc-sk-skeleton" role="status" aria-label="${t('Reading skill inventories')}">${[1, 2, 3, 4].map(i => html`<div class="tc-row"><span class="tc-skeleton"></span><span class="tc-hint">${i === 1 ? t('Reading skills across your agents…') : ''}</span></div>`)}</div>` : !filtered.length ? html`<div class="tc-empty tc-sk-empty"><span class="tc-empty-media"><span class="tc-empty-icon">${icon('sparkles')}</span></span><span class="tc-empty-title">${rows.length ? t('No skills match these filters') : failed ? t('Skills couldn’t be read') : t('No skills yet')}</span><span class="tc-empty-desc">${rows.length ? t('Try another search or clear the library filters.') : failed ? t('Some agent inventories are unavailable. Retry the scan to check for skills.') : t('Add one, or install some from a source.')}</span><div class="tc-sk-empty-actions">${rows.length ? html`<button class="tc-btn" type="button" data-cmd="skills.clear">${t('Clear filters')}</button>` : failed ? html`<button class="tc-btn" type="button" data-cmd="skills.refresh">${t('Retry scan')}</button>` : actions()}</div></div>` : html`${cardView ? cardGrid(filtered) : table(filtered)}${phoneList(filtered)}`}
        ${view !== 'updates' && hideBundled && bundled.length ? html`<div class="tc-mx-hidden">${icon('eye-off')}<span>${S.ungrouped(bundled.length, tn(bundled.length, '{count} bundled skill is hidden', '{count} bundled skills are hidden'))}</span><span class="tc-mono" title="${bundled.map(row => row.name).join(', ')}">${bundled.map(row => row.name).join(', ')}</span><span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-cmd="skills.bundled">${tc('button', 'Show')}</button></div>` : ''}
        <div class="tc-sk-library-foot"><span>${icon('info', 'tc-icon--sm')}${cardView ? t('Open a card for its locations, agent settings and source. Changes apply to new sessions. A project’s own settings can still turn a skill off.') : t('Changes apply to new sessions. A project’s own settings can still turn a skill off.')}</span>${installed.includes('codex') ? html`<button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-cmd="skills.hooks">${icon('shield-check')}${t('{agent} plugin hooks…', { agent: 'Codex' })}</button>` : ''}<span class="tc-sk-scan-time" title="${Number.isFinite(scannedAt) ? M.absTime(scannedAt) : ''}">${scanning ? t('Scanning…') : Number.isFinite(scannedAt) ? t('Scanned {time}', { time: M.relTime(scannedAt, Date.now()) }) : ''}</span><button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-cmd="skills.refresh"${disabled(scanning)}>${icon('refresh-cw')}${scanning ? t('Scanning') : t('Rescan')}</button></div></div>
        <div class="tc-sk-phone-actions">${actions()}</div>`;
    };
    const chooseColumns = value => {
      if (showAll === value) return;
      showAll = value;
      try { localStorage.setItem('t3-console-skill-columns', value ? 'all' : 'installed'); } catch { /* this session only */ }
      rebuild(); paint();
      const scroll = document.querySelector('.tc-sk-matrix'); if (scroll) scroll.scrollLeft = 0;
      if (showAll) for (const provider of S.providers) if (!inventories[provider.id] && !loading.has(provider.id)) void loadProvider(provider.id);
    };
    const toggleBundled = () => { hideBundled = !hideBundled; try { localStorage.setItem(filterKey, String(hideBundled)); } catch { /* this session only */ } paint(); };
    const toggleUnified = () => { unified = !unified; try { localStorage.setItem(unifiedKey, String(unified)); } catch { /* this session only */ } paint(); };
    const unifiedCount = () => {
      const names = new Map();
      for (const row of visibleRows()) names.set(row.name, (names.get(row.name) || 0) + 1);
      return [...names.values()].filter(count => count > 1).length;
    };
    const viewMenu = trigger => Kit.menu(trigger, { label: t('Skill view options'), head: { title: cardView && !Kit.isPhone() ? t('Agents') : t('Agent columns') }, items: [
      { label: t('Installed agents'), description: tn(installed.length, 'The {count} agent on this server.', 'The {count} agents on this server.'), radio: true, checked: !showAll, run: () => chooseColumns(false) },
      { label: t('All agents'), description: installed.length < S.providers.length ? t('Also {agents}. They aren’t detected here, but you can still add skills for them.', { agents: S.listOf(S.providers.filter(provider => !installed.includes(provider.id)).map(provider => provider.name)) }) : t('Every supported agent is installed here.'), radio: true, checked: showAll, run: () => chooseColumns(true) },
      ...(rows.some(row => row.scope === 'system') ? [{ sep: true }, { label: t('Show bundled skills'), description: S.ungrouped(rows.filter(row => row.scope === 'system').length, tn(rows.filter(row => row.scope === 'system').length, '{count} skill that ship with {agent}. {agent} manages them, so they can’t be edited here.', '{count} skills that ship with {agent}. {agent} manages them, so they can’t be edited here.', { agent: 'Codex' })), checkbox: true, checked: !hideBundled, run: toggleBundled }] : []),
      ...((() => { const dupes = unifiedCount(); return dupes ? [{ sep: true }, { label: t('Unified view · one row per skill name'), description: S.ungrouped(dupes, tn(dupes, '{count} name lives in several folders. Every location is kept; editing still picks a location.', '{count} names live in several folders. Every location is kept; editing still picks a location.')), checkbox: true, checked: unified, run: toggleUnified }] : unified ? [{ sep: true }, { label: t('Unified view · one row per skill name'), description: t('Same-named skills in different folders appear once, with every location kept.'), checkbox: true, checked: unified, run: toggleUnified }] : []; })()),
    ], footer: t('Remembered in this browser.') });
    // Table or cards on wider screens; phones always show the grouped list.
    const setCardView = value => { cardView = value === true; try { localStorage.setItem(viewKey, cardView ? 'cards' : 'table'); } catch { /* this session only */ } paint(); };
    const menu = (key, trigger) => {
      const skill = findRow(key); if (!skill) return;
      if (skill.unified) {
        Kit.menu(trigger, { label: t('{skill} actions', { skill: skill.name }), items: [
          { label: t('View locations…'), icon: 'file-text', run: () => inspector.open(key) },
          ...(skill.origin ? [{ label: skill.update?.status === 'available' ? t('Review update…') : t('Review source…'), icon: 'download', run: () => reviewSource(skill) }, { label: t('Check for updates'), icon: 'refresh-cw', disabled: checking, run: () => checkUpdates([key]) }] : []),
          { label: skill.installations.length > 1 ? t('Copy paths') : t('Copy path'), icon: 'copy', run: () => Kit.copy(skill.installations.map(row => S.directory(row.path)).join('\n'), trigger, t('Skill folder paths copied')) },
        ] });
        return;
      }
      Kit.menu(trigger, { label: t('{skill} actions', { skill: skill.name }), items: [
        { label: t('View'), icon: 'file-text', run: () => inspector.open(key) },
        ...(skill.canEdit ? [{ label: t('Edit {file}', { file: 'SKILL.md' }), icon: 'pencil', run: () => inspector.open(key, true) }] : []),
        ...(skill.origin ? [{ label: skill.update?.status === 'available' ? t('Review update…') : t('Review source…'), icon: 'download', run: () => reviewSource(skill) }, { label: t('Check for updates'), icon: 'refresh-cw', disabled: checking, run: () => checkUpdates([key]) }] : []),
        { label: t('Copy path'), icon: 'copy', run: () => Kit.copy(skill.path, trigger, t('Skill path copied')) },
        { label: t('Copy to…'), icon: 'copy', run: () => importer.open({ source: S.directory(skill.path), names: [skill.name], step: 2 }) },
        ...(skill.canRemove ? [{ sep: true }, { label: t('Remove…'), icon: 'trash-2', danger: true, run: () => inspector.open(key, false).then(() => document.querySelector('[data-inspect-remove]')?.click()) }] : []),
      ] });
    };
    return {
      content: () => html`<div class="tc-skills-library" id="skill-library" data-key="skill-library" data-keep>${markup || (markup = body())}</div>`, actions,
      activate: navigation => { if (!started || navigation && installed.join() !== S.providers.filter(provider => getStatus()?.harnesses?.some(row => row.id === provider.id && row.installed)).map(provider => provider.id).join()) return loadAll(); },
      checkUpdates, toggleBundled, toggleUnified, show, viewMenu, allAgents: () => chooseColumns(true), layout: id => setCardView(id === 'cards'),
      unifiedOff: () => { if (unified) toggleUnified(); },
      update: key => reviewSource(findRow(key)), checkOne: key => checkUpdates([key]),
      reviewUpdates: () => {
        if (unified && view !== 'updates') {
          const physical = filteredRows().flatMap(row => row.unified ? (row.installations || []).filter(installation => installation.origin && installation.update?.status === 'available') : (row.origin && row.update?.status === 'available' ? [row] : []));
          const ordered = physical.sort(S.updateOrder);
          if (ordered.length) return reviewSource(rows.find(row => row.key === ordered[0].key) || ordered[0], ordered.map(row => row.key));
        }
        const queue = filteredRows().filter(row => row.origin && row.update?.status === 'available').sort(S.updateOrder); if (queue.length) reviewSource(queue[0], queue.map(row => row.key));
      },
      count: () => unified ? S.unify(rows).length : rows.length, refresh: () => { if (installed.includes('codex')) void loadHooks(true); return loadAll(true); }, setState, policyMenu, menu,
      beforeNavigate: () => hooks.close() && updater.close() && importer.closeForNavigation() ? inspector.close('route') : false,
      hooks: pluginId => hooks.open(pluginId),
      view: (id, editing = false) => inspector.open(id, editing), add: async () => {
        if (!started) await loadAll();
        if (!Object.values(inventories).some(inventory => inventory.canCreate)) await loadProvider('claude');
        if (!Object.values(inventories).some(inventory => inventory.canCreate)) { Kit.toast(t('Couldn’t find a writable skill folder'), { tone: 'danger', detail: errors.claude || t('Check the agent home folder permissions and rescan.') }); return; }
        return inspector.open(null, true, true);
      }, install: async options => { if (!started) await loadAll(); return importer.open(options); },
      search: value => { query = value; paint(); }, filter: agentMenu,
      focusSearch: () => document.getElementById('skill-search')?.focus(),
      select: value => { agent = value; paint(); }, attention: () => show(view === 'attention' ? 'all' : 'attention'),
      clear: () => { query = agent = ''; hideBundled = false; view = 'all'; try { localStorage.setItem(filterKey, 'false'); } catch { /* this session only */ } paint(); const field = document.getElementById('skill-search'); if (field) field.value = ''; },
      group: key => {
        if (key === 'unified') { collapsed.set(key, !groupClosed({ key, root: { scope: 'user' } })); paint(); return; }
        const group = S.groups(displayRows()).find(group => group.key === key); if (group) collapsed.set(key, !groupClosed(group)); paint();
      },
      columns: viewMenu,
      copy: (key, provider) => { const skill = findRow(key); if (skill) importer.open({ source: S.directory(skill.path), names: [skill.name], agents: provider ? [provider] : undefined, step: 2 }); },
      copyGroup: key => {
        if (key === 'unified') { if (unified) toggleUnified(); return; }
        const group = S.groups(displayRows()).find(group => group.key === key); if (group) importer.open({ source: group.root.path, agents: installed.filter(id => !(group.root.readers || []).includes(id)), step: 2 });
      },
      paletteItems: () => [{ id: 'skills-install', label: t('Install skills from source…'), desc: t('Preview and install skills into agent folders'), icon: 'download', cmd: { cmd: 'skills.import' } }, { id: 'skills-new', label: t('New skill'), desc: t('Write a local {file}', { file: 'SKILL.md' }), icon: 'plus', cmd: { cmd: 'skills.add' } }, { id: 'skills-rescan', label: t('Rescan skills'), desc: t('Refresh all agent inventories'), icon: 'refresh-cw', cmd: { cmd: 'skills.refresh' } }, ...displayRows().map(row => ({ id: 'skill-' + row.key, quiet: true, label: row.unified ? t('{skill} ({count} locations)', { skill: row.name, count: T3I18n.number(row.installations.length, { useGrouping: false }) }) : row.name, desc: row.description, icon: 'file-text', cmd: { cmd: 'skills.view', id: row.key } }))],
    };
  };
  return { create, stateOf: row => ({ text: S.state(row).label, tone: row.error ? 'warn' : S.available(row) ? 'ok' : '' }) };
})();
