const T3ServicesUI = (() => {
  'use strict';
  const { html, raw, icon } = Kit, M = T3ServiceModel;
  const disabled = value => value ? raw(' disabled') : '';
  const checked = value => value ? raw(' checked') : '';
  const selected = value => value ? raw(' selected') : '';
  const tabs = [['configured', t('Installed')], ['available', t('Discover')]];
  const accessTabs = [['devices', t('Devices')], ['connections', t('Connections')], ['ssh', 'SSH']];
  const accessTab = () => accessTabs.some(([id]) => location.hash.split('/')[1] === id) ? location.hash.split('/')[1] : 'devices';
  const create = ({ api, installTool, render, go, getStatus = () => ({}) }) => {
    let data = null, error = null, loading = false, epoch = 0, inFlight = null, timer = null, inspector = null, lastDeep = null;
    let filter = 'configured', query = '', pluginQuery = '', pending = null, openEditorOnReady = false;
    const busy = new Set();
    const storageKey = 't3-service-submission:' + location.origin + BASE;
    try { pending = JSON.parse(sessionStorage.getItem(storageKey)); } catch { /* Storage disabled */ }
    const persist = value => { pending = value; try { if (value) sessionStorage.setItem(storageKey, JSON.stringify(value)); else sessionStorage.removeItem(storageKey); } catch { /* The in-memory receipt still works. */ } };
    const rows = () => data?.services || [];
    const row = (domain, id) => rows().find(item => item.domain === domain && item.id === id);
    const operation = resource => data?.operations?.find(item => item.domain === resource.domain && item.id === resource.lastOperationId);
    const updateFor = resource => resource.domain === 'system' && resource.artifact ? data?.domains?.find(item => item.domain === 'system')?.catalogue?.find(item => item.id === resource.id && item.digest && item.digest !== resource.artifact.digest) : null;
    const active = () => ['services', 'access', 'toolchains'].includes(location.hash.replace(/^#/, '').split('/')[0]);
    const paint = () => { render(); if (inspector && !inspector.layer.closed) inspector.layer.render(); };
    const refresh = async () => {
      if (inFlight) return inFlight;
      const version = ++epoch; loading = true;
      inFlight = api('/services').then(response => {
        if (version !== epoch) return;
        if (response.ok) {
          const next = response.data;
          for (const domain of next.domains || []) {
            if (!domain.error || !data) continue;
            next.services.push(...data.services.filter(item => item.domain === domain.domain).map(item => ({ ...item, observation: { ...item.observation, state: 'unavailable', reason: domain.error, lastKnown: true } })));
            next.operations.push(...data.operations.filter(item => item.domain === domain.domain));
            if (domain.domain === 'user') { next.connections = data.connections.map(item => ({ ...item, state: 'unavailable' })); next.routes = data.routes.map(item => ({ ...item, state: 'unknown', verificationStale: true })); }
          }
          data = next; error = null;
          if (pending && data.operations?.some(item => item.planId === pending.planId && item.domain === pending.domain)) persist(null);
        } else error = response.error;
      }).finally(() => {
        if (version !== epoch) return;
        loading = false; inFlight = null; paint(); schedule();
        const [page, id] = location.hash.replace(/^#/, '').split('/');
        if (page === 'services' && id && !['configured', 'attention', 'available', 'new'].includes(id) && lastDeep !== id) { const resource = rows().find(item => item.id === id); if (resource) { lastDeep = id; inspect(resource); } }
      });
      return inFlight;
    };
    const schedule = () => { clearTimeout(timer); timer = setTimeout(() => { if (active() && !document.hidden) void refresh(); else schedule(); }, data?.operations?.some(item => !M.terminal(item)) ? 1500 : 5000); };
    const badge = resource => { const state = error ? { label: t('Status unavailable'), tone: 'warn' } : M.state(resource); return html`<span class="tc-badge${state.tone !== 'muted' ? ' tc-badge--' + state.tone : ''}">${state.busy ? html`<span class="tc-spinner" aria-hidden="true"></span>` : ''}${state.label}</span>`; };
    const networkingFor = resource => M.networking(error ? { ...resource, observation: { ...resource.observation, lastKnown: true } } : resource);
    const actionLabel = review => review?.action === 'add' ? review.config?.enabled ? t('Add and enable') : t('Add service') : review?.action === 'install' ? review.config?.enabled ? t('Install and enable') : t('Install service') : ({ stop: t('Stop for now'), disable: t('Disable service'), remove: t('Remove registration'), uninstall: t('Uninstall service'), start: t('Start service'), restart: t('Restart service'), enable: t('Enable service'), update: t('Apply update'), migrate: t('Move packages to Mise'), edit: t('Save configuration'), 'sign-in': t('Start sign-in'), 'sign-out': t('Sign out connector'), 'route-save': t('Save route'), 'route-remove': t('Remove route'), 'connection-save': t('Save connection'), 'connection-remove': t('Remove connection'), 'client-observed': t('Record client test') })[review?.action];
    const operationView = op => {
      if (!op) return '';
      const done = M.terminal(op);
      return html`<div class="tc-service-operation" data-key="svc-op-${op.id}" role="status">
        <details data-key="phase-${op.phase}"${done ? raw(' data-keep') : ''}>
          <summary>
            ${done ? icon(op.state === 'succeeded' ? 'check' : 'triangle-alert') : html`<span class="tc-spinner" aria-hidden="true"></span>`}
            <span class="tc-service-wrap">${op.review?.name || op.target} <span class="tc-hint">· ${actionLabel(op.review) || op.action}</span></span>
            <strong>${M.operationLabel(op)}</strong><span class="tc-sr">${t('Operation details')}</span>${icon('chevron-down')}
          </summary>
          ${op.review?.effect ? html`<p class="tc-hint">${op.review.effect}</p>` : ''}
          ${op.createdAt ? html`<p class="tc-hint">${T3Model.absTime(op.createdAt)}</p>` : ''}
          <code class="tc-service-wrap">${op.id}</code><span class="tc-hint">${op.domain} · ${op.action} · ${op.phase}</span>
        </details>
        ${op.error ? html`<p class="tc-field-error">${op.error}</p>` : !done ? html`<p class="tc-hint">${t('This operation continues if you close the console.')}</p>` : ''}
        ${op.recovery ? html`<p class="tc-hint">${op.recovery}</p>` : ''}
      </div>`;
    };
    const review = (plan, domain) => new Promise(resolve => {
      if (pending && pending.planId !== plan.id) { Kit.toast(t('Reconcile the saved submission before starting another operation.'), { tone: 'warn' }); resolve(null); return; }
      let submitting = false, issue = null, uncertain = false, fallback = pending?.acknowledgeAccessImpact === true;
      const request = pending || { domain, planId: plan.id, expectedRevision: plan.expectedRevision, idempotencyKey: Kit.randomUUID() };
      const title = plan.review?.name || tc('service', 'Service');
      const label = actionLabel(plan.review) || t('Apply changes');
      const close = () => { if (!submitting) layer.close('cancel'); };
      const renderReview = () => html`<div class="tc-service-dialog-head"><h2 class="tc-dialog-title" id="svc-review-title">${t('Review {title}', { title })}</h2></div><div class="tc-dialog-body tc-service-form"><p>${plan.review?.effect}</p>${plan.review?.requiresFallback ? html`<div class="tc-notice tc-notice--warn"><div class="tc-notice-body"><strong class="tc-notice-title">${t('Keep another working access path')}</strong><span class="tc-notice-desc">${t('Existing sessions may end. The console cannot tell which network path this browser uses.')}</span></div></div><label class="tc-check"><input type="checkbox" data-service-fallback${checked(fallback)}${disabled(submitting)}>${t('I have another way to reach Setup or this container.')}</label>` : ''}${issue ? html`<div class="tc-notice tc-notice--${uncertain ? 'warn' : 'danger'}" role="alert">${issue}</div>` : ''}${plan.review?.runAs ? html`<p class="tc-hint">${t('Runs as {user}.', { user: plan.review.runAs })}</p>` : ''}${plan.review?.version ? html`<p class="tc-hint">${t('Version {version} · selected for this image architecture', { version: plan.review.version })}</p>` : ''}${plan.review?.downloads?.length ? html`<div class="tc-group tc-service-review-downloads">${plan.review.downloads.map(item => html`<div class="tc-row tc-row--compact"><div class="tc-row-main"><strong>${item.name}${item.version ? '@' + item.version : ''}</strong><span class="tc-hint">${t('{size} KiB · SHA-256 checked during installation', { size: T3I18n.number(Math.ceil(item.bytes / 1024), { useGrouping: false }) })}</span><code class="tc-service-wrap">${item.url}</code></div></div>`)}</div>` : ''}
        ${plan.review?.config?.mode ? html`<dl class="tc-service-facts"><dt>${t('Command')}</dt><dd><code>${M.command({ config: plan.review.config })}</code></dd>${plan.review.config.mode === 'script' ? html`<dt>${t('Shell script')}</dt><dd><pre class="tc-service-code">${plan.review.config.script}</pre></dd>` : ''}<dt>${t('Directory')}</dt><dd><code>${plan.review.config.cwd}</code></dd><dt>${t('Startup')}</dt><dd>${plan.review.config.enabled ? t('Enabled') : t('Disabled')}</dd><dt>${t('On exit')}</dt><dd>${plan.review.config.restart}</dd><dt>${t('Health')}</dt><dd>${plan.review.config.health.kind === 'process' ? t('Process only') : t('{kind} on 127.0.0.1:{port}', { kind: plan.review.config.health.kind, port: plan.review.config.health.port })}</dd><dt>${t('Pinned tools')}</dt><dd>${plan.review.config.tools.map(item => item.tool + '@' + item.version).join(', ') || t('None')}</dd><dt>${t('Vault variables')}</dt><dd>${Object.entries(plan.review.config.secrets).map(([name, id]) => name + ' → ' + id).join(', ') || t('None')}</dd></dl>` : plan.review?.config?.keys ? html`<dl class="tc-service-facts"><dt>${t('SSH username')}</dt><dd><code>t3</code></dd><dt>${t('Listener')}</dt><dd><code>${plan.review.config.listen}:${plan.review.config.port}</code></dd><dt>${t('Authentication')}</dt><dd>${t('Public key only · {count} authorized', { count: T3I18n.number(plan.review.config.keys.length, { useGrouping: false }) })}</dd><dt>${t('Startup')}</dt><dd>${plan.review.config.enabled ? t('Enabled') : t('Disabled')}</dd></dl>` : plan.review?.config?.kind === 'route' ? html`<dl class="tc-service-facts"><dt>${t('Client address')}</dt><dd><code>${plan.review.config.host}:${plan.review.config.port}</code></dd><dt>${t('Local endpoint')}</dt><dd>${plan.review.config.endpoint.protocol.toUpperCase()} · 127.0.0.1:${plan.review.config.endpoint.port}</dd><dt>${t('Network path')}</dt><dd>${({ 'host-mapping': t('Host port mapping'), 'container-network': t('Container or sidecar network'), tailnet: t('Tailnet TCP forwarding'), cloudflare: t('Cloudflare Access SSH') })[plan.review.config.topology]}</dd><dt>${t('Service')}</dt><dd>${plan.review.config.service}</dd><dt>${t('Client evidence')}</dt><dd>${plan.review.config.verified ? t('Successful client test reported by you') : t('Test from your client after saving')}</dd></dl>` : plan.review?.config?.kind === 'connection' ? html`<dl class="tc-service-facts"><dt>${t('Name')}</dt><dd>${plan.review.config.name}</dd><dt>${t('Ownership')}</dt><dd>${plan.review.config.ownership === 'external' ? t('Managed outside this container') : t('Managed in Plugins')}</dd><dt>${t('Provider')}</dt><dd>${plan.review.config.provider}</dd></dl>` : plan.review?.config?.hostname ? html`<dl class="tc-service-facts"><dt>${t('Device name')}</dt><dd>${plan.review.config.hostname}</dd><dt>${t('Startup')}</dt><dd>${plan.review.config.enabled ? t('Enabled') : t('Disabled')}</dd><dt>${t('Networking')}</dt><dd>${plan.review.config.networkMode === 'kernel' ? t('Full container networking · routes and split DNS for all programs') : t('Published routes only · ordinary programs use deployment networking')}</dd></dl>` : plan.target === 'cloudflared' && plan.review?.config?.enabled != null ? html`<dl class="tc-service-facts"><dt>${t('Startup')}</dt><dd>${plan.review.config.enabled ? t('Enabled') : t('Disabled')}</dd></dl>` : ''}<details class="tc-service-advanced"><summary>${t('Configuration details')}</summary><pre class="tc-service-code">${JSON.stringify(plan.review?.config || {}, null, 2)}</pre></details><p class="tc-hint">${plan.review?.retains}</p>${plan.review?.network ? html`<p class="tc-hint">${plan.review.network}</p>` : ''}${plan.review?.routes?.length ? html`<div class="tc-notice tc-notice--warn">${t('These routes use this service: {routes}. Existing sessions may end.', { routes: T3I18n.locale === 'en' ? plan.review.routes.join(', ') : T3I18n.list(plan.review.routes) })}</div>` : ''}</div><div class="tc-dialog-foot"><button class="tc-btn" type="button" data-service-review="cancel"${disabled(submitting)}>${t('Back')}</button><button class="tc-btn tc-btn--primary" type="button" data-service-review="apply"${disabled(submitting || plan.review?.requiresFallback && !fallback)}>${submitting ? html`<span class="tc-spinner" aria-hidden="true"></span>${t('Submitting…')}` : uncertain ? t('Check submission') : label}</button></div>`;
      const layer = Kit.open({ kind: 'center', panel: { class: 'tc-dialog tc-service-review', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'svc-review-title' }, render: renderReview, backdrop: 'ignore', onEscape: close, onClose: () => resolve(null) });
      layer.panel.addEventListener('change', event => { if (event.target.hasAttribute('data-service-fallback')) { fallback = event.target.checked; layer.render(); } });
      layer.panel.addEventListener('click', async event => {
        const action = event.target.closest('[data-service-review]')?.dataset.serviceReview;
        if (action === 'cancel') return close();
        if (action !== 'apply' || submitting || plan.review?.requiresFallback && !fallback) return;
        if (plan.review?.requiresFallback) request.acknowledgeAccessImpact = fallback;
        submitting = true; issue = null; layer.render(); persist(request);
        const response = await api('/services/apply', { body: request });
        submitting = false;
        if (!response.ok) {
          uncertain = response.status === 0 || response.status >= 500;
          if (!uncertain) persist(null);
          issue = uncertain ? t('The submission response was lost. Check this same submission to recover its operation; do not create another review.') : response.error;
          layer.render(); return;
        }
        if (filter === 'available' && ['install', 'add'].includes(plan.review?.action) && location.hash.startsWith('#services')) {
          query = ''; filter = 'configured'; go('services/configured');
        }
        persist(null); resolve(response.data); layer.close('applied');
        Kit.toast(t('Operation started'), { detail: t('You can close this window. Progress stays in Plugins.') });
        await refresh();
      });
    });
    const editor = T3ServiceEditor.create({ api, review, go, tailscaleRequirements: () => error ? null : data?.domains?.find(item => item.domain === 'system')?.requirements?.tailscale, workspace: () => getStatus()?.paths?.workspace || getStatus()?.workspace?.path || getStatus()?.workspace || '/workspace' });
    const planAction = async (resource, action) => {
      const key = M.key(resource); if (busy.has(key)) return;
      busy.add(key); paint();
      try {
        const response = await api('/services/plan', { body: { domain: resource.domain, action, id: resource.id, expectedRevision: resource.revision } });
        if (!response.ok) { Kit.toast(response.error, { tone: 'danger' }); if (response.data?.code === 'conflict') await refresh(); return; }
        const operation = await review(response.data, resource.domain);
        if (operation && action === 'sign-in') authentication(resource);
      } finally { busy.delete(key); paint(); }
    };
    const authentication = resource => {
      let result = null, issue = null, reading = false;
      const read = async () => {
        if (reading || layer.closed) return;
        reading = true;
        const response = await api('/services/authentication', { body: { domain: 'system', id: resource.id } });
        reading = false;
        if (layer.closed) return;
        if (response.ok) { result = response.data; issue = null; } else issue = response.error;
        layer.render();
        if (result?.state === 'Running') void refresh();
      };
      const content = () => {
        if (issue) return html`<p class="tc-field-error" role="alert">${issue}</p>`;
        if (!result) return html`<p role="status"><span class="tc-spinner" aria-hidden="true"></span>${t('Reading Tailscale status…')}</p>`;
        if (result.state === 'Running') return html`<p role="status">${resource.config.networkMode === 'kernel' ? t('This device is signed in. Return to Plugins to check container networking and MagicDNS readiness.') : t('This connector is signed in. Add a route to forward a selected service over your tailnet.')}</p>`;
        if (result.state === 'Stopped') return html`<p role="status">${t('This connector is signed in but disconnected from the tailnet.')}</p>`;
        if (result.state === 'NeedsMachineAuth') return html`<p role="status">${t('This device is waiting for approval in your Tailscale admin console.')}</p><a class="tc-btn tc-btn--primary" href="https://login.tailscale.com/admin/machines" target="_blank" rel="noopener noreferrer">${icon('external-link')}${t('Open Tailscale admin console')}</a>`;
        if (result.state === 'NeedsLogin' && result.url) return html`<p>${t('Authorize this device in Tailscale, then return here. Your tailnet access policy still applies.')}</p><a class="tc-btn tc-btn--primary" href="${result.url}" target="_blank" rel="noopener noreferrer">${icon('external-link')}${t('Open Tailscale sign-in')}</a>`;
        if (result.state === 'NeedsLogin' && result.starting) return html`<p role="status"><span class="tc-spinner" aria-hidden="true"></span>${t('Starting Tailscale sign-in…')}</p>`;
        if (result.state === 'NeedsLogin') return html`<p role="status">${t('No sign-in is in progress. Start sign-in to request a new authorization link.')}</p><button class="tc-btn tc-btn--primary" type="button" data-service-auth="start">${t('Start sign-in…')}</button>`;
        if (result.state === 'Starting') return html`<p role="status"><span class="tc-spinner" aria-hidden="true"></span>${t('Tailscale is connecting…')}</p>`;
        return html`<p role="status">${t('Tailscale status is unavailable. Check the service and try again.')}</p>`;
      };
      const layer = Kit.open({ kind: 'center', panel: { class: 'tc-dialog tc-service-review', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'svc-auth-title' }, render: () => html`<div class="tc-service-dialog-head"><h2 class="tc-dialog-title" id="svc-auth-title">${t('Sign in to Tailscale')}</h2></div><div class="tc-dialog-body tc-service-form">${content()}${!issue && result?.state === 'NeedsLogin' && result.url ? html`<p class="tc-hint">${t('Closing this window keeps the pending sign-in available in Plugins.')}</p>` : ''}</div><div class="tc-dialog-foot"><button class="tc-btn" type="button" data-service-auth="refresh">${t('Check status')}</button><button class="tc-btn tc-btn--primary" type="button" data-service-auth="close">${result?.state === 'Running' ? t('Done') : tc('button', 'Close')}</button></div>`, onClose: () => clearInterval(timer) });
      const timer = setInterval(() => { if (!document.hidden) void read(); }, 2000);
      layer.panel.addEventListener('click', event => { const action = event.target.closest('[data-service-auth]')?.dataset.serviceAuth; if (action === 'close') layer.close(); else if (action === 'refresh') void read(); else if (action === 'start') { layer.close(); void planAction(row(resource.domain, resource.id) || resource, 'sign-in'); } });
      void read();
    };
    const menu = (resource, button) => Kit.menu(button, { label: t('Manage {name}', { name: resource.config.name }), items: [
      { label: t('Inspect'), icon: 'info', run: () => inspect(resource) },
      { label: t('Edit configuration'), icon: 'pencil', run: () => plugins.edit(resource) },
      ...(resource.domain === 'system' && resource.artifact && resource.artifact.manager !== 'mise' ? [{ label: t('Move packages to Mise…'), icon: 'package', run: () => planAction(resource, 'migrate') }] : []),
      ...(updateFor(resource) ? [{ label: t('Update to {version}…', { version: updateFor(resource).version }), icon: 'download', run: () => planAction(resource, 'update') }] : []),
      ...(error ? [] : M.authenticationActions(resource, data?.operations)).map(action => ({ label: authenticationLabel(action), icon: action === 'sign-out' ? 'log-out' : 'external-link', run: () => ['continue-sign-in', 'check-approval'].includes(action) ? authentication(resource) : planAction(resource, action) })),
      ...(error ? [] : M.lifecycleActions(resource, data?.operations)).map(({ action, ...item }) => ({ ...item, run: () => action === 'install' ? editor.open(resource, resource.id) : planAction(resource, action) })),
      ...(resource.domain === 'system' && resource.uninstalled && resource.removal?.softwareRemoved && !resource.removal.retainedPackages?.length ? [] : [{ label: resource.domain === 'user' ? t('Remove registration…') : resource.uninstalled ? t('Remove leftover software…') : t('Uninstall service…'), icon: 'trash-2', danger: true, run: () => planAction(resource, resource.domain === 'user' ? 'remove' : 'uninstall') }]),
    ] });
    const authenticationLabel = action => ({ 'sign-in': t('Sign in…'), 'continue-sign-in': t('Continue sign-in'), 'check-approval': t('Check device approval'), 'sign-out': t('Sign out…') })[action];
    const toolchainsContent = () => {
      const installed = rows().filter(item => item.domain === 'system' && item.artifact && !item.uninstalled);
      const system = data?.domains?.find(domain => domain.domain === 'system');
      if (!installed.length && ['rootless', 'storage-required'].includes(system?.code)) return '';
      if (data && !installed.length && !error && !blocked('system')) return '';
      return html`<section class="tc-section" aria-labelledby="service-runtimes-title"><div class="tc-section-head"><h2 class="tc-section-title" id="service-runtimes-title">${t('Service packages')}</h2></div><div class="tc-group">
        ${error || blocked('system') ? html`<div class="tc-card-body"><p class="tc-field-error" role="status">${installed.length ? t('Service package inventory is unavailable. Showing last-known installations.') : t('Service package inventory is unavailable. Open Plugins to retry.')}</p></div>` : ''}
        ${installed.length ? html`<div class="tc-list">${installed.flatMap(item => (item.artifact.manager === 'mise' ? item.artifact.components : [{ name: item.config.name, version: item.artifact.version }]).map(component => html`<div class="tc-row" data-key="service-runtime-${M.key(item)}-${component.name}"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('package')}</span><div class="tc-row-main"><div class="tc-row-title"><strong>${component.name}</strong><span class="tc-version">${component.version}</span></div><span class="tc-status">${item.artifact.manager === 'mise' ? 'Mise' : t('Legacy service installer')} · ${t('Used by {name}', { name: item.config.name })}</span></div><div class="tc-row-actions"><a class="tc-btn tc-btn--sm" href="#services/${encodeURIComponent(item.id)}" aria-label="${t('Manage {component} for {service}', { component: component.name, service: item.config.name })}">${t('Manage')}</a></div></div>`))}</div>` : !data && !error ? html`<div class="tc-empty tc-empty--compact" role="status"><span class="tc-spinner" aria-hidden="true"></span>${t('Reading service packages…')}</div>` : ''}
        <div class="tc-card-foot">${icon('info', 'tc-icon--sm')}<span>${t('Service packages use protected Mise storage. Manage updates and removal with the service that needs them; shared dependencies stay installed while in use. Existing installations can move to Mise from their service menu.')}</span></div>
      </div></section>`;
    };
    const serviceIcon = item => plugins.iconFor(item);
    const rowMarkup = resource => {
      const { observation, artifact, domain, config } = resource;
      const plugin = plugins.find(resource);
      const endpoints = plugin && config.endpoints?.map(e => e.protocol.toUpperCase() + ' · ' + e.port).join('   ');
      const description = observation?.reason || endpoints || (domain === 'user' ? M.command(resource) : !artifact ? resource.removal?.softwareRemoved ? t('Software removed · Settings and identity saved') : resource.uninstalled ? t('Stopped · Cached software and saved settings kept') : t('Not installed · Saved settings may remain') : '');
      const health = error || observation?.lastKnown ? null : observation?.state === 'stopped' ? t('Resumes on the next container start.') : domain === 'user' && config.health?.kind === 'process' ? t('No application health check configured.') : observation?.health?.message;
      return html`<div class="tc-row tc-service-row" data-key="svc-${M.key(resource)}" aria-busy="${String(busy.has(M.key(resource)))}">
        <span class="tc-tile tc-tile--icon" aria-hidden="true">${serviceIcon(resource)}</span>
        <div class="tc-row-main">
          <div class="tc-row-title"><button class="tc-service-name" type="button" aria-haspopup="dialog" data-service-action="inspect" data-domain="${domain}" data-id="${resource.id}">${config.name}</button>
            ${domain === 'user' && !plugin ? html`<span class="tc-badge">${t('Custom')}</span>` : artifact ? html`<span class="tc-version">${artifact.version}</span>` : ''}${badge(resource)}
          </div>
          ${domain === 'system' && resource.id === 'openssh' ? html`<span class="tc-hint">${th('SSH username: {user}', { user: html`<code>t3</code>` })}</span>` : ''}
          ${[description, networkingFor(resource)?.label, ['running', 'ready'].includes(observation?.state) && !observation?.health?.error && observation?.health?.ok !== false ? null : health].filter(Boolean).map(line => html`<span class="tc-hint tc-service-wrap">${line}</span>`)}
        </div><div class="tc-row-actions"><button class="tc-btn tc-btn--ghost tc-btn--icon" type="button" data-service-action="menu" data-domain="${resource.domain}" data-id="${resource.id}" data-key="svc-menu-${M.key(resource)}" aria-label="${t('Manage {name}', { name: resource.config.name })}" aria-haspopup="menu"${disabled(busy.has(M.key(resource)))}>${icon('ellipsis')}</button></div></div>`;
    };
    const domainStatus = domain => data?.domains?.find(item => item.domain === domain);
    const blocked = domain => domainStatus(domain)?.error;
    const deployment = () => {
      const snippet = 'services:\n  t3code:\n    volumes:\n      - t3-services:/var/lib/t3code/services\nvolumes:\n  t3-services:\n';
      const layer = Kit.open({ kind: 'center', panel: { class: 'tc-dialog tc-service-review', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'svc-storage-title' }, render: () => html`<div class="tc-service-dialog-head"><h2 class="tc-dialog-title" id="svc-storage-title">${t('Persistent service storage')}</h2></div><div class="tc-dialog-body"><p>${blocked('system') || t('System services need root-owned persistent storage and the root entrypoint.')}</p><p class="tc-hint">${t('Merge this volume into your existing Compose definition, preserving its current home, workspace, ports and settings. Recreate through your deployment manager, then return here. Copying this does not apply it.')}</p><pre class="tc-service-code">${snippet}</pre><p class="tc-hint">${t('Custom services use your existing T3 data home and remain available in supported rootless deployments.')}</p></div><div class="tc-dialog-foot"><button class="tc-btn" data-service-deployment="close" type="button">${tc('button', 'Close')}</button><button class="tc-btn tc-btn--primary" data-service-deployment="copy" type="button">${icon('copy')}${t('Copy volume example')}</button></div>` });
      layer.panel.addEventListener('click', event => { const button = event.target.closest('[data-service-deployment]'); if (!button) return; if (button.dataset.serviceDeployment === 'copy') Kit.copy(snippet, button, t('Volume example copied')); else layer.close(); });
    };
    const recover = () => pending ? html`<div class="tc-notice tc-notice--warn" role="status"><div class="tc-notice-body"><strong class="tc-notice-title">${t('A submission needs reconciliation')}</strong><span class="tc-notice-desc">${t('Recover its saved operation before creating another review.')}</span></div><button class="tc-btn tc-btn--sm" type="button" data-service-action="recover">${t('Check submission')}</button></div>` : '';
    const content = () => {
      if (!data && !error) return html`<div class="tc-empty" role="status"><span class="tc-spinner" aria-hidden="true"></span><span>${t('Reading services…')}</span></div>`;
      const registered = rows().filter(item => !item.uninstalled);
      const attention = registered.filter(item => M.attention(item) || ['failed', 'rolled-back'].includes(operation(item)?.state));
      const shown = (filter === 'attention' ? attention : registered).filter(item => M.matches(item, query));
      const recent = [...(data?.operations || [])].sort((a, b) => b.createdAt - a.createdAt).slice(0, 4);
      const unavailable = error || blocked('user') || blocked('system');
      const discover = filter === 'available';
      const selectedTab = discover ? 'available' : 'configured';
      const extras = discover || filter === 'attention' ? '' : plugins.extras(query);
      const paths = getStatus()?.paths;
      const persistence = paths && ['none', 'anonymous'].includes(paths.stateKind || paths.volumeKind);
      return html`${recover()}${persistence ? html`<div class="tc-notice tc-notice--warn"><div class="tc-notice-body"><strong class="tc-notice-title">${t('Keep your service registrations when recreating')}</strong><span class="tc-notice-desc">${paths.stateKind === 'none' || paths.volumeKind === 'none' ? t('Your T3 data is inside the container. Mount or reattach persistent storage before recreating. Installed tools and application data need persistent home or workspace storage too.') : t('Your T3 data is on an anonymous volume. Mount or reattach persistent storage before recreating. Installed tools and application data need persistent home or workspace storage too.')}</span></div><a class="tc-btn tc-btn--sm" href="#server">${t('Review storage')}</a></div>` : ''}${error ? html`<div class="tc-notice tc-notice--warn" role="alert"><div class="tc-notice-body"><strong class="tc-notice-title">${t('Current service status is unavailable')}</strong><span class="tc-notice-desc">${error} ${data ? t('Last-known values below may be stale.') : ''}</span></div><button class="tc-btn tc-btn--sm" type="button" data-service-action="refresh">${t('Retry')}</button></div>` : ''}
        ${['user', 'system'].filter(blocked).map(domain => domain === 'system' && domainStatus(domain).code === 'storage-required'
          ? html`<div class="tc-notice tc-notice--warn" role="alert"><div class="tc-notice-body"><strong class="tc-notice-title">${t('Persistent service storage')}</strong><span class="tc-notice-desc tc-service-wrap">${blocked(domain)}</span></div><button class="tc-btn tc-btn--sm" type="button" data-service-action="deployment">${t('Review requirement')}</button></div>`
          : html`<div class="tc-notice tc-notice--warn" role="alert"><div class="tc-notice-body"><strong class="tc-notice-title">${domain === 'user' ? t('Custom service management is unavailable') : t('System service management is unavailable')}</strong><span class="tc-notice-desc">${blocked(domain)} ${t('Last-known rows may be stale; existing services may still be running.')}</span></div><button class="tc-btn tc-btn--sm" type="button" data-service-action="refresh">${t('Retry')}</button></div>`)}
        <div class="tc-service-toolbar">
          <div class="tc-tabs" role="tablist" aria-label="${t('Plugins')}">${tabs.map(([id, label]) => html`<button class="tc-tab-button" type="button" role="tab" id="service-tab-${id}" aria-selected="${String(selectedTab === id)}" aria-controls="service-results" tabindex="${selectedTab === id ? 0 : -1}" data-service-action="filter" data-value="${id}">${label}</button>`)}</div>
          <label class="tc-sk-search tc-service-search">${icon('search')}<input id="service-search" class="tc-input" data-key="service-search-${selectedTab}" type="search" value="${discover ? pluginQuery : query}" placeholder="${t('Search plugins')}" aria-label="${t('Search plugins')}"></label>
          <button class="tc-btn tc-btn--sm" type="button" data-service-action="add" aria-haspopup="dialog">${icon('plus')}${t('Custom service…')}</button>
        </div>
        <div class="tc-service-workspace" data-key="service-workspace">
          <div class="tc-service-library">
            ${!discover && (attention.length || filter === 'attention') ? html`<div><button class="tc-btn tc-btn--sm" type="button" aria-pressed="${String(filter === 'attention')}" data-service-action="filter" data-value="${filter === 'attention' ? 'configured' : 'attention'}">${t('Needs attention')}<span class="tc-tab-count">${attention.length}</span></button></div>` : ''}
            ${editor.hasDraft() ? html`<div class="tc-notice tc-notice--info"><div class="tc-notice-body"><span class="tc-notice-desc">${t('Your custom service draft is kept in this console.')}</span></div><button class="tc-btn tc-btn--sm" type="button" data-service-action="resume">${t('Resume draft')}</button></div>` : ''}
            <div id="service-results" role="tabpanel" aria-labelledby="service-tab-${selectedTab}">${discover ? plugins.catalogue(pluginQuery) : shown.length ? html`<section class="tc-section"><h2 class="tc-section-title">${filter === 'attention' ? t('Needs attention') : t('Installed')} <span class="tc-tab-count">${shown.length}</span></h2><div class="tc-group"><div class="tc-list">${shown.map(rowMarkup)}</div></div></section>` : extras ? '' : unavailable ? html`<div class="tc-empty tc-empty--compact" role="status">${t('Status unavailable')}</div>` : html`<div class="tc-group"><div class="tc-empty"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('server-cog')}</span><strong class="tc-empty-title">${query ? t('No services match') : filter === 'attention' ? t('Nothing needs attention') : t('No services configured')}</strong><span class="tc-empty-desc">${query ? t('Try another name, command or tool.') : filter === 'attention' ? t('Installed') : t('Add an optional service, or manage a foreground command you already use.')}</span><button class="tc-btn" type="button" data-service-action="filter" data-value="available">${t('Discover')}</button></div></div>`}${extras}</div>
          </div>
          ${!discover && recent.length ? html`<section class="tc-section"><h2 class="tc-section-title">${t('Recent operations')}</h2><div class="tc-group">${recent.map(operationView)}</div></section>` : ''}
        </div>`;
    };
    const inspect = resource => {
      if (inspector?.domain === resource.domain && inspector?.id === resource.id) return;
      inspector?.layer.close('replaced');
      const view = { domain: resource.domain, id: resource.id, logs: null, logsError: null, paused: false, search: '', reading: false, layer: null };
      inspector = view;
      const current = () => row(view.domain, view.id) || resource;
      const readLogs = async () => {
        if (view.reading || inspector !== view) return;
        view.reading = true;
        const response = await api('/services/logs', { body: { domain: view.domain, id: view.id } });
        view.reading = false;
        if (inspector !== view) return;
        if (response.ok) { view.logs = response.data; view.logsError = null; } else view.logsError = response.error;
        view.layer.render();
      };
      const renderInspector = () => {
        const item = current(), state = M.state(item), authenticationActions = error ? [] : M.authenticationActions(item, data?.operations).filter(action => action !== 'sign-out'), actions = error ? [] : M.lifecycleActions(item, data?.operations).filter(item => item.action !== 'disable'), routes = (data?.routes || []).filter(route => route.service === item.id && route.serviceDomain === item.domain);
        const entries = view.logs?.entries.filter(entry => entry.text.toLowerCase().includes(view.search.toLowerCase()));
        return html`<div class="tc-insp-head"><span class="tc-tile tc-tile--icon" aria-hidden="true">${serviceIcon(item)}</span><div class="tc-insp-title"><h2 id="svc-inspector-title">${item.config.name}</h2><span class="tc-insp-meta">${item.domain === 'user' ? t('Custom · user account') : t('Managed system service')}</span></div><div class="tc-insp-actions"><button class="tc-btn tc-btn--sm" type="button" data-service-inspect="edit">${icon('pencil')}${tc('button', 'Edit')}</button><button class="tc-btn tc-btn--ghost tc-btn--icon" type="button" data-service-inspect="menu" aria-label="${t('Manage {name}', { name: item.config.name })}" aria-haspopup="menu">${icon('ellipsis')}</button><button class="tc-btn tc-btn--ghost tc-btn--icon" type="button" data-service-inspect="close" aria-label="${tc('button', 'Close')}">${icon('x')}</button></div></div>
          <div class="tc-insp-body"><div class="tc-service-column"><section class="tc-insp-section"><h3 class="tc-insp-label">${t('Status')} ${badge(item)}</h3><p class="tc-hint">${error || item.observation?.reason || item.observation?.health?.message || state.label}${item.observation?.at ? ' · ' + t('read {time}', { time: T3Model.relTime(item.observation.at, Date.now()) }) : ''}</p>${operationView(operation(item))}<div class="tc-service-inline">${authenticationActions.map(action => html`<button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-service-inspect="${action}">${authenticationLabel(action)}</button>`)}${actions.map(action => html`<button class="tc-btn tc-btn--sm" type="button" data-service-inspect="${action.action}">${action.label}</button>`)}</div></section>
          ${item.domain === 'user' ? html`<section class="tc-insp-section"><h3 class="tc-insp-label">${t('Command')}</h3><pre class="tc-service-code">${M.command(item)}</pre><dl class="tc-service-facts"><dt>${t('Directory')}</dt><dd><code>${item.config.cwd}</code></dd><dt>${t('Startup')}</dt><dd>${item.enabled ? t('Enabled') : t('Disabled')}</dd><dt>${t('Restart policy')}</dt><dd>${item.config.restart}</dd><dt>${t('Tools')}</dt><dd>${item.config.tools?.length ? item.config.tools.map(tool => tool.tool + '@' + tool.version).join(', ') : t('No mise dependencies declared')}</dd><dt>${t('Vault references')}</dt><dd>${Object.entries(item.config.secrets || {}).map(([name, id]) => name + ' → ' + id).join(', ') || t('None')}</dd></dl><p class="tc-hint">${t('This process shares your account permissions and container resources. A pinned tool version is not an application-data snapshot.')}</p></section>` : html`<section class="tc-insp-section"><h3 class="tc-insp-label">${t('Installation')}</h3><dl class="tc-service-facts"><dt>${t('Version')}</dt><dd>${item.artifact?.version || t('Not installed')}</dd><dt>${t('Architecture')}</dt><dd>${item.artifact?.arch || t('Unavailable')}</dd><dt>${t('Managed by')}</dt><dd>${item.artifact?.manager === 'mise' ? t('Mise · Protected service storage') : item.artifact ? t('Legacy service installer') : t('Not installed')}</dd><dt>${t('Included components')}</dt><dd>${item.artifact?.components?.map(component => component.name + '@' + component.version).join(', ') || item.artifact?.payloads?.map(payload => payload.name).join(', ') || t('Not installed')}</dd>${item.id === 'openssh' ? html`<dt>${t('SSH username')}</dt><dd><code>t3</code></dd><dt>${t('Listener')}</dt><dd><code>${item.config.listen}:${item.config.port}</code></dd><dt>${t('Host fingerprint')}</dt><dd><code>${item.details?.hostFingerprint || t('Not generated yet')}</code></dd><dt>${t('Incoming keys')}</dt><dd>${item.details?.keys?.map(key => key.fingerprint).join('\n') || t('Not checked yet')}</dd>` : ''}</dl><p class="tc-hint">${item.uninstalled ? item.removal?.softwareRemoved ? t('Software was removed. Saved settings and identity are kept for reinstall.') : t('This older uninstall kept cached software. Use Remove leftover software to reclaim it; settings and identity are kept.') : item.artifact?.manager === 'mise' ? t('Mise manages these packages in protected service storage. Updates and uninstall follow the service’s dependency references.') : t('This installation predates Mise service packages. Move packages to Mise from the service menu; the existing service is preserved until you apply the review.')}</p></section>`}
          </div><div class="tc-service-column">
          ${item.id === 'tailscale' && item.domain === 'system' ? html`<section class="tc-insp-section"><h3 class="tc-insp-label">${t('Networking')}</h3><strong>${networkingFor(item).label}</strong><p class="tc-hint">${networkingFor(item).message}</p><dl class="tc-service-facts"><dt>${t('Connection')}</dt><dd>${error || item.observation?.lastKnown ? t('Status unavailable') : ({ Running: t('Signed in'), NeedsLogin: t('Sign-in needed'), NeedsMachineAuth: t('Device approval needed'), Stopped: t('Disconnected') })[item.observation?.connection?.state] || t('Not checked')}</dd><dt>${t('Device name')}</dt><dd><code>${item.observation?.connection?.dnsName || item.config.hostname}</code></dd><dt>${t('Tailnet addresses')}</dt><dd><code>${item.observation?.connection?.ips?.join(', ') || t('Not assigned')}</code></dd><dt>${t('Incoming access')}</dt><dd>${t('Explicit published Services routes, subject to tailnet policy')}</dd>${M.exitNode(item) ? html`<dt>${t('Exit node')}</dt><dd>${error ? t('Status unavailable') : M.exitNode(item).label}</dd>` : ''}</dl><button class="tc-btn tc-btn--sm" type="button" data-service-inspect="connections">${t('Manage connections')}</button></section>` : ''}
          <section class="tc-insp-section"><h3 class="tc-insp-label">${t('Routes')}<span class="tc-spacer"></span>${item.config.endpoints?.length ? html`<button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-service-inspect="route">${icon('plus')}${t('Add route')}</button>` : ''}</h3>${routes.length ? routes.map(routeCard) : html`<p class="tc-hint">${t('No route configured. Declared ports do not publish this service. Use an existing network or explicitly configure a connector.')}</p>`}</section>
          </div><section class="tc-insp-section tc-service-output"><h3 class="tc-insp-label">${t('Logs')}<span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-service-inspect="logs">${tc('button', 'Refresh')}</button><button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" aria-pressed="${String(view.paused)}" data-service-inspect="pause">${view.paused ? t('Resume') : t('Pause')}</button></h3><label class="tc-sk-search">${icon('search')}<input class="tc-input" data-service-log-search data-key="service-log-search" value="${view.search}" type="search" placeholder="${t('Search logs')}" aria-label="${t('Search logs')}"></label>${view.logsError ? html`<p class="tc-field-error" role="alert">${view.logsError}</p>` : ''}<div class="tc-service-logs" tabindex="0" aria-label="${t('Bounded service logs')}">${entries?.length ? entries.map(entry => html`<div class="tc-service-log-line" data-key="${entry.runId}-${entry.stream}-${entry.sequence}"><span class="tc-hint">${entry.stream}</span><code>${entry.text}</code></div>`) : html`<p class="tc-hint">${entries ? view.search ? t('No matches') : t('Empty') : view.logsError ? '' : t('Reading logs…')}</p>`}</div><p class="tc-hint">${view.logs?.gap ? t('Showing the newest entries; older entries were omitted. Bounded history, separate output streams. Applications can print their own secrets.') : t('Bounded history, separate output streams. Applications can print their own secrets.')}</p></section></div>`;
      };
      view.layer = Kit.open({ kind: 'center', panel: { class: 'tc-dialog tc-service-inspector', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'svc-inspector-title' }, render: renderInspector, onClose: () => { if (inspector === view) inspector = null; clearInterval(logTimer); } });
      view.layer.panel.addEventListener('click', event => {
        const button = event.target.closest('[data-service-inspect]'); if (!button) return;
        const action = button.dataset.serviceInspect, item = current();
        if (action === 'close') view.layer.close();
        else if (action === 'edit' || action === 'install') { view.layer.close('edit'); void plugins.edit(item); }
        else if (action === 'menu') menu(item, button);
        else if (['continue-sign-in', 'check-approval'].includes(action)) { view.layer.close(); authentication(item); }
        else if (action === 'sign-in') { view.layer.close(); void planAction(item, action); }
        else if (action === 'connections') { view.layer.close(); go('access/connections'); }
        else if (action === 'logs') void readLogs();
        else if (action === 'pause') { view.paused = !view.paused; view.layer.render(); if (!view.paused) void readLogs(); }
        else if (action === 'route') void networkEditor('route', item);
        else void planAction(item, action);
      });
      view.layer.panel.addEventListener('input', event => { if (event.target.hasAttribute('data-service-log-search')) { view.search = event.target.value; view.layer.render(); } });
      const logTimer = setInterval(() => { if (!document.hidden && !view.paused) void readLogs(); }, 5000); void readLogs();
    };
    const plugins = SystemPluginLibrary({ api, installTool, getStatus, row, review, inspect, editor, blocked, deployment, paint });
    const routeCard = route => html`<div class="tc-service-route" data-key="svc-route-${route.id}"><div class="tc-service-inline"><strong>${route.name}</strong><span class="tc-badge">${({ 'client-reported': t('Client test reported'), 'client-test-needed': t('Client test needed'), blocked: t('Blocked'), 'service-not-ready': t('Service not ready') })[route.state] || t('Not checked')}</span></div><code class="tc-service-wrap">${route.host}:${route.port}</code>${route.client ? html`<div class="tc-service-copy"><pre class="tc-service-code">${route.client.command}</pre><button class="tc-btn tc-btn--ghost tc-btn--icon" type="button" data-service-action="copy-ssh" data-id="${route.id}" aria-label="${t('Copy SSH command')}">${icon('copy')}</button></div><p class="tc-hint">${th('Host fingerprint: {fingerprint}', { fingerprint: html`<code>${route.client.fingerprint || t('Unavailable; check SSH before connecting')}</code>` })}</p><p class="tc-hint">${route.client.note}</p><button class="tc-btn tc-btn--sm" type="button" data-service-action="copy-config" data-id="${route.id}">${icon('copy')}${t('Copy editor configuration')}</button>` : ''}<div class="tc-service-inline"><button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-service-action="route-observed" data-id="${route.id}">${t('Report client test')}</button><button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-service-action="route-remove" data-id="${route.id}">${t('Remove route…')}</button></div>${route.state === 'unknown' ? html`<p class="tc-hint">${t('Current route status is unavailable. These are last-known instructions; reconnect before relying on them.')}</p>` : route.verificationStale ? html`<p class="tc-hint">${t('Configuration changed since the last reported test. Test again from your client.')}</p>` : ''}</div>`;
    const networkEditor = async (kind, resource = null) => {
      let issue = null, preparing = false;
      const form = kind === 'connection' ? { name: '', provider: 'existing-network', notes: '' } : { name: t('{name} route', { name: resource.config.name }), serviceDomain: resource.domain, serviceId: resource.id, connection: data?.connections?.[0]?.id || '', endpoint: resource.config.endpoints?.[0]?.port || '', host: '', port: resource.config.endpoints?.[0]?.port || 2222, topology: 'host-mapping' };
      const field = (id, label, value, type = 'text') => html`<label class="tc-field"><span class="tc-label">${label}</span><input class="tc-input" data-service-network="${id}" value="${value}" type="${type}" autocomplete="off" spellcheck="false"></label>`;
      const renderNetwork = () => html`<div class="tc-service-dialog-head"><h2 class="tc-dialog-title" id="svc-network-title">${kind === 'connection' ? t('Add a connection') : t('Add a route')}</h2></div><div class="tc-dialog-body tc-service-form">${issue ? html`<div class="tc-notice tc-notice--danger" role="alert">${issue}</div>` : ''}${field('name', tc('field', 'Name'), form.name)}${kind === 'connection' ? html`<label class="tc-field"><span class="tc-label">${t('Connection owner')}</span><select class="tc-select" data-service-network="provider">${[['existing-network', t('Existing LAN, VPN or network')], ['host-tailscale', t('Tailscale on the host')], ['sidecar-cloudflare', t('Cloudflare on the host or a sidecar')], ['tailscale', t('Tailscale managed in Plugins')], ['cloudflared', t('Cloudflare managed in Plugins')]].map(([id, label]) => html`<option value="${id}"${selected(form.provider === id)}>${label}</option>`)}</select></label><p class="tc-hint">${t('Existing host and sidecar processes keep their current owner. Adding this registration does not install, sign in or start them.')}</p>` : html`<label class="tc-field"><span class="tc-label">${t('Connection')}</span><select class="tc-select" data-service-network="connection"><option value="">${t('Choose a configured connection')}</option>${(data.connections || []).map(item => html`<option value="${item.id}"${selected(form.connection === item.id)}>${item.name}</option>`)}</select></label>${!data.connections?.length ? html`<p class="tc-hint">${t('Add a connection from Access → Connections first. Existing networks are fully supported.')}</p>` : ''}<label class="tc-field"><span class="tc-label">${t('Service endpoint')}</span><select class="tc-select" data-service-network="endpoint">${resource.config.endpoints.map(item => html`<option value="${item.port}"${selected(Number(form.endpoint) === item.port)}>${item.protocol} · ${item.port}</option>`)}</select></label>${field('host', t('Hostname your client reaches'), form.host)}${field('port', t('Client port'), form.port, 'number')}<label class="tc-field"><span class="tc-label">${t('Topology')}</span><select class="tc-select" data-service-network="topology">${[['host-mapping', t('Host port mapping')], ['container-network', t('Container or sidecar network')], ['tailnet', t('Tailnet TCP route')], ['cloudflare', t('Cloudflare Access SSH')]].map(([id, label]) => html`<option value="${id}"${selected(form.topology === id)}>${label}</option>`)}</select></label><p class="tc-hint">${t('This saves the client route. Configure the matching host mapping, tailnet Serve forwarding or Cloudflare SSH origin and Access policy with its owner. T3 Connect and HTTP quick tunnels do not carry raw SSH.')}</p>`}</div><div class="tc-dialog-foot"><button class="tc-btn" type="button" data-service-network-action="cancel"${disabled(preparing)}>${t('Cancel')}</button><button class="tc-btn tc-btn--primary" type="button" data-service-network-action="review"${disabled(preparing)}>${preparing ? t('Checking…') : t('Review changes')}</button></div>`;
      const layer = Kit.open({ kind: 'center', panel: { class: 'tc-dialog tc-service-review', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'svc-network-title' }, render: renderNetwork, backdrop: 'ignore' });
      layer.panel.addEventListener('input', event => { const name = event.target.dataset.serviceNetwork; if (name) form[name] = ['port', 'endpoint'].includes(name) ? Number(event.target.value) : event.target.value; });
      layer.panel.addEventListener('click', async event => {
        const action = event.target.closest('[data-service-network-action]')?.dataset.serviceNetworkAction;
        if (preparing) return; if (action === 'cancel') return layer.close(); if (action !== 'review') return;
        preparing = true; issue = null; layer.render();
        const response = await api('/services/plan', { body: { domain: 'user', action: kind + '-save', expectedRevision: 0, configuration: form } });
        preparing = false;
        if (!response.ok) { issue = response.error; layer.render(); return; }
        layer.render(); if (await review(response.data, 'user')) layer.close('applied');
      });
    };
    const sshContent = () => {
      const ssh = row('system', 'openssh');
      if (!data) return html`<div class="tc-empty" role="status"><span class="tc-spinner" aria-hidden="true"></span><span>${t('Reading SSH setup…')}</span></div>`;
      return html`${recover()}${blocked('system') ? html`<div class="tc-notice tc-notice--warn"><div class="tc-notice-body"><strong class="tc-notice-title">${t('SSH needs a deployment change')}</strong><span class="tc-notice-desc">${blocked('system')}</span></div><button class="tc-btn tc-btn--sm" type="button" data-service-action="deployment">${t('Review requirement')}</button></div>` : ''}${ssh ? html`<div class="tc-group">${rowMarkup(ssh)}</div>${operationView(operation(ssh))}<section class="tc-section"><div class="tc-section-head"><h2 class="tc-section-title">${t('Client routes')}</h2><button class="tc-btn tc-btn--sm" type="button" data-service-action="route-add" data-domain="system" data-id="openssh">${icon('plus')}${t('Add route')}</button></div>${(data.routes || []).filter(route => route.service === 'openssh' && route.serviceDomain === 'system').map(routeCard)}<p class="tc-hint">${t('Local readiness checks the SSH listener. Test from your client to establish the complete network path.')}</p></section>` : html`<div class="tc-group"><div class="tc-empty"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('terminal')}</span><strong class="tc-empty-title">${t('Connect from your terminal or editor')}</strong><span class="tc-empty-desc">${t('Install SSH when you need it. Use your own public key and choose how this server is reached.')}</span><button class="tc-btn tc-btn--primary" type="button" data-service-action="configure" data-id="openssh">${t('Set up SSH')}</button></div></div>`}`;
    };
    const connectionsContent = () => html`<section class="tc-section" data-key="svc-connections" aria-labelledby="svc-connections-title"><div class="tc-section-head"><h2 class="tc-section-title" id="svc-connections-title">${t('Service connections')}</h2><button class="tc-btn tc-btn--sm" type="button" data-service-action="connection-add">${icon('plus')}${t('Add connection')}</button></div><div class="tc-group">${data?.connections?.length ? html`<div class="tc-list">${data.connections.map(item => html`<div class="tc-row" data-key="svc-connection-${item.id}"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('waypoints')}</span><div class="tc-row-main"><div class="tc-row-title"><span class="tc-row-name tc-truncate" title="${item.name}">${item.name}</span></div><span class="tc-status">${item.ownership === 'external' ? t('Managed outside this container') : t('Managed in Plugins')} · ${item.state}</span></div><button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-service-action="connection-remove" data-id="${item.id}">${t('Remove…')}</button></div>`)}</div>` : html`<div class="tc-empty tc-empty--compact"><span class="tc-empty-desc">${t('No service connections registered.')}</span></div>`}<div class="tc-card-foot">${icon('info', 'tc-icon--sm')}<span>${th('Use an existing host, sidecar or network, or install a managed connector in Plugins. T3 Connect above serves the T3 app. {link}', { link: html`<a class="tc-foot-link" href="#services/available" data-nav="services">${t('Browse optional connectors')}</a>` })}</span></div></div></section>`;
    document.addEventListener('click', async event => {
      const button = event.target.closest('[data-service-action]'); if (!button || button.disabled) return;
      const action = button.dataset.serviceAction, id = button.dataset.id, domain = button.dataset.domain, resource = row(domain, id);
      if (action === 'add') return editor.open();
      if (action === 'plugin') return plugins.open(id, button);
      if (action === 'reload-plugins') return plugins.load();
      if (action === 'resume') return editor.resume();
      if (action === 'configure') return ['openssh', 'tailscale', 'cloudflared'].includes(id) && blocked('system') ? deployment() : editor.open(row('system', id), id);
      if (action === 'deployment') return deployment();
      if (action === 'inspect' && resource) return inspect(resource);
      if (action === 'menu' && resource) return menu(resource, button);
      if (action === 'filter') { filter = button.dataset.value; paint(); go('services/' + filter); return; }
      if (action === 'refresh') return refresh();
      if (action === 'access-tab') { go(button.dataset.value === 'devices' ? 'access' : 'access/' + button.dataset.value); return; }
      if (action === 'connection-add') return networkEditor('connection');
      if (action === 'route-add' && resource) return networkEditor('route', resource);
      if (['copy-ssh', 'copy-config'].includes(action)) { const route = data.routes.find(item => item.id === id); if (route?.client) Kit.copy(action === 'copy-ssh' ? route.client.command : route.client.config, button, t('Client configuration copied')); return; }
      if (action === 'recover' && pending) {
        button.disabled = true;
        const response = await api('/services/apply', { body: pending });
        if (response.ok) { persist(null); await refresh(); } else { Kit.toast(response.error, { tone: 'danger' }); button.disabled = false; }
        return;
      }
      if (['connection-remove', 'route-remove', 'route-observed'].includes(action)) {
        const item = (action.startsWith('connection') ? data.connections : data.routes).find(entry => entry.id === id); if (!item) return;
        if (action === 'route-observed' && !await Kit.confirm({ title: t('Report a successful client test?'), body: t('Only continue after connecting from your own client and checking the host fingerprint. This is recorded as your report, not an automated external reachability check.'), confirm: t('Report success') })) return;
        const response = await api('/services/plan', { body: { domain: 'user', action: action === 'route-observed' ? 'client-observed' : action, id, expectedRevision: item.revision, ...(action === 'route-observed' ? { configuration: { reported: true } } : {}) } });
        if (response.ok) await review(response.data, 'user'); else Kit.toast(response.error, { tone: 'danger' });
      }
    });
    document.addEventListener('input', event => { if (event.target.id === 'service-search') { if (filter === 'available') pluginQuery = event.target.value; else query = event.target.value; paint(); } });
    document.addEventListener('keydown', event => {
      if (event.target.getAttribute('role') !== 'tab' || !event.target.hasAttribute('data-service-action') || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const nodes = [...event.target.closest('[role=tablist]').querySelectorAll('[role=tab]')], at = nodes.indexOf(event.target), index = event.key === 'Home' ? 0 : event.key === 'End' ? nodes.length - 1 : (at + (event.key === 'ArrowRight' ? 1 : -1) + nodes.length) % nodes.length;
      event.preventDefault(); nodes[index].click(); nodes[index].focus();
    });
    return { toolInstalled: id => {
        if (plugins.isService(id)) void plugins.open(id);
        else { query = ''; go('services/configured'); }
      }, content, sshContent, connectionsContent, toolchainsContent, accessTab,
      accessTabs: () => html`<div class="tc-tabs" data-key="access-tabs" role="tablist" aria-label="${t('Access')}">${accessTabs.map(([id, label]) => html`<button class="tc-tab-button" type="button" role="tab" aria-controls="access-tabpanel" aria-selected="${String(accessTab() === id)}" tabindex="${accessTab() === id ? 0 : -1}" data-service-action="access-tab" data-value="${id}">${label}</button>`)}</div>`,
      activate: (entered = false) => {
        // Navigation owns the editor entry. Background status reads may refresh
        // this page while its editor, draft or review is still open.
        if (entered) { openEditorOnReady = location.hash.split('/')[1] === 'new'; lastDeep = null; }
        if (!getStatus()) return;
        if (!data && !loading || !inFlight) void refresh();
        const part = location.hash.split('/')[1];
        if (location.hash.split('/')[0] === '#services') {
          filter = ['attention', 'available'].includes(part) ? part : 'configured';
          if (entered || !plugins.started()) void plugins.load();
        }
        if (openEditorOnReady) { openEditorOnReady = false; void editor.open(); }
        schedule();
      },
      beforeNavigate: () => editor.beforeNavigate(), focusSearch: () => document.getElementById('service-search')?.focus(), count: () => rows().length,
      paletteItems: () => [{ id: 'service-new', title: t('Add a custom service'), route: 'services/new', meta: t('Plugins · foreground user command'), terms: ['mise daemon service'], icon: 'server-cog' }] };
  };
  return { create, accessTab };
})();
