// On-demand credentials library. Polling never replaces focused inputs or a
// draft, and an item stays pending until its saved truth has been read back.
const T3CredentialsUI = (() => {
  'use strict';
  const { html, raw, icon } = Kit, S = T3CredentialModel, M = T3Model;
  const disabled = value => value ? raw(' disabled') : '';
  const create = ({ api, getStatus = () => null, render, onChange = async () => {} }) => {
    let data = null, error = null, query = '', attentionOnly = false, started = false, loading = false, inFlight = null, epoch = 0, lastDeep = null;
    const busy = new Map(), errors = new Map();
    const rows = () => [...(data?.credentials || [])].sort((a, b) => a.id.localeCompare(b.id, 'en'));
    const row = id => data?.credentials.find(row => row.id === id);
    const usageWarnings = () => data?.usageWarnings || [];
    const attention = () => rows().filter(profile => S.needsAttention(profile, getStatus()?.credentials?.attention));
    const testing = () => [...busy.values()].filter(value => value.kind === 'test').length;
    const paint = () => { render(); const mount = document.getElementById('credential-list'); if (mount) Kit.patch(mount, body()); inspector.repaint(); };
    const load = (force = false) => {
      if (inFlight && !force) return inFlight;
      const version = ++epoch; started = true; loading = true; error = null; paint();
      const work = api('/credentials').then(response => {
        if (version !== epoch) return false;
        if (response.ok && Array.isArray(response.data?.credentials)) { S.setTypes(response.data.types); data = response.data; return true; }
        error = response.error || t('Saved credentials could not be read. Restore the credential file before making changes.'); data = null; return false;
      }).finally(() => { if (version === epoch) { loading = false; inFlight = null; paint(); } });
      inFlight = work; return work;
    };
    const request = async (id, kind, route, input, { refresh = true } = {}) => {
      if (busy.has(id)) return null;
      const focused = document.activeElement?.getAttribute('data-key');
      busy.set(id, { kind }); errors.delete(id); paint();
      let response;
      try {
        response = await api(route, { body: input });
        if (!response.ok) errors.set(id, response.error || t('This action did not finish. Try again.'));
        if (refresh) await Promise.all([load(true), onChange()]);
        return response;
      } finally {
        busy.delete(id); paint();
        if (focused && document.activeElement === document.body) document.querySelector('[data-key="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
      }
    };
    const inspect = id => { if (row(id)) inspector.open(id); };
    const edit = async (id, replace = false) => {
      if (id && busy.has(id) || error) return;
      const profile = id ? row(id) : null; if (id && !profile) return;
      inspector.close('edit'); await editor.open(profile, { replace });
    };
    const ctx = { api, busy, errors, rows, row, usageWarnings, sshAliases: () => data?.sshAliases !== false, canAsk: () => data?.canAsk, environmentId: () => data?.environmentId || null, inspect, loadError: () => error, refresh: () => load(true), request,
      saved: async credential => {
        if (data) data.credentials = [...data.credentials.filter(row => row.id !== credential.id), { ...credential, usedIn: row(credential.id)?.usedIn || [] }];
        errors.delete(credential.id); const [loaded] = await Promise.all([load(true), onChange()]); return loaded;
      },
      deleted: id => {
        if (inspector.id() === id) inspector.close('removed');
        if (location.hash === '#vault/' + id) history.replaceState(null, '', '#vault');
        paint();
        requestAnimationFrame(() => {
          const next = document.querySelector('#credential-list [data-cred-action="inspect"], #credential-list [data-cred-action="add"], #credential-list [data-cred-action="retry"]');
          next?.focus({ preventScroll: true });
        });
      },
      inspectorClosed: (id, reason) => { if (!['route', 'replaced'].includes(reason) && location.hash === '#vault/' + id) { history.replaceState(null, '', '#vault'); lastDeep = null; } },
      action: (action, id, button) => { void actionFor(action, id, button); }, menu: (button, profile, details) => menu(button, profile, details), review: id => dialogs.review(id),
    };
    const inspector = T3CredentialInspector.create(ctx), editor = T3CredentialEditor.create(ctx), dialogs = T3CredentialDialogs.create(ctx);
    const actionFor = async (action, id, button) => {
      if (action === 'add') { if (!data && !await load()) return; return edit(); }
      if (action === 'retry') return load(true).then(loaded => { if (loaded) return activate(); });
      if (action === 'clear') { query = ''; attentionOnly = false; paint(); const input = document.getElementById('credential-search'); if (input) input.value = ''; return; }
      if (action === 'attention') { attentionOnly = !attentionOnly; paint(); return; }
      const profile = row(id); if (!profile) return;
      if (action === 'inspect') return inspect(id);
      if (action === 'menu') return menu(button, profile);
      if (action === 'copy-name') return Kit.copy(profile.id, button, t('Credential name copied'));
      if (action === 'copy-command') return Kit.copy(S.commands(profile, { aliases: ctx.sshAliases() })[0], button, t('Command copied'));
      if (action === 'copy-install' && profile.fields?.publicKey) return Kit.copy(S.installLine(profile.fields.publicKey), button, t('Command copied'));
      if (busy.has(id) || error) return;
      if (action === 'edit' || action === 'replace') return edit(id, action === 'replace');
      if (action === 'review') { if (profile.test?.code === 'host-key-changed' || !profile.hostKey) return dialogs.review(id); return inspect(id); }
      if (action === 'delete') return dialogs.remove(id);
      if (action === 'forget') return dialogs.forget(id);
      if (action === 'use-key') return dialogs.useKey(id);
      if (action === 'test') {
        if (testing() >= 3) return Kit.announce(t('Three tests are already running. Wait for one to finish.'));
        const response = await request(id, 'test', '/credentials/test', { id });
        if (response?.ok && response.data.result) Kit.announce(response.data.result.ok ? t('{name} connected.', { name: id }) : t('{name}: {status}', { name: id, status: M.credentialProblem(response.data.result.code) }));
      }
    };
    const menu = (button, profile, details = false) => Kit.menu(button, { label: t('More for {name}', { name: profile.id }), head: profile.id, items: [
      ...(S.canTest(profile) ? [{ label: tc('button', 'Test'), icon: 'refresh-cw', disabled: busy.has(profile.id) || testing() >= 3, run: () => actionFor('test', profile.id, button) }] : []),
      { label: t('Edit…'), icon: 'pencil', disabled: busy.has(profile.id), run: () => edit(profile.id) },
      { label: t('Copy name'), icon: 'copy', run: () => actionFor('copy-name', profile.id, button) },
      { label: t('Copy command'), icon: 'terminal', run: () => actionFor('copy-command', profile.id, button) },
      ...(profile.type === 'ssh' && profile.fields?.auth === 'password' && profile.hostKey ? [{ label: t('Switch to a key…'), icon: 'key-round', disabled: busy.has(profile.id), run: () => dialogs.useKey(profile.id) }] : []),
      ...(details && profile.type === 'ssh' && profile.hostKey ? [{ label: t('Forget host key…'), icon: 'shield-alert', disabled: busy.has(profile.id), run: () => dialogs.forget(profile.id) }] : []),
      { sep: true }, { label: t('Delete…'), icon: 'trash-2', danger: true, disabled: busy.has(profile.id), run: () => dialogs.remove(profile.id) },
    ] });
    const footer = () => html`<div class="tc-card-foot tc-cred-storage">${icon('lock', 'tc-icon--sm')}<span>${Kit.isPhone() ? t('Saved in plain text on this server. Chats and skills only need the name.') : t('Saved in plain text on this server’s volume. Anything running here can read them; chats and skills only need the name.')}</span></div>`;
    const nameBadge = profile => html`<span class="tc-badge">${S.badge(profile.type)}</span>${profile.ask ? html`<span class="tc-badge" data-ask>${t('Asks first')}</span>` : ''}`;
    const rowState = profile => S.state(profile, { busy: busy.get(profile.id)?.kind === 'test' });
    const dot = tone => html`<span class="tc-dot${['ok', 'warn', 'danger'].includes(tone) ? ' tc-dot--' + tone : ''}" aria-hidden="true"></span>`;
    const primary = profile => {
      const state = rowState(profile), action = state.actionId;
      if (!action) return '';
      const name = profile.id;
      const label = action === 'review' ? t('Review {name}', { name }) : action === 'replace' ? t('Replace {name}', { name }) : action === 'edit' ? t('Edit {name}', { name }) : t('Test {name}', { name });
      return html`<button class="tc-btn tc-btn--sm" type="button" data-key="cred-primary-${profile.id}" data-cred-action="${action}" data-id="${profile.id}" aria-label="${label}"${disabled(busy.has(profile.id) || action === 'test' && testing() >= 3)}>${busy.get(profile.id)?.kind === 'test' ? html`<span class="tc-spinner" aria-hidden="true"></span>${t('Testing…')}` : state.action}</button>`;
    };
    const lastUsed = (profile, standalone = false) => {
      if (!profile.usage?.at) return standalone ? t('Never used') : t('never used');
      const time = M.relTime(profile.usage.at, Date.now());
      return standalone ? t('Used {time}', { time }) : t('used {time}', { time });
    };
    // Who added it and when it last ran, which tells you what's safe to delete.
    const meta = profile => {
      const origin = S.originText(profile), link = S.threadUrl(profile.origin, data?.environmentId);
      if (profile.usedIn?.length) {
        const names = profile.usedIn.map(entry => entry.name);
        const skills = html`<b>${T3I18n.locale === 'en' ? names.join(', ') : T3I18n.list(names)}</b>`;
        return html`<span class="tc-cred-used">${icon('book-open')}<span>${th('Used in {skills}', { skills })} · ${lastUsed(profile)}</span></span>`;
      }
      const thread = link && html`<a class="tc-cred-link" href="${link}" target="_top">${tc('noun', 'thread')}</a>`;
      const added = thread && origin ? (profile.origin.by === 'agent'
        ? th('Added by an agent in a {thread}', { thread }) : th('Added from a terminal in a {thread}', { thread })) : origin;
      return html`<span class="tc-cred-used">${icon('history')}<span>${added ? html`${added} · ${lastUsed(profile)}` : lastUsed(profile, true)}</span></span>`;
    };
    const item = profile => {
      const state = rowState(profile), pending = busy.has(profile.id);
      if (Kit.isPhone()) return html`<button class="tc-prow tc-cred-prow" type="button" data-key="cred-name-${profile.id}" data-cred-action="inspect" data-id="${profile.id}" aria-label="${t('{name}: {status}', { name: profile.id, status: state.label })}" aria-busy="${String(pending)}"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon(S.iconFor(profile.type))}</span><span class="tc-prow-name">${profile.id}${nameBadge(profile)}</span><span class="tc-mcp-detail">${S.target(profile)}</span><span class="tc-cred-state-line" data-tone="${state.tone}">${pending ? html`<span class="tc-spinner" aria-hidden="true"></span>` : dot(state.tone)}<span>${state.label}${state.sub && state.at ? html` <small>· ${state.sub}</small>` : ''}</span></span>${icon('chevron-right')}</button>`;
      return html`<div class="tc-row tc-cred-row" data-key="cred-row-${profile.id}" data-tone="${state.code === 'host-key-changed' ? 'warn' : ''}" aria-busy="${String(pending)}"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon(S.iconFor(profile.type))}</span><div class="tc-row-main tc-cred-main"><div class="tc-cred-name"><button type="button" data-cred-action="inspect" data-id="${profile.id}" data-key="cred-name-${profile.id}">${profile.id}</button>${nameBadge(profile)}</div><span class="tc-mcp-detail" title="${S.target(profile)}"><code>${S.target(profile)}</code></span><div class="tc-cred-meta">${S.kind(profile) ? html`<span class="tc-keys"><span class="tc-key" title="${S.kind(profile)}">${icon('key-round')}${S.kind(profile)}</span></span>` : ''}${meta(profile)}</div>${errors.get(profile.id) ? html`<span class="tc-hint tc-danger" role="alert">${errors.get(profile.id)}</span>` : ''}</div><div class="tc-cred-state" title="${state.at ? M.absTime(state.at) : state.sub}" role="status"><span class="tc-cred-state-line" data-tone="${state.tone}">${pending ? html`<span class="tc-spinner" aria-hidden="true"></span>` : dot(state.tone)}<span>${busy.get(profile.id)?.kind === 'scan' ? t('Reading host key…') : busy.get(profile.id)?.kind === 'trust' ? t('Trusting host key…') : state.label}</span></span>${state.sub ? html`<span class="tc-cred-state-sub">${state.sub}</span>` : ''}</div><div class="tc-row-actions">${primary(profile)}<button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-key="cred-menu-${profile.id}" data-cred-action="menu" data-id="${profile.id}" aria-label="${t('More for {name}', { name: profile.id })}" aria-haspopup="menu" aria-expanded="${String(Kit.menuOpenFor('cred-menu-' + profile.id))}"${disabled(pending)}>${icon('ellipsis')}</button></div></div>`;
    };
    const toolbar = () => html`<div class="tc-sk-toolbar tc-cred-toolbar"><label class="tc-sk-search" for="credential-search">${icon('search')}<input class="tc-input" id="credential-search" data-key="credential-search" type="search" autocomplete="off" spellcheck="false" placeholder="${tn(data.credentials.length, 'Search {count} credential', 'Search {count} credentials')}" aria-label="${t('Search credentials')}" value="${query}"><kbd class="tc-kbd">/</kbd></label>${attention().length || attentionOnly ? html`<button class="tc-btn tc-btn--sm tc-sk-attention" type="button" data-key="cred-attention" data-cred-action="attention" aria-pressed="${String(attentionOnly)}">${dot('warn')}${t('Needs attention {count}', { count: T3I18n.number(attention().length) })}</button>` : ''}<span class="tc-spacer"></span><button class="tc-btn tc-btn--primary tc-btn--sm tc-cred-add" type="button" data-key="cred-add" data-cred-action="add" aria-label="${t('Add credential')}">${icon('plus')}<span>${t('Add credential…')}</span></button></div>`;
    const empty = () => html`<div class="tc-group"><div class="tc-empty"><div class="tc-empty-media" aria-hidden="true"><span class="tc-empty-icon">${icon('key-round')}</span></div><strong class="tc-empty-title">${t('Keep secrets out of chats and skills')}</strong><p class="tc-empty-desc">${t('Save a key, token or password once, and every agent can use it by name. Agents can also ask you for one in chat and save it here.')}</p><button class="tc-btn tc-btn--primary" type="button" data-cred-action="add" data-key="cred-add-empty">${icon('plus')}${t('Add credential…')}</button></div><div class="tc-cred-how"><div><span class="tc-cred-how-num"><span>1</span>${t('Save it once')}</span><p>${t('Paste it here, or an agent asks you for it in chat. It stays on this server.')}</p></div><div><span class="tc-cred-how-num"><span>2</span>${t('Agents use its name')}</span><p>${t('Skills and chats only ever carry the name.')}</p><code>t3-vault run github -- gh pr list</code></div><div><span class="tc-cred-how-num"><span>3</span>${t('The command gets the secret')}</span><p>${th('{tool} hands it to that one command, and hides it if the output repeats it.', { tool: html`<code>t3-vault</code>` })}</p></div></div>${footer()}</div>`;
    const body = () => {
      if (error) return html`<div class="tc-notice tc-notice--danger" role="alert">${icon('circle-alert')}<div class="tc-notice-body"><strong class="tc-notice-title">${t('Couldn’t read credentials')}</strong><span class="tc-notice-desc">${error}</span></div><button class="tc-btn tc-btn--sm" type="button" data-cred-action="retry"${disabled(loading)}>${t('Try again')}</button></div>`;
      if (!data) return html`<div class="tc-group" role="status" aria-label="${t('Loading credentials')}">${[1, 2, 3].map(index => html`<div class="tc-skel-row tc-cred-skel" data-key="cred-skeleton-${index}" aria-hidden="true"><span class="tc-skel tc-skel--tile"></span><span class="tc-skel tc-cred-skeleton-line"></span></div>`)}</div>`;
      if (!data.credentials.length) return empty();
      const filtered = rows().filter(profile => S.matches(profile, query) && (!attentionOnly || attention().some(row => row.id === profile.id)));
      return html`${toolbar()}${usageWarnings().length ? html`<p class="tc-hint tc-cred-usage-warning" role="status">${icon('info', 'tc-icon--sm')}${t('Some skills couldn’t be read. Usage may be incomplete.')}</p>` : ''}<div class="tc-group"><div class="tc-list tc-cred-list">${filtered.length ? filtered.map(item) : html`<div class="tc-empty tc-empty--compact"><strong class="tc-empty-title">${attentionOnly ? t('No matching credentials need attention') : t('No credentials match this search')}</strong><button class="tc-btn tc-btn--sm" type="button" data-cred-action="clear">${t('Clear filters')}</button></div>`}</div>${footer()}</div>`;
    };
    document.addEventListener('click', event => { const button = event.target.closest('[data-cred-action]'); if (!button || button.disabled) return; void actionFor(button.dataset.credAction, button.dataset.id, button); });
    document.addEventListener('input', event => { if (event.target.id !== 'credential-search') return; query = event.target.value; paint(); });
    window.addEventListener('focus', () => { if (started && location.hash.replace(/^#\/?/, '').split('/')[0] === 'vault' && !editor.isOpen()) void load(); });
    const resize = new ResizeObserver(() => { if (started) { paint(); editor.repaint(); } });
    resize.observe(document.documentElement);
    const activate = async (force = false) => {
        const [, id, type, name] = location.hash.replace(/^#\/?/, '').split('/');
        const loaded = force || !started ? await load() : Boolean(data); if (!loaded) return; paint();
        // An agent can send someone straight to a form it has filled in the start of.
        if (id === 'new') {
          // Opening uses the address up, so the same link works again after this form closes.
          if (!editor.isOpen() && location.hash.replace(/^#\/?/, '').split('/')[1] === 'new') { history.replaceState(null, '', '#vault'); await editor.open(null, { type: S.typeOf(type) ? type : null, name: S.validName(name) ? name : '' }); }
          return;
        }
        if (S.validName(id) && !editor.isOpen() && lastDeep !== id) {
          lastDeep = id;
          if (row(id)) { inspect(id); if (row(id).test?.code === 'host-key-changed') void dialogs.review(id); }
          else Kit.toast(t('Credential not found'), { tone: 'info', detail: t('It may have been deleted in another window.') });
        } else if (!id) lastDeep = null;
      };
    return {
      content: () => html`<div id="credential-list" class="tc-credentials-library" data-keep>${body()}</div>`,
      activate,
      paletteItems: () => rows().filter(profile => !getStatus()?.credentials?.attention?.some(item => item.id === profile.id)).map(profile => ({ id: 'credential:' + profile.id, group: 'Vault', label: profile.id, icon: S.iconFor(profile.type), cmd: { cmd: 'goto', route: 'vault/' + profile.id }, keywords: 'credential vault ' + profile.type + ' ' + S.target(profile) + ' ' + (S.kind(profile) || ''), meta: { text: rowState(profile).label } })),
      focusSearch: () => { document.getElementById('credential-search')?.focus(); },
      beforeNavigate: async () => { if (!dialogs.beforeNavigate()) { Kit.announce(t('Wait for the host-key check to finish.')); return false; } return editor.beforeNavigate(); },
    };
  };
  return { create };
})();
