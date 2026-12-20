// One gateway in full: its agents, how it's reached, its limits, and each model with
// the agents that get it.
const T3GatewayInspector = (() => {
  'use strict';
  const { html, raw, icon } = Kit, S = T3GatewayModel, M = T3Model;
  const disabled = value => value ? raw(' disabled') : '';
  const MODEL_ROWS = 120;
  const quotaDate = value => T3I18n.locale === 'en' ? new Date(value).toLocaleString()
    : T3I18n.dateTime(value, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });

  const create = ctx => {
    let active = null;
    const close = reason => { active?.layer.close(reason); };
    const repaint = () => {
      if (!active || active.layer.closed) return;
      if (!ctx.gateway(active.id)) return close('removed');
      active.layer.panel.classList.toggle('tc-sheet--bottom', Kit.isPhone());
      active.layer.render(); sync();
    };
    const sync = () => {
      for (const input of active?.layer.panel.querySelectorAll('[data-gw-inspect-field]') || []) {
        const value = active[input.dataset.gwInspectField] ?? '';
        if (input.value !== value) input.value = value;
      }
    };
    const open = id => {
      if (active?.id === id) return repaint();
      close('replaced');
      const view = { id, query: '', manualDraft: '', error: null, busy: null };
      active = view;
      const row = () => ctx.gateway(id);
      const action = (name, label, options = {}) => html`<button class="tc-btn ${options.primary ? 'tc-btn--primary' : options.ghost ? 'tc-btn--ghost' : ''} tc-btn--sm" type="button" data-key="gw-insp-${name}" data-gw-inspect="${name}"${disabled(options.disabled)}>${options.icon ? icon(options.icon) : ''}${label}</button>`;
      const agentTile = agentId => html`<span class="tc-tile tc-tile--mark tc-tile--xs" aria-hidden="true">${raw(T3C.agentMark(agentId))}</span>`;

      const banner = gateway => {
        const state = S.gatewayState(gateway, Date.now(), M.relTime), check = gateway.check;
        return html`<div class="tc-cred-result"><div class="tc-cred-banner" data-tone="${state.tone === 'info' ? '' : state.tone}" role="status">${state.busy ? html`<span class="tc-spinner" aria-hidden="true"></span>` : icon(state.tone === 'ok' ? 'circle-check' : state.tone ? 'circle-alert' : 'circle-dashed')}<div class="tc-cred-banner-text"><strong>${state.label}</strong>${[check?.ok === false ? check.hint : state.desc].filter(Boolean).map(line => html`<span>${line}</span>`)}</div>${view.busy === 'test' ? html`<span class="tc-spinner" aria-hidden="true"></span>` : html`${check?.code === 'unauthorized' ? action('replace-key', t('Replace key…')) : ''}${action('test', check?.ok === false ? t('Test again') : tc('button', 'Test'))}`}</div></div>`;
      };

      // ---- agents ------------------------------------------------------------------
      const agentRow = (gateway, agent) => {
        const meta = S.agentOf(agent.id), state = S.agentState(agent), present = ctx.installed(agent.id), blocked = !agent.connected && (!agent.offered || !present), key = gateway.id + ':' + agent.id, pending = ctx.isBusy(key) || ctx.isBusy(gateway.id + ':apply');
        const note = !agent.connected ? !present ? t('Not installed') : !agent.offered ? t('This gateway has no {protocol}', { protocol: S.protocolShort(meta.protocol) }) : t('Not using this gateway') : agent.state === 'ready' ? S.models(agent.models) + ' · ' + S.protocolShort(meta.protocol) : state.label;
        return html`<div class="tc-gw-agent" data-key="gw-insp-agent-${agent.id}" data-off="${String(!agent.connected)}" data-tone="${agent.connected && state.tone !== 'ok' ? state.tone : ''}">
          ${agentTile(agent.id)}
          <span class="tc-row-main"><span class="tc-avail-name">${agent.connected ? agent.displayName : meta.name}</span><span class="tc-avail-note" title="${agent.detail || ''}">${note}</span></span>
          ${agent.connected && agent.id !== 'opencode' ? html`<div class="tc-seg" role="group" aria-label="${t('Models for {agent}', { agent: meta.name })}">${[['compatible', tc('models', 'Compatible')], ['all', tc('models', 'All')]].map(([scope, label]) => html`<button type="button" data-key="gw-scope-${agent.id}-${scope}" data-gw-inspect="scope" data-agent="${agent.id}" data-scope="${scope}" aria-pressed="${String((agent.scope || 'compatible') === scope)}"${disabled(pending)}>${label}</button>`)}</div>` : ''}
          ${pending ? html`<span class="tc-spinner" aria-hidden="true"></span>` : html`<button class="tc-switch" type="button" role="switch" data-key="gw-switch-${agent.id}" aria-checked="${String(agent.connected)}" aria-label="${t('Use {gateway} for {agent}', { gateway: gateway.name, agent: meta.name })}" data-gw-inspect="toggle" data-agent="${agent.id}"${disabled(blocked)}></button>`}
        </div>`;
      };
      const agents = gateway => html`<section class="tc-insp-section" data-key="gw-agents"><h3 class="tc-insp-label">${t('Agents')}</h3><div class="tc-group tc-gw-agents">${gateway.agents.map(agent => agentRow(gateway, agent))}</div>${gateway.agents.some(agent => agent.connected && agent.id !== 'opencode') ? html`<p class="tc-hint">${t('{compatible} shows the models an agent is made for. {all} shows everything this gateway offers, for one that translates between formats.', { compatible: tc('models', 'Compatible'), all: tc('models', 'All') })}</p>` : ''}</section>`;

      // ---- connection --------------------------------------------------------------
      const protocols = gateway => Object.entries(gateway.check?.protocols || {}).map(([protocol, state]) => html`<li data-tone="${state === 'available' ? 'ok' : state === 'missing' ? 'muted' : 'warn'}">${icon(state === 'available' ? 'check' : state === 'missing' ? 'x' : 'triangle-alert')}<span>${S.protocolName(protocol)}</span></li>`);
      const keyLine = gateway => gateway.key.state === 'none' ? tc('status', 'None') : gateway.key.state === 'missing'
        ? html`<span class="tc-warnline">${t('{key} is no longer in the Vault', { key: gateway.key.credentialId })}</span>`
        : html`<a class="tc-cred-link" href="#vault/${gateway.key.credentialId}" data-gw-inspect="vault" data-key="gw-insp-vault">${gateway.key.credentialId}</a>`;
      const connection = gateway => html`<section class="tc-insp-section" data-key="gw-connection"><h3 class="tc-insp-label">${t('Connection')}</h3><dl class="tc-group tc-pathlist tc-gw-facts">
        <dt>${tc('field', 'Address')}</dt><dd><code>${gateway.url}</code></dd>
        ${S.presetOf(gateway.preset)?.id !== 'custom' ? html`<dt>${tc('field', 'Type')}</dt><dd>${S.presetOf(gateway.preset)?.name}</dd>` : ''}
        <dt>${t('API key')}</dt><dd class="tc-gw-keyline"><span>${keyLine(gateway)}</span>${action('replace-key-row', t('Replace…'), { ghost: true })}</dd>
        ${gateway.check?.ms ? html`<dt>${t('Latency')}</dt><dd>${t('{ms} ms', { ms: T3I18n.number(gateway.check.ms, { useGrouping: false }) })}</dd>` : ''}
        ${protocols(gateway).length ? html`<dt>${t('Offers')}</dt><dd><ul class="tc-gw-routes">${protocols(gateway)}</ul></dd>` : ''}
      </dl></section>`;

      // ---- limits ------------------------------------------------------------------
      const account = entry => html`<li class="tc-gw-account" data-key="gw-account-${entry.id}">${entry.driver === 'codex' || entry.driver === 'claudeAgent' ? agentTile(entry.driver === 'codex' ? 'codex' : 'claude') : html`<span class="tc-tile tc-tile--icon tc-tile--xs" aria-hidden="true">${icon('gauge')}</span>`}<div class="tc-row-main"><span class="tc-avail-name" title="${entry.email || entry.id}">${entry.email || entry.id}</span><span class="tc-avail-note">${[S.quotaProvider(entry.driver), entry.plan].filter(Boolean).join(' · ')}</span>
        ${entry.unavailable || !entry.windows.length ? html`<p class="tc-gw-quota-message">${entry.unavailable?.message || t('Quota is unavailable for this account.')}</p>` : html`<ul class="tc-gw-windows">${entry.windows.map(window => html`<li data-key="gw-window-${window.id}"><span>${window.label}</span><strong>${S.quotaLeft(window)}</strong><span class="tc-muted">${window.resetsAt ? html`<time datetime="${window.resetsAt}" title="${quotaDate(window.resetsAt)}">${S.resetLine(window)}</time>` : S.resetLine(window)}</span></li>`)}</ul>`}
      </div></li>`;
      const limits = gateway => {
        const held = gateway.limits;
        if (!held?.supported) return '';
        const state = S.limitsState(held), off = held.state === 'off', busy = ctx.isBusy(gateway.id + ':limits') || view.busy === 'quota';
        return html`<section class="tc-insp-section" data-key="gw-limits"><h3 class="tc-insp-label">${t('Usage limits')}<span class="tc-spacer"></span>${held.checkedAt ? html`<span class="tc-hint">${t('Read {time}', { time: M.relTime(held.checkedAt, Date.now()) })}</span>` : ''}${!off && held.owned ? action('replace-limits', t('Replace key…'), { ghost: true }) : ''}</h3>
          ${off ? html`<div class="tc-group tc-gw-limits-empty"><span class="tc-tile tc-tile--icon tc-tile--xs" aria-hidden="true">${icon('gauge')}</span><span class="tc-row-main"><span class="tc-avail-name">${t('See what’s left on each account')}</span><span class="tc-avail-note">${t('Shows account quota and reset times under Usage → Limits in {product}. Needs its management key.', { product: 'T3 Code' })}</span></span>${action('setup-limits', t('Set up…'))}</div>`
            : html`<div class="tc-group tc-gw-limits">
              ${held.accounts.length && ['error', 'partial', 'unavailable', 'paused'].includes(held.state) ? html`<p class="tc-gw-limits-note" role="status">${state.label}${held.detail ? ': ' + held.detail : ''}</p>` : ''}
              ${held.accounts.length ? html`<ul class="tc-gw-accounts">${held.accounts.map(account)}</ul>` : html`<p class="tc-gw-limits-note">${state.busy ? html`<span class="tc-spinner" aria-hidden="true"></span>` : ''}${state.desc || state.label}</p>`}
              <div class="tc-card-foot"><span>${held.owned ? t('Shown under Usage → Limits.') : t('Managed in {product}’s settings.', { product: 'T3 Code' })}</span><span class="tc-spacer"></span>${held.state !== 'paused' ? action('quota', view.busy === 'quota' ? t('Refreshing…') : t('Refresh limits'), { ghost: true, disabled: busy }) : ''}${held.owned ? html`<button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-key="gw-insp-remove-limits" data-gw-inspect="remove-limits"${disabled(busy)}>${t('Stop showing')}</button>` : ''}</div>
            </div>`}
        </section>`;
      };

      // ---- models ------------------------------------------------------------------
      const modelRow = (gateway, entry) => {
        const users = gateway.agents.filter(agent => agent.connected && agent.modelIds?.includes(entry)), manual = gateway.models.manual.includes(entry);
        return html`<li data-key="gw-model-${entry}"><code title="${entry}">${entry}</code>${manual ? html`<span class="tc-badge">${tc('status', 'Added')}</span><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--xs" type="button" data-key="gw-unmanual-${entry}" data-gw-inspect="unmanual" data-id="${entry}" aria-label="${t('Remove {model}', { model: entry })}">${icon('x')}</button>` : ''}<span class="tc-agent-stack" title="${users.length ? t('In the picker for {agents}', { agents: S.listOf(users.map(agent => S.agentOf(agent.id).name)) }) : t('Not in any agent’s picker')}">${users.map(agent => agentTile(agent.id))}</span></li>`;
      };
      const models = gateway => {
        const ids = [...gateway.models.ids, ...gateway.models.manual.filter(entry => !gateway.models.ids.includes(entry))], text = view.query.trim().toLowerCase();
        const matched = text ? ids.filter(entry => entry.toLowerCase().includes(text)) : ids, fresh = S.newModels(gateway), capped = matched.slice(0, MODEL_ROWS);
        return html`<section class="tc-insp-section" data-key="gw-models"><h3 class="tc-insp-label">${t('Models')}<span class="tc-spacer"></span><span class="tc-hint">${gateway.models.at ? t('Read {time}', { time: M.relTime(gateway.models.at, Date.now()) }) : t('Added by hand')}</span>${action('refresh', view.busy === 'refresh' ? t('Refreshing…') : tc('button', 'Refresh'), { ghost: true, icon: 'refresh-cw', disabled: view.busy === 'refresh' })}</h3>
          ${fresh.added.length || fresh.removed.length || fresh.changed?.length ? html`<p class="tc-hint tc-gw-fresh" role="status">${icon('sparkles', 'tc-icon--sm')}<span>${t('{changes} since this was read. Refresh to apply.', { changes: S.modelChanges(fresh) })}</span></p>` : ''}
          ${ids.length > 8 ? html`<label class="tc-sk-search tc-gw-model-search" for="gw-model-search">${icon('search')}<input class="tc-input" id="gw-model-search" data-gw-inspect-field="query" data-key="gw-model-search" type="search" autocomplete="off" spellcheck="false" placeholder="${S.modelCount(ids.length, tn(ids.length, 'Search {count} model', 'Search {count} models'))}" aria-label="${t('Search models')}"></label>` : ''}
          ${ids.length ? capped.length ? html`<div class="tc-gw-model-groups" data-key="gw-model-list">${S.modelGroups(capped).map(group => html`<div class="tc-group" data-key="gw-family-${group.id}"><div class="tc-gw-family"><span>${group.name}</span><span>${T3I18n.number(group.models.length)}</span></div><ul class="tc-gw-models">${group.models.map(entry => modelRow(gateway, entry))}</ul></div>`)}</div>${matched.length > capped.length ? html`<p class="tc-hint">${t('Showing {shown} of {total}. Search to narrow them down.', { shown: T3I18n.number(capped.length), total: T3I18n.number(matched.length, { useGrouping: false }) })}</p>` : ''}` : html`<p class="tc-hint">${t('No models match.')}</p>` : html`<p class="tc-hint">${t('This gateway doesn’t list its models. Add the ones you use.')}</p>`}
          ${gateway.agents.some(agent => agent.connected) ? html`<p class="tc-hint">${t('Applying model changes can restart connected agents and stop running turns.')}</p>` : ''}
          <div class="tc-gw-manual"><input class="tc-input tc-input--mono" id="gw-manual" data-gw-inspect-field="manualDraft" data-key="gw-manual" type="text" autocomplete="off" spellcheck="false" autocapitalize="off" placeholder="${t('Add a model ID')}" aria-label="${t('Add a model ID')}">${action('manual', tc('button', 'Add'), { disabled: view.busy === 'manual' })}</div>
        </section>`;
      };

      const render = () => {
        const gateway = row(); if (!gateway) return '';
        const added = gateway.createdAt ? t('added {time}', { time: M.relTime(gateway.createdAt, Date.now()) }) : '', type = S.presetOf(gateway.preset)?.id === 'custom' ? '' : S.presetOf(gateway.preset)?.name;
        return html`<div class="tc-insp-head">${ctx.tile(gateway)}<div class="tc-insp-title"><h2 id="gw-inspect-title" title="${gateway.name}">${gateway.name}</h2><span class="tc-insp-meta">${[type, added].filter(Boolean).join(' · ') || gateway.host}</span></div>
          <div class="tc-insp-actions">${action('edit', tc('button', 'Edit'), { icon: 'pencil' })}<button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-key="gw-insp-menu" data-gw-inspect="menu" aria-label="${t('More for {name}', { name: gateway.name })}" aria-haspopup="menu">${icon('ellipsis')}</button><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-key="gw-insp-close" data-gw-inspect="close" aria-label="${tc('button', 'Close')}">${icon('x')}</button></div></div>
          <div class="tc-insp-body">${view.error ? html`<div class="tc-notice tc-notice--danger" role="alert" data-key="gw-insp-error">${icon('circle-alert')}<div class="tc-notice-body"><strong class="tc-notice-title">${t('That didn’t finish')}</strong><span class="tc-notice-desc">${view.error}</span></div></div>` : ''}${banner(gateway)}${agents(gateway)}${connection(gateway)}${limits(gateway)}${models(gateway)}</div>`;
      };
      view.layer = Kit.open({ kind: 'sheet', returnTo: document.activeElement, render,
        panel: { class: 'tc-sheet tc-skill-inspector tc-mcp-inspector tc-gw-inspector' + (Kit.isPhone() ? ' tc-sheet--bottom' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'gw-inspect-title' },
        // However it closed, the link is unused again: a navigation can close what the link opened.
        onClose: reason => { if (active === view) active = null; ctx.inspectorClosed(); if (reason !== 'route' && location.hash === '#gateways/' + id) history.replaceState(null, '', '#gateways'); } });
      const panel = view.layer.panel;
      const withBusy = async (name, work) => {
        view.busy = name; view.error = null; repaint();
        const response = await work().catch(() => null);
        view.busy = null;
        if (response && !response.ok) view.error = response.error;
        repaint();
        return response;
      };
      const saveManual = list => withBusy('manual', () => ctx.change(id + ':apply', '/gateways/save', { id, gateway: { manual: list } }));
      panel.addEventListener('input', event => {
        const name = event.target.dataset.gwInspectField;
        if (!name) return;
        view[name] = event.target.value;
        if (name === 'query') repaint();
      });
      panel.addEventListener('keydown', event => {
        if (event.key === 'Enter' && event.target.id === 'gw-manual') { event.preventDefault(); panel.querySelector('[data-gw-inspect="manual"]')?.click(); }
      });
      panel.addEventListener('click', async event => {
        const button = event.target.closest('[data-gw-inspect]');
        if (!button || button.disabled) return;
        const gateway = row(), name = button.dataset.gwInspect;
        if (name === 'close') return close('close');
        if (!gateway) return;
        if (name === 'vault') return close('route');
        if (name === 'test') return void withBusy('test', () => ctx.testSaved(id).then(() => null));
        if (name === 'edit') { close('edit'); return void ctx.edit(id); }
        if (name === 'replace-key' || name === 'replace-key-row') { close('edit'); return void ctx.replaceKey(id); }
        if (name === 'setup-limits' || name === 'replace-limits') { close('edit'); return void ctx.edit(id, { limits: true }); }
        if (name === 'remove-limits') return void ctx.removeLimits(id);
        if (name === 'quota') return void withBusy('quota', () => ctx.change(id + ':quota', '/gateways/limits/refresh', { id }));
        // Toasts stay hidden behind this panel, so what goes wrong here is said here.
        if (name === 'toggle') return void withBusy('toggle', () => ctx.toggle(id, button.dataset.agent, button.getAttribute('aria-checked') !== 'true'));
        if (name === 'scope') { if (button.getAttribute('aria-pressed') !== 'true') void withBusy('scope', () => ctx.scope(id, button.dataset.agent, button.dataset.scope)); return; }
        if (name === 'menu') return Kit.menu(button, { label: t('More for {name}', { name: gateway.name }), head: gateway.name, items: [
          { label: t('Copy address'), icon: 'copy', run: () => Kit.copy(gateway.url, button, t('Address copied')) },
          { sep: true }, { label: t('Remove…'), icon: 'trash-2', danger: true, run: () => ctx.remove(id) },
        ] });
        if (name === 'refresh') { const response = await withBusy('refresh', () => ctx.change(id + ':apply', '/gateways/models', { id })); if (response) ctx.reportFailures(response); return; }
        if (name === 'manual') {
          const entry = view.manualDraft.trim();
          if (!entry) return;
          if (gateway.models.manual.includes(entry) || gateway.models.ids.includes(entry)) { view.error = t('{model} is already listed.', { model: entry }); return repaint(); }
          const response = await saveManual([...gateway.models.manual, entry]);
          if (response?.ok) { view.manualDraft = ''; repaint(); }
          return;
        }
        if (name === 'unmanual') return void saveManual(gateway.models.manual.filter(entry => entry !== button.dataset.id));
      });
      sync();
    };
    return { open, close, repaint };
  };
  return { create };
})();
