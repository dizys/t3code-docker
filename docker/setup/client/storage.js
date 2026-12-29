// Storage composition and interactions. Polling only updates the page; open
// reviews and preference drafts live in Kit's separate overlay layer.
const T3StorageUI = (() => {
  'use strict';
  const M = T3Model;
  const { html, raw, icon, cx } = Kit;
  const disabled = (value) => value ? raw(' disabled') : '';

  const breakdown = ({ disk, volumeBytes, partial, loading, dataRows, cacheRows }) => {
    if (loading) return '';
    const home = Number.isFinite(volumeBytes) && volumeBytes >= 0 ? volumeBytes : null;
    const used = disk?.usedBytes;
    const rows = [...dataRows, ...cacheRows];
    const hasKnownGaps = rows.some((row) => row.incomplete);
    const incomplete = partial || hasKnownGaps;
    // Only home was measured against this filesystem. Other locations can overlap or live on separate mounts.
    const remainder = !incomplete && home !== null && Number.isFinite(used) && used >= home ? used - home : null;
    const largest = rows.filter((row) => row.bytes > 0).sort((a, b) => b.bytes - a.bytes).slice(0, 4);
    return html`<div class="tc-storage-breakdown" data-key="storage-breakdown">
      <dl class="tc-storage-allocation">
        <div><dt>${t('Home folder')}</dt><dd>${home === null ? t('Not measured') : (incomplete ? '≥ ' : '') + M.formatBytes(home)}</dd></div>
        <div><dt>${t('Shared or unattributed usage')}</dt><dd>${remainder === null ? tc('status', 'Unknown') : '≈ ' + M.formatBytes(remainder)}</dd></div>
      </dl>
      ${largest.length ? html`<div class="tc-storage-ranking">
        <strong id="storage-largest">${t('Largest measured categories')}</strong>
        <ul aria-labelledby="storage-largest">${largest.map((row) => html`
          <li><span>${row.label}</span><span class="tc-storage-scale" aria-hidden="true"><span style="width:${row.bytes / largest[0].bytes * 100}%"></span></span><span>${partial && !hasKnownGaps ? '≥ ' : ''}${row.size}</span></li>`)}</ul>
        <span class="tc-muted">${t('Sizes may overlap or include other disks. Bars compare each size with the largest.')}</span>
      </div>` : ''}
    </div>`;
  };

  const create = ({ api, getStatus, reload, render }) => {
    let expanded = false, requesting = false, pending = null, error = null;
    let lastToast = null;
    const toast = (message, options) => {
      lastToast?.close();
      // Completed work is also shown on the card. Keep that feedback from
      // covering the controls of a storage dialog someone is editing.
      if (document.querySelector('.tc-layer:not([data-closing]) .tc-storage-settings, .tc-layer:not([data-closing]) .tc-storage-review, .tc-layer:not([data-closing]) .tc-storage-cleanup')) return;
      lastToast = Kit.toast(message, options);
    };
    const view = () => M.storageView(getStatus(), Date.now());
    const busy = () => requesting || pending || view().busy;
    const observe = (storage) => {
      cleanup.observe(storage);
      gaps.observe();
      const latest = storage && storage.operation;
      const op = latest && (latest.id === pending ? latest : (latest.recent || []).find((item) => item.id === pending));
      if (!pending || !op || op.id !== pending || op.state === 'running') return;
      pending = null;
      if (op.state === 'succeeded') {
        toast(op.ids && op.ids.includes('versions') ? t('Older versions trimmed') : t('Caches cleared'), {
          detail: op.removedCount !== undefined ? tn(op.removedCount, '{count} version removed. Current and required versions are kept.', '{count} versions removed. Current and required versions are kept.')
            : t('{size} of cached data removed. Shared files can remain allocated.', { size: M.formatBytes(op.removedCacheBytes ?? op.reclaimedBytes ?? 0) }),
        });
      } else {
        error = op.error || t('Cleanup did not finish. Refresh and try again.');
        toast(t('Cleanup needs attention'), { tone: 'danger', detail: error });
      }
    };

    const run = async (route, body) => {
      if (busy()) return { ok: false, status: 409, data: { code: 'busy' }, error: t('Another storage operation is running. Check again when it finishes.') };
      requesting = true; error = null; render();
      const result = await api(route, { body });
      requesting = false;
      if (result.ok && result.status === 202) pending = result.data.operation.id;
      else if (!result.ok) { error = result.error; toast(t('Cleanup needs attention'), { tone: 'danger', detail: error }); }
      else toast(t('Storage updated'));
      await reload(); render();
      return result;
    };

    const cleanup = T3StorageReview.create({ api, run, view, isBusy: busy });
    const gaps = T3StorageUnreadable.create({ view });
    const settings = T3StoragePreferences.create({ api, view, reload, saved: () => toast(t('Maintenance preferences saved')) });
    const artifacts = (automatic = false) => { lastToast?.close(); T3StorageArtifacts.open({ api, reload, automatic }); };
    const preferences = () => { lastToast?.close(); settings.open(); };
    const clean = (id) => { lastToast?.close(); if (id === 'operation') cleanup.inspect(view().operation); else cleanup.open(id === 'all' ? view().cacheRows.map((row) => row.id) : [id]); };
    const cacheMark = (row) => row.icon && T3C.agentMarks[row.icon] ? raw(T3C.agentMark(row.icon)) : icon(T3C.icons[row.icon] ? row.icon : 'hard-drive');

    const refresh = async () => {
      if (view().refreshing || busy()) return;
      error = null;
      const result = await api('/storage/refresh', { body: {} });
      if (!result.ok) error = result.error;
      await reload(); render();
    };

    const reviewVersions = async () => {
      if (busy()) return;
      lastToast?.close();
      let plan = null, failure = null, includePrevious = false, request = 0;
      const trimLabel = () => {
        const count = plan && plan.removableCount;
        if (includePrevious) return count ? tn(count, 'Remove {count} version', 'Remove {count} versions') : t('Remove older versions');
        return count ? tn(count, 'Trim {count} version', 'Trim {count} versions') : t('Trim older versions');
      };
      const contents = () => html`
        <div class="tc-dialog-body">
          <h2 class="tc-dialog-title" id="storage-review-title">${t('Review older tool versions')}</h2>
          <p class="tc-dialog-desc">${t('Current versions, project requirements, provider selections, and running tools are protected.')}</p>
          <label class="tc-storage-previous"${includePrevious ? raw(' data-danger') : ''}>
            <input class="tc-checkbox" type="checkbox" data-storage-previous${includePrevious ? raw(' checked') : ''} aria-labelledby="storage-previous-label" aria-describedby="storage-previous-help">
            <span><span class="tc-row-name" id="storage-previous-label">${t('Also remove previous versions')}</span><span class="tc-hint" id="storage-previous-help">${t('Removes local rollback copies. You’ll need to reinstall them to switch back. This applies only to this cleanup.')}</span></span>
          </label>
          ${!plan && !failure ? html`<div class="tc-storage-review-loading" role="status"><span class="tc-spinner" aria-hidden="true"></span>${t('Checking installed versions…')}</div>` : ''}
          ${failure ? html`<div class="tc-storage-review-error"><p class="tc-hint tc-hint--err" role="alert">${failure}</p><button class="tc-btn tc-btn--sm" type="button" data-storage-retry>${icon('refresh-cw')}${t('Try again')}</button></div>` : ''}
          ${plan ? html`
            <div class="tc-storage-review-summary" role="status"><strong>${plan.removableCount ? tn(plan.removableCount, '{count} version can be removed', '{count} versions can be removed') : t('No older versions to remove')}</strong><span class="tc-small tc-muted">${plan.removableCount ? t('Approximately {size} reclaimable', { size: M.formatBytes(plan.estimatedBytes) }) : includePrevious ? t('All remaining versions are current or required.') : t('Current, previous, and required versions are kept.')}</span></div>
            ${plan.warning ? html`<p class="tc-hint tc-hint--err" role="alert">${plan.warning}</p>` : ''}
            ${plan.items.length ? html`<div class="tc-storage-version-list" role="list" aria-label="${t('Installed versions')}">${[...plan.items].sort((a, b) => Number(b.eligible) - Number(a.eligible)).map((item) => html`
              <div class="tc-storage-version" role="listitem"><div><span class="tc-row-name">${item.name}</span><span class="tc-mono tc-small">${item.version}</span></div><span class="${cx('tc-small', item.eligible ? 'tc-storage-removable' : 'tc-muted')}">${item.eligible ? tc('status', 'Remove') : item.reason}</span></div>`)}</div>` : ''}` : ''}
        </div>
        <div class="tc-dialog-foot"><button class="tc-btn tc-btn--ghost" type="button" data-storage-cancel>${t('Cancel')}</button><button class="${cx('tc-btn', includePrevious ? 'tc-btn--danger-solid' : 'tc-btn--primary')}" type="button" data-storage-trim${disabled(!plan || plan.warning || !plan.removableCount)}>${trimLabel()}</button></div>`;
      const layer = Kit.open({ kind: 'center', panel: { class: 'tc-dialog tc-storage-review', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'storage-review-title' }, focus: '[data-storage-cancel]', render: contents });
      const review = async () => {
        const seq = ++request, mode = includePrevious;
        plan = null; failure = null; layer.render();
        const result = await api('/storage/versions' + (mode ? '?includePrevious=true' : ''));
        if (layer.closed || seq !== request) return;
        if (!result.ok || !result.data || result.data.ok === false || !Array.isArray(result.data.items)
          || Boolean(result.data.includePrevious) !== mode) {
          failure = result.error || result.data?.error || t('Older versions could not be checked. Try again.');
        } else plan = result.data;
        layer.render();
      };
      layer.panel.addEventListener('change', (event) => {
        if (!event.target.matches('[data-storage-previous]')) return;
        includePrevious = event.target.checked;
        void review();
      });
      layer.panel.addEventListener('keydown', (event) => { if (event.key === 'Enter' && event.target.closest('[data-storage-trim]')) event.preventDefault(); });
      layer.panel.addEventListener('click', async (event) => {
        if (event.target.closest('[data-storage-cancel]')) layer.close('cancel');
        if (event.target.closest('[data-storage-retry]')) void review();
        if (event.target.closest('[data-storage-trim]') && plan && !plan.warning && plan.removableCount) {
          layer.close('confirmed'); await run('/storage/versions/prune', { token: plan.token, includePrevious });
        }
      });
      await review();
    };

    // What the last finished operation did, and when.
    const lastResult = (op) => {
      const said = op.ids?.includes('versions')
        ? op.state === 'succeeded' ? tn(op.removedCount || 0, '{count} older version removed', '{count} older versions removed') : t('Version cleanup needs attention')
        : op.state === 'succeeded' ? t('{size} of cached data removed', { size: M.formatBytes(op.removedCacheBytes ?? op.reclaimedBytes ?? 0) }) : t('Cache cleanup needs attention');
      return op.finishedAt ? t('{result} · {when}', { result: said, when: M.relTime(op.finishedAt, Date.now()) }) : said;
    };

    // A section like every page's: its label, its card, and its own action.
    const part = (id, title, body, action) => html`<section class="tc-section" aria-labelledby="${id}" data-key="${id}">
      <div class="tc-section-head"><h2 class="tc-section-title" id="${id}">${title}</h2>${action ? html`<div class="tc-section-actions">${action}</div>` : ''}</div>${body}</section>`;

    const content = () => {
      const current = view(), running = busy(), disk = current.disk, op = current.operation;
      const statusError = error || current.policyError || current.error;
      const cacheCount = current.cacheRows.length, readyCount = current.cacheRows.filter((row) => row.canClean).length;
      const awaitingScan = current.backgroundScansEnabled === false && current.loading && !current.refreshing;
      const cacheOperation = op?.ids?.some((id) => id !== 'versions') ? op : null;
      const completed = cacheOperation?.completedIds?.length || 0;
      const checked = current.checked;
      const refreshControl = html`<button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-cmd="storage.refresh" data-key="storage-refresh" aria-label="${t('Measure storage again')}"${disabled(current.refreshing || running)}>${current.refreshing ? html`<span class="tc-spinner" aria-hidden="true"></span>` : icon('refresh-cw', 'tc-icon--sm')}<span>${current.refreshing ? t('Measuring…') : tc('button', 'Refresh')}</span></button>`;
      return html`<div class="tc-storage" data-key="storage-card">
        ${part('storage-disk-title', t('Disk space'), html`<div class="tc-group"><div class="tc-storage-disk">
          <div class="tc-storage-disk-head"><div><span class="tc-storage-number">${disk ? disk.available : '—'}</span><span class="tc-storage-of"> ${tc('disk', 'available')}</span></div><span class="tc-small tc-muted">${disk ? t('{used} of {total} used', { used: disk.used, total: disk.total }) : current.loading ? t('Reading filesystem space…') : t('Filesystem usage unavailable')}</span></div>
          ${disk ? html`<div class="tc-progress tc-storage-meter" role="meter" aria-label="${t('Disk used')}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${disk.usedPercent}" aria-valuetext="${t('{percent}% used', { percent: disk.usedPercent })}" style="--value:${disk.usedPercent}%;--storage-tone:var(--${disk.tone === 'danger' ? 'danger' : disk.tone === 'warn' ? 'warn' : 'info'})"><span></span></div>` : ''}
          ${disk && (disk.tone === 'warn' || disk.tone === 'danger') ? html`<p class="tc-storage-disk-warning" data-tone="${disk.tone}">${icon('circle-alert', 'tc-icon--sm')}${t('{title}. Review caches and older tool versions below.', { title: disk.title })}</p>` : ''}
          <div class="tc-storage-disk-meta"><span>${t('Shared with the host and other containers')}</span><span>${checked}</span></div>
          ${breakdown(current)}
        </div></div>`, refreshControl)}
        ${current.progress || requesting || pending ? html`<div class="tc-group tc-storage-active" role="status"><span class="tc-spinner" aria-hidden="true"></span><div><strong>${current.progress || t('Starting cleanup…')}</strong><span>${cacheOperation?.state === 'running' ? t('{done} of {total} caches complete', { done: completed, total: cacheOperation.ids.length }) : t('The reviewed selection is being checked.')}</span></div>${cacheOperation?.state === 'running' ? html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="storage.clean" data-id="operation" data-key="storage-operation">${tc('button', 'Details')}</button>` : ''}</div>` : ''}
        ${statusError ? html`<div class="tc-storage-notice tc-storage-notice--danger" role="alert">${icon('triangle-alert')}<div><strong>${t('Storage needs attention')}</strong><p>${statusError}</p><button class="tc-btn tc-btn--sm" type="button" data-cmd="storage.refresh"${disabled(current.refreshing || running)}>${t('Check again')}</button></div></div>` : ''}
        <div class="tc-storage-layout">${part('storage-cache-title', t('Tool caches'), html`<div class="tc-group">
          ${awaitingScan ? '' : html`<div class="tc-storage-cache-summary"><span>${current.loading ? t('Reading tool caches') : readyCount ? tn(readyCount, '{count} cache available for review', '{count} caches available for review') : t('No caches need cleanup')}</span><span class="tc-small tc-muted">${cacheCount ? t('{size} cached in total', { size: M.formatBytes(current.cacheBytes) }) : ''}</span></div>`}
          <div class="tc-list">${cacheCount ? current.cacheRows.map((row) => html`<div class="tc-row tc-row--compact tc-storage-cache-row" data-key="storage-${row.id}" data-state="${row.state}">
            <span class="tc-tile tc-tile--sm" aria-hidden="true">${cacheMark(row)}</span>
            <div class="tc-row-main"><div class="tc-row-title"><span class="tc-row-name">${row.label}</span></div><span class="tc-storage-cache-caption">${row.state === 'protected' ? html`${icon('shield-check', 'tc-icon--sm')}<span>${row.stateLabel}</span>` : row.state === 'empty' ? t('No cached data') : row.description}</span></div>
            <div class="tc-storage-cache-size"><span>${row.size}</span>${row.state === 'ready' && row.id === 'uv' ? html`<span class="tc-small tc-muted">${t('Unused only')}</span>` : ''}</div>
            <div class="tc-row-actions"><button class="${cx('tc-btn', 'tc-btn--sm', !row.canClean && 'tc-btn--ghost')}" type="button" data-cmd="storage.clean" data-id="${row.id}" data-key="storage-clean-${row.id}" aria-label="${row.canClean ? t('Review {name}', { name: row.label }) : t('Details for {name}', { name: row.label })}"${disabled(running || current.refreshing || current.loading)}>${row.canClean ? tc('button', 'Review') : tc('button', 'Details')}</button></div></div>`)
            : html`<div class="tc-storage-empty" role="status">${current.error ? html`${icon('circle-alert')}<span>${t('Cache sizes could not be read. Use Refresh to try again.')}</span>`
              : awaitingScan ? html`<span>${t('Choose Refresh to measure tool caches.')}</span>`
              : html`<span class="tc-spinner" aria-hidden="true"></span><span>${t('Measuring tool caches…')}</span>`}</div>`}</div>
          <div class="tc-card-foot">${icon('shield-check', 'tc-icon--sm')}<span>${t('Cleanup checks each location and keeps shared dependencies. You review the selection first.')}</span></div>
        </div>`)}
        <div class="tc-storage-secondary">${part('storage-maintenance-title', t('Maintenance'), html`<div class="tc-group"><div class="tc-list">
          <div class="tc-row tc-row--compact"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('clock')}</span><div class="tc-row-main"><div class="tc-row-title"><span class="tc-row-name">${t('Automatic cache cleanup')}</span><span class="tc-badge">${current.policy.automatic ? tc('status', 'On') : tc('status', 'Off')}</span></div><span class="tc-status-text">${current.policy.automatic ? tn(current.policy.automaticCaches?.length || 0, 'Runs after 10 quiet minutes for {count} selected cache.', 'Runs after 10 quiet minutes for {count} selected caches.') : t('Clean caches manually, or choose what can run in the background.')}</span></div><div class="tc-row-actions"><button class="tc-btn tc-btn--sm" type="button" data-cmd="storage.preferences" data-key="storage-preferences">${t('Configure')}</button></div></div>
          <div class="tc-row tc-row--compact" data-key="storage-versions"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('history')}</span><div class="tc-row-main"><span class="tc-row-name">${t('Older tool versions')}</span><span class="tc-status-text">${current.policy.retainManagedVersions ? t('Trimmed after verified updates. Current, previous and required versions stay.') : t('Kept until you review them. Current and required versions are protected.')}</span></div><div class="tc-row-actions"><button class="tc-btn tc-btn--sm" type="button" data-cmd="storage.versions" data-key="storage-review"${disabled(running)}>${tc('button', 'Review')}</button></div></div>
          <div class="tc-row tc-row--compact" data-key="storage-artifacts"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('eraser')}</span><div class="tc-row-main"><span class="tc-row-name">${t('Development files')}</span><span class="tc-status-text">${t('Review builds, worktrees, browser caches and Rust tools.')}</span></div><div class="tc-row-actions"><button class="tc-btn tc-btn--sm" type="button" data-cmd="storage.schedule" aria-label="${t('Automatic development cleanup')}">${tc('button', 'Schedule')}</button><button class="tc-btn tc-btn--sm" type="button" data-cmd="storage.artifacts" aria-label="${t('Review {name}', { name: t('Development files') })}"${disabled(running)}>${tc('button', 'Review')}</button></div></div>
        </div><div class="tc-card-foot">${icon('folder-open', 'tc-icon--sm')}<a href="#files">${t('Review project cleanup in Files')}</a></div></div>`)}
        ${part('storage-folders-title', t('Container data'), html`<div class="tc-group"><button class="tc-storage-disclosure" type="button" data-cmd="storage.details" data-key="storage-details" aria-expanded="${String(expanded)}" aria-controls="storage-data"><span>${t('Folder sizes')}</span><span class="tc-small tc-muted">${expanded ? t('Hide details') : t('Show details')}</span>${icon('chevron-down')}</button>
          <div id="storage-data" class="tc-storage-data"${expanded ? '' : raw(' hidden')}>
            ${current.dataRows.map((row) => html`<div class="tc-storage-data-row" data-key="storage-data-${row.id}"><div><span class="tc-row-name">${row.label}</span><span class="tc-storage-path tc-mono" title="${row.path}">${row.path}</span></div><span class="tc-storage-size">${row.size}</span>${['workspace','history','backups'].includes(row.id)?html`<a class="tc-btn tc-btn--ghost tc-btn--sm" href="${row.id==='workspace'?'#files':'#files/path/'+row.path.split('/').map(encodeURIComponent).join('/')}" aria-label="${t('Open {name} in Files', { name: row.label })}">${icon('folder-open')}${t('Open in Files')}</a>`:''}</div>`)}
            <p class="tc-hint tc-storage-data-note">${t('Folder sizes are estimates. Projects, agent profiles and backups are managed separately from tool caches.')}</p>
          </div>${gaps.row(current)}</div>`)}
        </div></div>
        ${op && op.state !== 'running' ? html`<div class="tc-storage-last"><span aria-hidden="true">${icon(op.state === 'succeeded' ? 'circle-check' : 'triangle-alert', 'tc-icon--sm')}</span><span>${lastResult(op)}</span>${cacheOperation ? html`<button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-cmd="storage.clean" data-id="operation" data-key="storage-operation">${t('View result')}</button>` : ''}</div>` : ''}
      </div>`;
    };

    const actions = () => {
      const current = view();
      return html`<button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="storage.clean" data-id="all" data-key="storage-clean-all"${disabled(busy() || current.loading || current.refreshing || !current.cacheRows.length)}>${t('Review cleanup')}${icon('arrow-right', 'tc-icon--sm')}</button>`;
    };
    return { content, actions, observe, clean, refresh, preferences, artifacts, reviewVersions, unreadable: () => { lastToast?.close(); gaps.open(); },
      toggle: () => { expanded = !expanded; render(); },
      isBusy: () => busy() || view().refreshing,
    };
  };
  return { create };
})();
