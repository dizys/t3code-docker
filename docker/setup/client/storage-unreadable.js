// Folders Setup cannot measure. The page keeps one row however many there are;
// the dialog groups them by the folder that holds them.
const T3StorageUnreadable = (() => {
  'use strict';
  const { html, icon } = Kit;
  // Up to this many locations open at once; a longer list starts folded.
  const OPEN_GROUPS = 3;
  const title = (gaps) => tn(gaps.count, '{count} folder can’t be measured', '{count} folders can’t be measured');

  const create = ({ view }) => {
    let active = null;
    const row = (current) => {
      const gaps = current.unreadable;
      if (!gaps?.count) return '';
      return html`<div class="tc-row tc-row--compact tc-storage-gaps-row" data-key="storage-unreadable"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('lock')}</span><div class="tc-row-main"><span class="tc-row-name">${title(gaps)}</span><span class="tc-status-text">${t('Sizes marked ≥ don’t include them.')}</span></div><div class="tc-row-actions"><button class="tc-btn tc-btn--sm" type="button" data-cmd="storage.unreadable" data-key="storage-unreadable-details" aria-haspopup="dialog">${tc('button', 'Details')}</button></div></div>`;
    };
    const full = (group, name) => (group.folder === '/' ? '' : group.folder) + '/' + name;
    const paths = (gaps) => gaps.groups.flatMap((group) => group.names.map((name) => full(group, name)));

    const open = () => {
      if (active && !active.closed) { active.panel.focus(); return; }
      let gaps = view().unreadable;
      if (!gaps?.count) return;
      const expanded = new Set(gaps.groups.length <= OPEN_GROUPS ? gaps.groups.map((group) => group.folder) : []);
      const contents = () => {
        const current = view(); gaps = current.unreadable || gaps;
        const unlisted = gaps.folders - gaps.groups.length;
        return html`
          <div class="tc-storage-dialog-head"><div><h2 class="tc-dialog-title" id="storage-gaps-title">${title(gaps)}</h2>
            <p class="tc-dialog-desc" id="storage-gaps-help">${t('Setup doesn’t have permission to look inside, so sizes that include them are minimums.')}</p></div>
            <button class="tc-btn tc-btn--ghost tc-btn--icon" type="button" data-gaps-close aria-label="${tc('button', 'Close')}">${icon('x')}</button></div>
          <div class="tc-storage-dialog-scroll">
            <dl class="tc-storage-gaps-effects">
              <div><dt>${t('Sizes marked ≥')}</dt><dd>${current.gapSizes.length ? T3I18n.list(current.gapSizes) : t('None')}</dd></div>
              <div><dt>${t('Automatic cache cleanup')}</dt><dd>${current.gapCaches.length ? t('Skips {names}', { names: T3I18n.list(current.gapCaches) }) : t('Not affected')}</dd></div>
            </dl>
            <div class="tc-storage-gaps-list">${gaps.groups.map((group, index) => {
              // One folder needs no fold: its whole path is as short as the heading.
              if (group.count === 1) return html`<p class="tc-storage-gaps-single" data-key="gaps-${group.folder}">${icon('folder', 'tc-icon--sm')}<span class="tc-mono">${full(group, group.names[0])}</span></p>`;
              const shown = expanded.has(group.folder), rest = group.count - group.names.length;
              return html`<section data-key="gaps-${group.folder}"><button class="tc-storage-gaps-group" type="button" data-gaps-group="${group.folder}" data-key="gaps-toggle-${group.folder}" aria-expanded="${String(shown)}" aria-controls="storage-gaps-${index}">${icon('chevron-right', 'tc-icon--sm')}<span class="tc-mono">${group.folder}</span><span class="tc-badge tc-badge--count">${T3I18n.number(group.count)}</span></button>
                <ul id="storage-gaps-${index}"${shown ? '' : Kit.raw(' hidden')}>${group.names.map((name) => html`<li class="tc-mono">${name}</li>`)}${rest > 0 ? html`<li>${t('and {count} more', { count: T3I18n.number(rest) })}</li>` : ''}</ul></section>`;
            })}</div>
            ${unlisted > 0 ? html`<p class="tc-storage-plan-note">${tn(unlisted, '{count} more location isn’t listed.', '{count} more locations aren’t listed.')}</p>` : ''}
            <p class="tc-storage-plan-note">${t('To measure them, make them readable to the {user} user from the host, then refresh Storage.', { user: 't3' })}</p>
          </div>
          <div class="tc-storage-dialog-foot"><button class="tc-btn tc-btn--ghost" type="button" data-gaps-copy>${icon('copy')}${paths(gaps).length < gaps.count ? t('Copy listed paths') : t('Copy paths')}</button><button class="tc-btn tc-btn--primary" type="button" data-gaps-close>${tc('button', 'Done')}</button></div>`;
      };
      const layer = Kit.open({ kind: 'center', panel: { class: 'tc-dialog tc-storage-gaps', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'storage-gaps-title', 'aria-describedby': 'storage-gaps-help' },
        focus: '.tc-storage-dialog-foot [data-gaps-close]', render: contents, onClose: () => { if (active === layer) active = null; } });
      active = layer;
      layer.panel.addEventListener('click', (event) => {
        if (event.target.closest('[data-gaps-close]')) return void layer.close('close');
        const copy = event.target.closest('[data-gaps-copy]');
        if (copy) return void Kit.copy(paths(gaps).join('\n'), copy, t('Paths copied'));
        const toggle = event.target.closest('[data-gaps-group]');
        if (!toggle) return;
        const folder = toggle.dataset.gapsGroup;
        if (!expanded.delete(folder)) expanded.add(folder);
        layer.render();
      });
    };
    // A scan can finish while the dialog is open. Follow it, and leave once
    // there is nothing left to explain.
    const observe = () => {
      if (!active || active.closed) return;
      if (view().unreadable?.count) active.render(); else active.close('measured');
    };
    return { row, open, observe };
  };
  return { create };
})();
