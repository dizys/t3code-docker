const SystemPluginLibrary = ({ api, installTool, getStatus, row, review, inspect, editor, blocked, deployment, paint }) => {
  const { html, icon, raw } = Kit;
  const groups = [
    [t('Network'), ['managed']],
    [t('Development'), ['preview', 'service']],
    [t('Tools'), ['tool']],
  ];
  const icons = {
    tailscale: 'waypoints',
    cloudflared: 'cloud',
    openssh: 'terminal',
    playwright: 'monitor',
    'http-preview': 'globe',
    mailpit: 'server',
  };
  const resource = (p) => (p.adapter === 'managed' ? row('system', p.id) : row('user', 'plugin-' + p.id));
  let refreshAt = 0;
  let systemPlugins = [],
    started = false,
    loading = false,
    issue = '',
    source = '';
  const load = async () => {
    if (loading || (systemPlugins.length && Date.now() < refreshAt)) return;
    started = true;
    loading = true;
    issue = '';
    paint();
    const response = await api('/system-plugins');
    loading = false;
    if (!response.ok) issue = response.error;
    else {
      systemPlugins = response.data.plugins;
      source = response.data.source;
      refreshAt = Date.now() + (source === 'fallback' ? 60000 : 3600000);
      if (!systemPlugins.length) issue = t('No plugins found');
    }
    paint();
  };
  const find = (item) =>
    systemPlugins.find(
      (p) =>
        ['preview', 'service'].includes(p.adapter) && resource(p) === item && item.config.env?.T3_SYSTEM_PLUGIN === p.id,
    );
  const iconFor = (item) => icon(icons[item.domain === 'system' ? item.id : find(item)?.id] || 'terminal');
  const commandArgs = (p, values) => p.adapter === 'service'
    ? Object.entries(p.ports).flatMap(([key, spec]) => [spec.flag, '127.0.0.1:' + Number(values[key])])
    : ['-m', 'http.server', String(Number(values.port)), '--bind', '127.0.0.1'];
  const edit = (item) => {
    const plugin = find(item);
    return plugin ? settings(plugin, item) : editor.open(item);
  };
  const toolButton = (id) =>
    html`<button type="button" class="tc-btn tc-btn--sm" data-cmd="package.add" data-id="${id}">
      ${icon('download')}${tc('button', 'Install')}
    </button>`;
  const packages = () => (getStatus()?.packages || []).filter((t) => t.installed);
  const extras = (query) => {
    const status = getStatus();
    const items = systemPlugins
      .filter((p) => p.adapter === 'tool')
      .map((p) => ({ ...p, version: packages().find((t) => t.id === p.id)?.version }));
    if (status?.browser?.chromium && status.browser.playwrightMcp)
      items.push({ id: 'playwright', name: 'Playwright MCP', version: status.browser.playwrightMcp });
    const visible = items.filter((p) => p.version && p.name.toLowerCase().includes(query.toLowerCase()));
    return visible.length
      ? html`<section class="tc-section tc-system-plugin-extras">
          <h2 class="tc-section-title">${t('Tools')}</h2>
          <div class="tc-group">
            <div class="tc-list">
              ${visible.map(
                (p) =>
                  html`<div class="tc-row">
                    <span class="tc-tile tc-tile--icon">${icon(icons[p.id] || 'package')}</span>
                    <div class="tc-row-main">
                      <strong class="tc-row-name">${p.name}</strong><span class="tc-version">${p.version}</span>
                    </div>
                    ${p.id === 'playwright' ? html`<a class="tc-btn tc-btn--sm" href="#mcp">${t('MCP servers')}</a>` : html`<a class="tc-btn tc-btn--sm" href="#toolchains">${t('Manage')}</a>`}
                  </div>`,
              )}
            </div>
          </div>
        </section>`
      : '';
  };
  const card = (p) => {
    const installing = ['running', 'queued'].includes(getStatus()?.operations?.['package:' + p.id]?.state);
    const unavailable = p.adapter === 'managed' && blocked('system');
    return html`<article class="tc-card tc-system-plugin-card" data-key="catalogue-${p.id}" aria-labelledby="plugin-title-${p.id}">
      <div class="tc-service-inline">
        <span class="tc-tile tc-tile--icon" aria-hidden="true">${icon(icons[p.id] || 'package')}</span>
        <h3 id="plugin-title-${p.id}">${p.name}</h3>
        ${installing ? html`<button type="button" disabled class="tc-btn tc-btn--sm">${t('Installing')}</button>`
          : p.adapter === 'tool' ? toolButton(p.id)
          : html`<button type="button" class="tc-btn tc-btn--sm" aria-haspopup="dialog" aria-describedby="plugin-title-${p.id}" data-key="install-${p.id}" data-service-action="plugin" data-id="${p.id}">
            ${unavailable ? t('Persistent service storage') : html`${icon('download')}${tc('button','Install')}`}
          </button>`}
      </div>
      <p>${p.description}</p>
      ${unavailable ? html`<span class="tc-hint">${t('Deployment change needed before installation.')}</span>` : ''}
    </article>`;
  };
  const catalogue = (query) => {
    if (loading) return html`<p role="status" class="tc-empty">${t('Loading…')}</p>`;
    if (issue)
      return html`<div role="alert" class="tc-notice tc-notice--warn">
        ${issue}<button class="tc-btn" data-service-action="reload-plugins">${t('Retry')}</button>
      </div>`;
    const available = systemPlugins.filter((p) =>
      p.adapter === 'tool' ? !packages().some((t) => t.id === p.id) : !resource(p) || resource(p).uninstalled,
    );
    const items = available.filter((p) =>
      [p.name, p.description, p.id].join(' ').toLowerCase().includes(query.trim().toLowerCase()),
    );
    if (!items.length)
      return html`<p class="tc-empty" role="status">
        ${available.length ? t('No plugins match these filters') : t('All available plugins are installed.')}
      </p>`;
    return html`<div class="tc-system-plugin-groups">
        ${groups.map(([label, kinds]) => {
          const set = kinds.flatMap((kind) => items.filter((p) => p.adapter === kind));
          return set.length
            ? html`<section class="tc-section tc-system-plugin-category">
                <h2 class="tc-section-title">${label}</h2>
                <div class="tc-service-catalogue">${set.map(card)}</div>
              </section>`
            : '';
        })}
      </div>
      ${source === 'fallback' ? html`<p class="tc-hint">${t('GitHub is unavailable. Showing the built-in catalogue.')}</p>` : ''}`;
  };
  const settings = async (p, item, trigger) => {
    const needsTool = p.adapter === 'service';
    const cfg = item?.config;
    const values = {
      cwd: cfg?.cwd ?? (needsTool ? getStatus()?.paths?.workspace || '/workspace' : ''),
      enabled: item?.enabled ?? true,
    };
    for (const [key, field] of Object.entries(p.ports)) {
      const index = cfg?.argv?.indexOf(field.flag);
      const address = index >= 0 ? cfg.argv[index + 1] : '';
      const prior = /^127\.0\.0\.1:(\d+)$/.exec(address)?.[1];
      values[key] = prior ?? (key === 'port' ? cfg?.health?.port : undefined) ?? field.default;
    }
    // A service may have been customized while its catalogue entry was unavailable.
    if (cfg && (
      cfg.mode !== (needsTool ? 'mise' : 'executable') ||
      cfg.executable !== (needsTool ? p.tool : '/usr/bin/python3') ||
      JSON.stringify(cfg.argv) !== JSON.stringify(commandArgs(p, values)) ||
      cfg.tools.length !== (needsTool ? 1 : 0) ||
      (needsTool && cfg.tools[0].tool !== p.tool) ||
      cfg.endpoints.length !== Object.keys(p.ports).length ||
      Object.entries(p.ports).some(([key, spec]) => !cfg.endpoints.some(e =>
        e.port === Number(values[key]) && e.protocol === (spec.protocol || 'http'))) ||
      cfg.health.kind !== (p.ports.port.protocol || 'http') || cfg.health.port !== Number(values.port)
    )) return editor.open(item);
    let issue = '',
      busy = false,
      versions = [],
      loading = needsTool;
    const field = (key, label, type = 'number') =>
      html`<label class="tc-field"
        ><span class="tc-label">${label}</span>
        <input
          class="tc-input"
          data-key="setting-${key}"
          name="${key}"
          value="${values[key]}"
          type="${type}"
          required
          ${type === 'number' ? raw('min="1024" max="65535"') : ''}
      /></label>`;
    const render = () =>
      html`<div class="tc-service-dialog-head">
          <h2 class="tc-dialog-title tc-service-inline" id="tc-system-plugin-title">${icon(icons[p.id] || 'package')}${p.name}</h2>
        </div>
        <div class="tc-dialog-body tc-service-form">
          <p class="tc-hint">
            ${needsTool ? p.description : t('Choose a public folder. Anyone with access to this port can read its files and follow symbolic links.')}
          </p>
          ${
            needsTool
              ? loading
                ? t('Checking installed versions…')
                : issue && !versions.length
                  ? ''
                  : versions.length
                    ? html`<label class="tc-field"
                        >${t('Version')}<select name="version" class="tc-select" required>
                          ${cfg && !versions.includes(cfg.tools[0].version)
                            ? html`<option value="" disabled ${values.version === '' ? raw('selected') : ''}>${t('{spec} · unavailable', { spec: cfg.tools[0].version })}</option>`
                            : ''}
                          ${versions.map((v) => html`<option ${values.version === v ? raw('selected') : ''}>${v}</option>`)}
                        </select></label
                      >`
                    : html`<p>${t('Install {name}', { name: p.name })}</p>
                        ${toolButton(p.tool)}`
              : field('cwd', t('Folder'), 'text')
          }
          ${
            needsTool && !versions.length
              ? ''
              : html`${Object.entries(p.ports).map(([key, spec]) => field(key, spec.label))}
                  <label class="tc-check"
                    ><input
                      name="enabled"
                      type="checkbox"
                      ${values.enabled ? raw('checked') : ''}
                    />${t('Enable after saving')}</label
                  >`
          }
          ${issue ? html`<p class="tc-field-error" role="alert">${issue}</p>` : ''}
        </div>
        <div class="tc-dialog-foot">
          <button type="button" data-cancel class="tc-btn">${tc('button', 'Close')}</button>
          ${needsTool && !versions.length ? '' : html`<button type="submit" class="tc-btn tc-btn--primary" ${busy || (needsTool && !versions.length) ? raw('disabled') : ''}>${t('Review changes')}</button>`}
        </div>`;
    const layer = Kit.open({
      kind: 'center',
      panel: {
        tag: 'form',
        class: 'tc-dialog tc-service-review',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'tc-system-plugin-title',
      },
      render,
    });
    layer.panel.addEventListener('click', (e) => {
      if (e.target.closest('[data-cancel],[data-cmd]')) layer.close();
    });
    layer.panel.addEventListener('input', ({ target }) => {
      if (target.name) values[target.name] = target.type === 'checkbox' ? target.checked : target.value;
    });
    layer.panel.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy || (needsTool && !versions.includes(values.version))) return;
      const endpoints = Object.entries(p.ports).map(([key, spec]) => ({
        port: Number(values[key]), protocol: spec.protocol || 'http'
      }));
      if (new Set(endpoints.map(e => e.port)).size !== endpoints.length) {
        issue = t('Choose a different port for each endpoint.');
        layer.render();
        return;
      }
      const port = Number(values.port);
      const configuration = {
        ...cfg,
        name: cfg?.name ?? p.name,
        env: cfg?.env ?? { T3_SYSTEM_PLUGIN: p.id },
        cwd: values.cwd,
        enabled: values.enabled,
        mode: needsTool ? 'mise' : 'executable',
        executable: needsTool ? p.tool : '/usr/bin/python3',
        argv: commandArgs(p, values),
        tools: needsTool ? [{ tool: p.tool, version: values.version }] : [],
        endpoints,
        health: { ...cfg?.health, kind: p.ports.port.protocol || 'http', port },
        restart: cfg?.restart ?? 'on-failure',
      };
      busy = true;
      issue = '';
      layer.render();
      const response = await api('/services/plan', {
        body: {
          domain: 'user',
          action: item ? 'edit' : 'add',
          id: 'plugin-' + p.id,
          expectedRevision: item?.revision || 0,
          configuration,
        },
      });
      if (layer.closed) return;
      if (!response.ok) issue = response.error;
      else if (await review(response.data, 'user')) {
        layer.close();
        return;
      }
      busy = false;
      layer.render();
    });
    if (needsTool) {
      const res = await api('/services/inventory', { body: { domain: 'user' } });
      if (layer.closed) return;
      loading = false;
      if (!res.ok) {
        issue = res.error;
        loading = false;
        layer.render();
        return;
      }
      versions = (res.data?.tools || []).filter((t) => t.tool === p.tool).map((t) => t.version);
      if (trigger && !versions.length) {
        layer.close('replaced');
        installTool(p.tool, trigger);
        return;
      }
      const pinned = cfg?.tools[0].version;
      values.version = pinned && !versions.includes(pinned) ? '' : pinned ?? versions[0];
      layer.render();
    }
  };
  const open = (id, trigger) => {
    const p = systemPlugins.find((p) => p.id === id);
    if (!p || p.adapter === 'tool') return;
    const existing = resource(p);
    if (existing && !existing.uninstalled) return inspect(existing);
    if (p.adapter === 'managed') return blocked('system') ? deployment() : editor.open(existing, id);
    return settings(p, null, trigger);
  };
  const isService = id => systemPlugins.some(p => p.adapter === 'service' && p.tool === id);
  return { catalogue, find, isService, open, edit, extras, load, iconFor, started: () => started };
};
