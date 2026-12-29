const T3StorageArtifacts = (() => {
  'use strict';
  const { html, raw, icon } = Kit;
  const { formatBytes, relTime } = T3Model;
  const key = 't3-storage-artifact-filters';
  const defaults = { builds: 1, worktrees: 1, fixtures: 2, benchmarks: 2, browser: 0, rust: 7, installer: 7 };
  const schedule = { builds: 7, worktrees: 30, fixtures: 7, benchmarks: 7 };
  const valid = days => Number.isInteger(days) && days >= 0 && days <= 3650;
  const disabled = value => value ? raw(' disabled') : '';
  const checked = value => value ? raw(' checked') : '';

  const open = ({ api, reload, automatic = false }) => {
    const labels = { builds: t('Temporary builds'), worktrees: automatic ? t('Merged worktrees') : t('Worktrees'), fixtures: t('Test fixtures'), benchmarks: t('Benchmark scratch'),
      browser: t('Browser cache'), rust: t('Rust toolchains'), installer: t('Rust downloads') };
    let saved, localError = false;
    try { if (!automatic) saved = JSON.parse(localStorage.getItem(key)); } catch { localError = true; }
    const filters = Object.entries(automatic ? schedule : defaults).map(([kind, days]) => ({
      kind, enabled: !automatic && (saved?.[kind]?.enabled ?? Object.hasOwn(schedule,kind)), days: valid(saved?.[kind]?.days) ? saved[kind].days : days,
    }));
    let policy, plan, timer, error, result, scanning = false, cleaning = false;
    const selected = new Set();
    const choices = () => filters.filter(row => row.enabled);
    const selectedItems = () => plan?.items.filter(item => !item.reason && selected.has(item.id)) || [];
    const total = items => formatBytes(items.reduce((sum, item) => sum + item.bytes, 0));
    const reset = () => {
      clearTimeout(timer);
      plan = error = result = null;
      selected.clear();
    };
    const expire = () => {
      reset();
      error = t('This review expired. Review the current files again.');
      layer.render();
    };
    const contents = () => {
      const busy = scanning || cleaning, items = selectedItems();
      const invalid = choices().some(row => !valid(row.days) || (automatic && row.days < 1));
      const title = automatic ? t('Automatic development cleanup') : t('Development files');
      return html`
        <div class="tc-storage-dialog-head">
          <div><h2 class="tc-dialog-title" id="artifact-title">${title}</h2>
            <p class="tc-dialog-desc">${automatic
              ? t('Every hour, permanently delete selected folders older than the days shown. Clear all to turn off.')
              : t('Choose categories and minimum ages in days. Filters are saved in this browser.')}</p></div>
          <button class="tc-btn tc-btn--ghost tc-btn--icon" type="button" data-artifact-close aria-label="${t('Close')}"${disabled(cleaning)}>${icon('x')}</button>
        </div>
        <div class="tc-storage-dialog-scroll">
          <div class="tc-artifact-filters">${filters.map(({ kind, enabled, days }) => html`
            ${!automatic && kind === 'browser' ? html`<strong class="tc-small tc-artifact-manual">${t('Manual only')}</strong>` : ''}
            <div class="tc-storage-limit-row" data-key="${kind}">
              <label class="tc-storage-limit-label"><input type="checkbox" class="tc-checkbox" data-artifact-kind="${kind}"${checked(enabled)}${disabled(busy)}>${labels[kind]}</label>
              <input type="number" class="tc-input tc-input--sm" min="${automatic ? 1 : 0}" max="3650" required inputmode="numeric" aria-label="${t('Minimum age in days for {name}', { name: labels[kind] })}" data-artifact-days="${kind}" value="${days ?? ''}"${disabled(busy || !enabled)}>
            </div>`)}</div>
          ${localError ? html`<p class="tc-hint tc-hint--err" role="alert">${t('Couldn’t save. Try again.')}</p>` : ''}
          ${invalid || (!automatic && !choices().length) ? html`<p class="tc-hint tc-hint--err" role="alert">${automatic ? t('Enter whole days from 1 to 3650.') : t('Choose at least one category and enter whole days from 0 to 3650.')}</p>` : ''}
          ${policy?.last ? html`<p class="tc-hint">${relTime(policy.last.at, Date.now())} · ${policy.last.ok ? t('Deleted permanently') : t('Failed')} · ${formatBytes(policy.last.removedBytes)}</p>` : ''}
          ${error ? html`<p class="tc-hint tc-hint--err" role="alert">${error}</p>` : ''}
          ${result ? html`<p role="status">${t('Deleted permanently')} · ${result.count} · ${formatBytes(result.removedBytes)}</p>` : ''}
          ${plan?.partial ? html`<p class="tc-hint" role="status">${t('Results are incomplete. Some files may be missing.')}</p>` : ''}
          ${plan && !plan.items.length ? html`<p class="tc-hint" role="status">${t('No matching files')}</p>` : ''}
          ${plan?.items.map(item => html`
            <label class="tc-artifact-item" data-key="${item.id}">
              <input type="checkbox" class="tc-checkbox" data-artifact-id="${item.id}"${checked(selected.has(item.id))}${disabled(busy || item.reason)}>
              <span><span class="tc-mono">${item.path}</span>
                <span class="tc-hint">${item.wholeWorktree ? html`<strong>${t('Entire worktree')}</strong>` : labels[item.kind]} · ${relTime(item.lastModified, Date.now())}</span>
                ${item.reason ? html`<span class="tc-hint">${item.reason}</span>` : ''}</span>
              <strong>${formatBytes(item.bytes)}</strong>
            </label>`)}
        </div>
        <div class="tc-storage-dialog-foot">
          ${automatic ? html`
            <button class="tc-btn" type="button" data-artifact-close${disabled(cleaning)}>${t('Cancel')}</button>
            <button class="tc-btn tc-btn--primary" type="button" data-artifact-save${disabled(!policy || busy || invalid)}>${cleaning ? t('Saving…') : t('Save preferences')}</button>`
          : html`<span class="tc-small tc-muted" role="status">${t('{count} selected', { count: items.length })} · ${total(items)}</span>
          <button class="tc-btn" type="button" data-artifact-refresh${disabled(busy || invalid || !choices().length)}>${scanning ? t('Scanning…') : tc('button', 'Refresh')}</button>
          <button class="tc-btn tc-btn--danger-solid" type="button" data-artifact-delete${disabled(busy || !items.length)}>${cleaning ? t('Removing…') : t('Delete permanently…')}</button>`}
        </div>`;
    };
    const layer = Kit.open({
      kind: 'center', panel: { class: 'tc-dialog tc-storage-settings tc-artifacts', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'artifact-title' },
      render: contents, focus: '[data-artifact-close]', backdrop: 'ignore',
      onEscape: () => { if (!cleaning) layer.close('escape'); }, onClose: () => clearTimeout(timer),
    });
    const refresh = async () => {
      const included = choices();
      if (scanning || cleaning || !included.length || included.some(row => !valid(row.days))) return;
      reset();
      scanning = true;
      layer.render();
      const days = Object.fromEntries(included.map(row => [row.kind, row.days]));
      const { ok, data, error: failure } = await api('/storage/artifacts/preview', { body: { days } });
      if (layer.closed) return;
      scanning = false;
      if (!ok || !data.token || !Number.isFinite(data.expiresAt) || !Array.isArray(data.items)) {
        error = failure || t('The service returned an incomplete preview. Try again.');
      } else {
        plan = data;
        timer = setTimeout(expire, plan.expiresAt - Date.now());
      }
      layer.render();
    };
    layer.panel.addEventListener('input', ({ target }) => {
      if (scanning || cleaning) return;
      const { artifactKind, artifactDays, artifactId } = target.dataset;
      if (artifactId) {
        if (target.checked) selected.add(artifactId); else selected.delete(artifactId);
      } else {
        const row = filters.find(row => row.kind === (artifactKind || artifactDays));
        if (!row) return;
        reset();
        if (artifactKind) row.enabled = target.checked;
        else row.days = target.validity.valid ? target.valueAsNumber : null;
        if (!automatic && choices().every(row => valid(row.days))) {
          try {
            localStorage.setItem(key, JSON.stringify(Object.fromEntries(filters.map(({ kind, enabled, days }) => [kind, { enabled, days }]))));
            localError = false;
          } catch { localError = true; }
        }
      }
      layer.render();
    });
    layer.panel.addEventListener('click', async event => {
      if (cleaning) return;
      if (event.target.closest('[data-artifact-close]')) layer.close('cancel');
      if (event.target.closest('[data-artifact-refresh]')) void refresh();
      if (automatic && policy && event.target.closest('[data-artifact-save]')) {
        const days = Object.fromEntries(choices().map(row => [row.kind, row.days]));
        if (choices().length && !await Kit.confirm({
          title: t('Automatic development cleanup'),
          body: t('Every hour, permanently delete selected folders older than the days shown. Clear all to turn off.'),
          consequences: choices().map(row => ({ icon: 'triangle-alert', text: labels[row.kind] + ' · ' + row.days })),
          confirm: t('Save preferences'), tone: 'danger',
        })) return;
        if (layer.closed) return;
        cleaning = true;
        layer.render();
        const response = await api('/storage/artifacts/auto', { body: { days, revision: policy.revision } });
        cleaning = false;
        if (response.ok) {
          layer.close('saved');
          Kit.toast(t('Maintenance preferences saved'));
        } else {
          error = response.error || t('Couldn’t save. Try again.');
          layer.render();
        }
        return;
      }
      if (!event.target.closest('[data-artifact-delete]')) return;
      const items = selectedItems(), reviewed = plan;
      if (!items.length) return;
      const confirmed = await Kit.confirm({
        title: tn(items.length, 'Delete {count} item permanently?', 'Delete {count} items permanently?'),
        body: t('{size}. This can’t be undone.', { size: total(items) }),
        consequences: items.filter(item => item.wholeWorktree).map(item => ({ icon: 'triangle-alert', text: t('Entire worktree') + ' · ' + item.path })),
        confirm: t('Delete permanently'), tone: 'danger',
      });
      if (!confirmed || layer.closed || plan !== reviewed) return;
      if (Date.now() >= plan.expiresAt) return expire();
      const body = { token: plan.token, ids: items.map(item => item.id) };
      reset();
      cleaning = true;
      layer.render();
      const response = await api('/storage/artifacts/clean', { body });
      cleaning = false;
      if (response.ok && response.data.ok) result = response.data;
      else error = response.error || t('Cleanup did not finish. Refresh and try again.');
      layer.render();
      await reload();
    });
    if (!automatic) return void refresh();
    scanning = true;
    layer.render();
    void api('/storage/artifacts/auto').then(({ ok, data, error: failure }) => {
      if (layer.closed) return;
      scanning = false;
      if (!ok || !data.days || !data.revision) error = failure || t('Try again.');
      else {
        policy = data;
        for (const row of filters) {
          row.enabled = Object.hasOwn(policy.days, row.kind);
          row.days = policy.days[row.kind] ?? row.days;
        }
      }
      layer.render();
    });
  };
  return { open };
})();
