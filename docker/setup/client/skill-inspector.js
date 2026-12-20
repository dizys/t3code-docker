// On-demand text/file inspector. Drafts and async reads belong to one layer.
const T3SkillInspector = (() => {
  'use strict';
  const { html, raw, icon } = Kit;
  const S = T3SkillModel;
  const disabled = value => value ? raw(' disabled') : '';
  const bytes = value => T3Model.formatBytes(value || 0);
  const code = (text, label = t('{file} contents', { file: 'SKILL.md' })) => {
    const doc = T3CodeText.documentOf(String(text), 'markdown');
    return html`<pre class="tc-code" tabindex="0" aria-label="${label}">${doc.lines.map((line, index) => html`<span><code>${T3CodeText.tokens(line || '\n', doc.modes[index]).map(token => token.tone ? html`<span class="${token.tone}">${token.text}</span>` : token.text)}${line.slice(4000)}</code></span>`)}</pre>`;
  };
  const create = ({ api, getLibrary, getStatus, availability, refresh, readMarkdown, downloadMarkdown }) => {
    let active = null;
    const repaint = () => { if (active && !active.layer.closed) { active.reconcile?.(); active.layer.render(); } };
    const open = async (key, editing = false, creating = false) => {
      if (active && !await active.close('replaced')) return;
      const library = getLibrary();
      const findSkill = lookup => library.rows.find(row => row.key === lookup) || library.physicalRows?.find(row => row.key === lookup);
      const skill = creating ? null : findSkill(key);
      if (!creating && !skill) return;
      const targets = S.providers.flatMap(provider => (library.inventories[provider.id]?.creationTargets || []).map(target => ({ ...target, provider: provider.id, value: provider.id + ':' + target.id })));
      if (creating && !targets.length) return;
      const initial = '---\nname: my-skill\ndescription: Describe when to use this skill.\n---\n\nWrite the skill instructions here.\n';
      const view = { key, skill, data: null, creating, editing: editing || creating, draft: creating ? initial : '', original: creating ? initial : '', slug: '',
        target: targets.find(target => library.installed.includes(target.provider))?.value || targets[0]?.value,
        selectedKey: skill?.unified ? (skill.installations.find(row => row.canEdit)?.key || skill.installations[0]?.key) : key,
        generated: true, loading: !creating, saving: false, linking: false, linkError: null, error: null, layer: null };
      active = view;
      const editor = T3CodeEditor.create({ id: 'skill-content', label: t('{file} contents', { file: 'SKILL.md' }), describedBy: 'skill-editor-meta' });
      const findCurrent = lookup => getLibrary().rows.find(row => row.key === lookup) || getLibrary().physicalRows?.find(row => row.key === lookup);
      let selected = skill?.unified ? skill.installations.find(row => row.key === view.selectedKey) : skill;
      const row = () => {
        let current = findCurrent(view.selectedKey);
        const references = Object.entries(selected?.byProvider || {}).filter(([, entry]) => entry.placementKey);
        const matches = copy => references.some(([provider, entry]) => copy?.byProvider[provider]?.placementKey === entry.placementKey);
        // A cached compatibility reader can still occupy the old physical
        // key. Keep following the provider-local installation that moved.
        if (references.length && !matches(current)) current = null;
        if (!current && references.length) {
          const moved = (getLibrary().physicalRows || []).filter(matches);
          if (moved.length === 1) current = moved[0];
        }
        if (current && references.length) {
          const [provider] = references.find(([provider, entry]) => current.byProvider[provider]?.placementKey === entry.placementKey);
          current = { ...current, ...current.byProvider[provider], provider };
        }
        if (current) { selected = current; view.selectedKey = current.key; }
        return current || selected || skill;
      };
      const identity = current => current && current.provider + ':' + current.byProvider[current.provider].id + ':' + current.path;
      let readIdentity = null, loadedIdentity = null, readSequence = 0;
      const detail = () => {
        const current = row();
        if (!view.data) return current;
        const fresh = loadedIdentity === identity(current);
        return { ...view.data, path: current.path, resolvedPath: current.resolvedPath,
          canEdit: fresh && current.canEdit, canRemove: fresh && current.canRemove,
          readOnlyReason: current.readOnlyReason || (!fresh ? t('Refresh skill details before editing or removing this installation.') : null) };
      };
      const dirty = () => view.draft !== view.original || (creating && Boolean(view.slug));
      const readDetails = async (current, preserveDraft = false) => {
        const request = ++readSequence, requestedIdentity = identity(current);
        readIdentity = requestedIdentity; view.loading = true; view.error = null;
        const response = await api('/context/skills/read?provider=' + encodeURIComponent(current.provider) + '&id=' + encodeURIComponent(current.byProvider[current.provider].id));
        if (active !== view || view.layer.closed || request !== readSequence) return;
        view.loading = false;
        if (response.ok) {
          view.data = response.data; loadedIdentity = requestedIdentity;
          if (!preserveDraft || !view.editing || !dirty()) view.draft = view.original = response.data.content;
        } else view.error = response.error;
        repaint();
      };
      // Placement changes the native path and id. Follow that installation,
      // refresh its file revisions and keep any unsaved draft in this layer.
      view.reconcile = () => {
        const current = row();
        if (readIdentity && current && identity(current) !== readIdentity) void readDetails(current, true);
      };
      const beforeUnload = event => { if (view.saving || view.editing && dirty()) { event.preventDefault(); event.returnValue = ''; } };
      const filename = () => ((creating ? view.slug : skill.name) || 'skill').replace(/[^a-z0-9-]/gi, '-').slice(0, 64) + '.md';
      const download = () => downloadMarkdown(filename(), view.draft);
      view.close = async reason => {
        if (view.saving) return false;
        if (view.editing && dirty()) {
          const yes = await Kit.confirm({ title: t('Discard this skill draft?'), body: t('Your unsaved changes will be lost. You can keep editing and download a copy first.'), confirm: t('Discard draft'), tone: 'danger' });
          if (!yes || active !== view) return false;
        }
        view.layer.close(reason); return true;
      };
      const renderLocations = () => {
        if (skill?.unified) {
          const installations = (getLibrary().physicalRows || []).filter(copy => copy.name === skill.name);
          const file = detail(), status = getStatus(), target = file.resolvedPath || file.path;
          const stateVolume = status?.paths?.stateKind === 'durable' && S.contains(status.paths.state, target);
          const homeVolume = status?.paths?.volumeKind === 'durable' && S.contains(status.paths.volume, target);
          return html`<section class="tc-insp-section"><div class="tc-insp-label">${t('Where it lives')}<span class="tc-spacer"></span><span class="tc-hint">${S.ungrouped(installations.length, tn(installations.length, '{count} copy', '{count} copies'))}</span></div>
            <div class="tc-field"><label class="tc-label" for="skill-location">${t('Location')}</label><select class="tc-select" id="skill-location" aria-describedby="skill-location-hint"${disabled(view.loading || view.saving || view.linking)}>${installations.map(installation => html`<option value="${installation.key}"${installation.key === row().key ? raw(' selected') : ''}>${S.displayPath(S.directory(installation.path), library.home)} · ${installation.groupLabel}</option>`)}</select>
              <p class="tc-hint" id="skill-location-hint">${S.ungrouped(installations.length, tn(installations.length, 'Same name in {count} folder. Editing, removal and source tracking apply to the selected location only. Other copies stay in place.', 'Same name in {count} folders. Editing, removal and source tracking apply to the selected location only. Other copies stay in place.'))}</p></div>
            <dl class="tc-group tc-pathlist">${installations.map(installation => html`<dt title="${installation.path}">${installation.groupLabel}</dt><dd><code>${S.displayPath(S.directory(installation.path), library.home)}</code></dd>`)}
              ${stateVolume || homeVolume ? html`<dt>${t('Kept on')}</dt><dd>${icon('hard-drive', 'tc-icon--sm')}<span>${stateVolume ? t('State volume, survives a recreate') : t('Home volume, survives a recreate')}</span></dd>` : ''}</dl>
          </section>`;
        }
        const file = detail(), status = getStatus(), target = file.resolvedPath || file.path;
        const stateVolume = status?.paths?.stateKind === 'durable' && S.contains(status.paths.state, target);
        const homeVolume = status?.paths?.volumeKind === 'durable' && S.contains(status.paths.volume, target);
        const folder = S.directory(file.path);
        return html`<section class="tc-insp-section"><div class="tc-insp-label">${t('Where it lives')}</div><dl class="tc-group tc-pathlist">
          <dt>${t('Folder')}</dt><dd><code>${S.displayPath(folder, library.home)}</code><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--xs" type="button" data-inspect-copy-path aria-label="${t('Copy skill folder path')}">${icon('copy')}</button></dd>
          ${file.resolvedPath && file.resolvedPath !== file.path ? html`<dt>${t('Linked to')}</dt><dd><code>${S.displayPath(S.directory(file.resolvedPath), library.home)}</code></dd>` : ''}
          ${stateVolume || homeVolume ? html`<dt>${t('Kept on')}</dt><dd>${icon('hard-drive', 'tc-icon--sm')}<span>${stateVolume ? t('State volume, survives a recreate') : t('Home volume, survives a recreate')}</span></dd>` : ''}
        </dl></section>`;
      };
      const updateStatus = current => current.update?.status === 'available' ? t('Update available') : current.update?.status === 'current' ? t('Up to date') : current.update?.status === 'error' ? t('Couldn’t check') : t('Not checked yet');
      const sourceCheck = (location = 'section') => html`<button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-key="inspector-source-check-${location}" data-inspect-check-source${disabled(view.loading || view.saving || getLibrary().checking(row().key))}>${getLibrary().checking(row().key) ? html`<span class="tc-spinner" aria-hidden="true"></span>${t('Checking…')}` : html`${icon('refresh-cw')}${row().update ? t('Check again') : t('Check for updates')}`}</button>`;
      const renderBanner = () => {
        if (view.editing) return '';
        const current = row();
        return current?.update?.status === 'available' ? html`<div class="tc-insp-banner">${icon('arrow-up')}<div><strong>${t('Update available')}</strong><span>${th('A newer version is on {source}. Review what changes before you update.', { source: html`<code>${current.origin.source}</code>` })}</span></div><button class="tc-btn tc-btn--sm" type="button" data-inspect-review-source${disabled(view.loading || view.saving)}>${t('Review update…')}</button></div>`
          : current?.update?.status === 'error' ? html`<div class="tc-notice tc-notice--warn">${icon('triangle-alert')}<div class="tc-notice-body"><span class="tc-notice-title">${t('Couldn’t check for updates')}</span><span class="tc-notice-desc">${current.update.error}</span></div><div class="tc-notice-actions">${sourceCheck('banner')}</div></div>` : '';
      };
      const renderOrigin = () => {
        const current = row();
        if (view.editing) return '';
        if (!current?.origin) {
          if (!current?.canEdit) return '';
          return html`<section class="tc-insp-section"><div class="tc-insp-label">${tc('field', 'Source')}<span class="tc-spacer"></span><span class="tc-hint">${t('Optional')}</span></div><div class="tc-group"><div class="tc-src-link"><p class="tc-hint">${t('Link the repository this skill came from to check it for updates. Linking changes no files.')}</p><label class="tc-label" for="skill-link-source">${t('Repository, skill link or {example}', { example: 'owner/repo' })}</label><div class="tc-source-input">${icon('link')}<input class="tc-input tc-mono" id="skill-link-source" data-key="skill-link-source" placeholder="${t('{example} or {url}', { example: 'owner/repo', url: 'https://…' })}" maxlength="2048" autocapitalize="none" spellcheck="false"${disabled(view.loading || view.saving || view.linking)}><button class="tc-btn tc-btn--sm" type="button" data-inspect-link-source${disabled(view.loading || view.saving || view.linking)}>${view.linking ? t('Linking…') : t('Link source')}</button></div>${view.linkError ? html`<p class="tc-hint tc-hint--err" role="alert">${view.linkError}</p>` : ''}</div></div></section>`;
        }
        return html`<section class="tc-insp-section"><div class="tc-insp-label">${tc('field', 'Source')}<span class="tc-spacer"></span><span class="tc-hint">${current.origin.manual ? t('Linked by you') : t('Tracked for updates')}</span></div><div class="tc-group"><dl class="tc-pathlist"><dt>${t('Repository')}</dt><dd>${icon('git-branch', 'tc-icon--sm')}<code>${current.origin.source}</code><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--xs" type="button" data-inspect-copy-source aria-label="${t('Copy repository address')}">${icon('copy')}</button>${Kit.isPhone() ? '' : html`<span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-inspect-unlink-source${disabled(view.loading || view.saving)}>${t('Unlink…')}</button>`}</dd>${current.update ? html`<dt>${t('Branch')}</dt><dd><code>${current.update.ref || t('Default branch')}</code></dd>` : ''}<dt>${tc('field', 'Skill')}</dt><dd><code>${current.origin.name}</code><span class="tc-hint">${t('in that repository')}</span></dd></dl><div class="tc-src-status"><span class="tc-dot${current.update?.status === 'error' ? ' tc-dot--warn' : ''}"${current.update?.status === 'available' ? raw(' data-accent') : ''}></span><strong>${updateStatus(current)}</strong>${current.update?.checkedAt ? html`<span class="tc-hint" title="${T3Model.absTime(current.update.checkedAt)}">${t('· checked {time}', { time: T3Model.relTime(current.update.checkedAt, Date.now()) })}</span>` : ''}<span class="tc-spacer"></span>${sourceCheck()}</div><div class="tc-src-auto"><div class="tc-row-main"><span class="tc-src-auto-name" id="skill-auto-name">${t('Auto-update')}</span><span class="tc-src-auto-desc" id="skill-auto-desc">${current.origin.reviewFirst ? t('Your copy differed from the source when you linked it, so review its first update yourself.') : t('Installs new versions while the server is idle, when Skills is on in Automatic updates. Skips skills with local edits.')}</span></div><label class="tc-switch-hit" for="skill-auto-toggle"><button class="tc-switch" id="skill-auto-toggle" data-key="skill-auto-toggle" type="button" role="switch" aria-checked="${String(Boolean(current.origin.autoUpdate))}" aria-labelledby="skill-auto-name" aria-describedby="skill-auto-desc" data-inspect-auto-update${view.saving ? raw(' aria-busy="true"') : ''}${disabled(view.loading || view.saving)}></button></label></div></div><p class="tc-hint">${t('Updates replace this folder for every agent that reads it. Local edits stay until then.')}</p></section>`;
      };
      const renderPlugin = () => {
        const id = row()?.byProvider.codex?.pluginId;
        if (!id || view.editing) return '';
        const summary = getLibrary().hookSummary.plugins.find(plugin => plugin.id === id);
        const trusted = summary?.hooks.filter(hook => hook.trustStatus === 'trusted').length || 0;
        return html`<section class="tc-insp-section"><div class="tc-insp-label">${t('Plugin')}</div><div class="tc-group"><dl class="tc-pathlist"><dt>${t('Plugin')}</dt><dd><span>${S.pluginName(id)}</span><code>${id}</code>${getLibrary().viewPlugin ? html`<button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-inspect-plugin>${t('View plugin')}</button>` : ''}</dd><dt>${t('Hooks')}</dt><dd><span class="${summary?.waiting.length ? 'tc-warning' : ''}">${summary?.waiting.length ? t('{count} waiting for review', { count: T3I18n.number(summary.waiting.length, { useGrouping: false }) }) : trusted ? t('{count} trusted', { count: T3I18n.number(trusted, { useGrouping: false }) }) : summary?.hooks.length ? S.ungrouped(summary.hooks.length, tn(summary.hooks.length, '{count} hook', '{count} hooks')) : getLibrary().hooksReady ? tc('status', 'None') : t('Not read yet')}</span><button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-inspect-hooks>${t('Review hooks…')}</button></dd></dl></div><p class="tc-hint">${t('Hook trust is separate from skill availability.')}</p></section>`;
      };
      const renderFiles = () => html`<section class="tc-insp-section"><div class="tc-insp-label">${t('Files')}<span class="tc-spacer"></span><span class="tc-hint">${view.data?.files ? S.ungrouped(view.data.files.length, tn(view.data.files.length, '{count} file', '{count} files')) : ''}</span></div>
        ${view.loading ? html`<p class="tc-hint">${t('Reading file details…')}</p>` : view.data?.files ? html`<div class="tc-group"><ul class="tc-files">${view.data.files.map(file => html`<li data-depth="${Math.min(4, file.name.split('/').length - 1)}" title="${file.name}">${icon(file.linked ? 'link' : file.executable ? 'terminal' : 'file-text')}<span class="tc-file-name">${file.name}</span><span class="tc-files-size">${bytes(file.bytes)}</span></li>`)}</ul><div class="tc-card-foot">${icon('info', 'tc-icon--sm')}<span>${t('Scripts are never run here.')}</span></div></div>` : html`<p class="tc-hint">${view.data?.filesError || (view.data?.removalFiles ? S.ungrouped(view.data.removalFiles, tn(view.data.removalFiles, '{count} file', '{count} files')) : t('File details are unavailable.'))}</p>`}
      </section>`;
      const renderAvailability = () => {
        const current = row(), installed = getLibrary().installed;
        return html`<section class="tc-insp-section"><div class="tc-insp-label">${t('Available to')}<span class="tc-spacer"></span><span class="tc-hint">${t('{available} of {total} agents', { available: T3I18n.number(installed.filter(id => !getLibrary().errors[id] && S.available(current.byProvider[id])).length, { useGrouping: false }), total: T3I18n.number(installed.length, { useGrouping: false }) })}</span></div>
          <div class="tc-group tc-avail">${S.providers.filter(provider => installed.includes(provider.id)).sort((a, b) => Number(Boolean(current.byProvider[b.id])) - Number(Boolean(current.byProvider[a.id]))).map(provider => {
            const found = current.byProvider[provider.id], unavailable = getLibrary().errors[provider.id];
            return html`<div class="tc-avail-row" data-reach="${unavailable ? 'unknown' : found ? 'found' : 'none'}"><span class="tc-tile tc-tile--mark" aria-hidden="true">${raw(T3C.agentMark(provider.id))}</span><div class="tc-row-main"><span class="tc-avail-name">${provider.name}</span>${unavailable ? html`<span class="tc-avail-note">${t('Couldn’t check this agent’s skills')}</span>` : !found ? html`<span class="tc-avail-note">${t('Not in a folder {agent} reads', { agent: provider.name })}</span>` : found.effectiveStateText ? html`<span class="tc-avail-note">${found.effectiveStateText}</span>` : ''}</div>
              ${unavailable ? html`<button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-inspect-rescan${disabled(view.loading || view.saving)}>${t('Rescan')}</button>` : found ? availability(current, provider.id, true) : html`<button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-inspect-copy-to="${provider.id}"${disabled(view.loading || view.saving)}>${t('Copy to {agent}', { agent: provider.name })}</button>`}</div>`;
          })}</div><p class="tc-hint">${Object.values(current.byProvider).some(entry => entry.stateAuthority === 'placement') ? t('Settings apply to new sessions. Moving a skill also affects other agents reading that folder.') : t('Settings apply to new sessions. Each agent keeps its own setting.')}</p></section>`;
      };
      const renderEditor = () => html`<section class="tc-insp-section"><div class="tc-editor-toolbar"><label class="tc-insp-label" for="skill-content">SKILL.md</label><div class="tc-editor-tools">
        ${view.editing ? html`<button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-inspect-upload${disabled(view.loading || view.saving)}>${t('Upload')}</button><input id="skill-file" type="file" accept=".md,text/markdown" hidden>` : ''}
        <button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-inspect-copy aria-label="${t('Copy {file}', { file: 'SKILL.md' })}"${disabled(view.loading || !view.data && !creating)}>${icon('copy')}</button>
        <button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-inspect-download aria-label="${t('Download {file}', { file: 'SKILL.md' })}"${disabled(view.loading || !view.data && !creating)}>${icon('download')}</button></div></div>
        ${view.loading ? html`<p class="tc-hint" role="status">${t('Reading {file}…', { file: 'SKILL.md' })}</p>` : view.data || creating ? html`${editor.markup()}<div class="tc-editor-meta" id="skill-editor-meta"><span data-editor-bytes>${bytes(new TextEncoder().encode(view.draft).length)}</span><span data-editor-dirty>${view.editing && dirty() ? t('Unsaved changes') : view.editing ? t('Saved') : t('Read-only')}</span></div>` : ''}</section>`;
      const footer = () => {
        const file = detail();
        if (!creating && !view.data) return html`<span class="tc-hint">${view.loading ? t('Reading skill details…') : t('Rescan to load the current installation.')}</span><span class="tc-spacer"></span><button class="tc-btn" type="button" data-inspect-rescan${disabled(view.loading)}>${t('Rescan library')}</button>`;
        if (view.editing) return html`<button class="tc-btn tc-btn--ghost" type="button" data-inspect-cancel${disabled(view.saving)}>${tc('button', 'Cancel')}</button><span class="tc-spacer"></span><button class="tc-btn tc-btn--primary" type="button" data-inspect-save${disabled(view.loading || view.saving || !creating && !file?.canEdit || creating && !view.slug.trim())}>${view.saving ? t('Saving') : creating ? t('Create skill') : t('Save changes')}</button>`;
        if (file?.readOnlyReason) return html`<span class="tc-hint">${icon('lock', 'tc-icon--sm')}${file.readOnlyReason}</span>`;
        const current = row(), tracked = Boolean(current?.origin), available = current?.update?.status === 'available';
        if (Kit.isPhone()) return html`<button class="tc-btn tc-btn--icon" type="button" data-inspect-menu aria-label="${t('Skill actions')}"${disabled(view.loading)}>${icon('ellipsis')}</button><span class="tc-spacer"></span>${tracked && !available ? html`<button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-inspect-review-source${disabled(view.loading)}>${t('Review source…')}</button>` : ''}${file?.canEdit ? html`<button class="tc-btn${available ? '' : ' tc-btn--primary'}" type="button" data-inspect-edit${disabled(view.loading)}>${!Kit.isPhone() ? icon('pencil') : ''}${t('Edit {file}', { file: 'SKILL.md' })}</button>` : ''}${available ? html`<button class="tc-btn tc-btn--primary" type="button" data-inspect-review-source${disabled(view.loading)}>${!Kit.isPhone() ? icon('arrow-up') : ''}${t('Review update…')}</button>` : ''}`;
        return html`${file?.canRemove ? html`<button class="tc-btn tc-btn--danger" type="button" data-inspect-remove${disabled(view.loading || view.saving)}>${t('Remove…')}</button>` : ''}<span class="tc-spacer"></span>${tracked ? !available ? html`<button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-inspect-review-source${disabled(view.loading)}>${t('Review source…')}</button>` : '' : html`<button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-inspect-reinstall${disabled(view.loading || view.saving)}>${t('Reinstall from source…')}</button>`}${file?.canEdit ? html`<button class="tc-btn${available ? '' : ' tc-btn--primary'}" type="button" data-inspect-edit${disabled(view.loading || view.saving)}>${!Kit.isPhone() ? icon('pencil') : ''}${t('Edit {file}', { file: 'SKILL.md' })}</button>` : ''}${available ? html`<button class="tc-btn tc-btn--primary" type="button" data-inspect-review-source${disabled(view.loading)}>${!Kit.isPhone() ? icon('arrow-up') : ''}${t('Review update…')}</button>` : ''}`;
      };
      view.layer = Kit.open({ kind: 'sheet', returnTo: document.activeElement,
        panel: { class: 'tc-sheet tc-skill-inspector' + (Kit.isPhone() ? ' tc-sheet--bottom' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'skill-view-title' },
        focus: '[data-inspect-close]', backdrop: 'ignore', onEscape: () => { if (!editor.escape()) void view.close('escape'); },
        onRender: layer => editor.sync(layer.panel, { value: view.draft, disabled: view.loading || view.saving, readOnly: !view.editing || !creating && !detail()?.canEdit }),
        onClose: () => { editor.destroy(); window.removeEventListener('beforeunload', beforeUnload); if (active === view) active = null; },
        render: () => html`<div class="tc-insp-head"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('file-text')}</span><div class="tc-insp-title"><h2 id="skill-view-title">${creating ? t('New skill') : skill.name}</h2><div class="tc-insp-meta">${creating ? t('Write instructions for your agents') : html`${skill.unified ? S.ungrouped(skill.installations.length, tn(skill.installations.length, 'Unified · {count} location', 'Unified · {count} locations')) : skill.groupLabel}<span>·</span>${detail()?.canEdit ? t('Editable') : t('Read-only')}${view.data?.files ? html`<span>·</span>${S.ungrouped(view.data.files.length, tn(view.data.files.length, '{count} file', '{count} files'))}` : ''}${view.data ? html`<span>·</span>${bytes(view.data.bytes)}` : ''}`}</div></div><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-inspect-close aria-label="${t('Close skill inspector')}"${disabled(view.saving)}>${icon('x')}</button></div>
          <div class="tc-insp-body" aria-busy="${String(view.loading || view.saving)}">
            ${view.error ? html`<div class="tc-notice tc-notice--danger" role="alert">${icon('circle-alert')}<div><strong>${view.data || creating ? t('Couldn’t complete this change') : t('Couldn’t read this skill')}</strong><p>${view.error}</p></div></div>` : ''}
            ${creating ? html`<section class="tc-insp-section"><label class="tc-label" for="skill-target">${t('Location')}</label><select class="tc-select" id="skill-target"${disabled(view.saving)}>${targets.map(target => html`<option value="${target.value}"${target.value === view.target ? raw(' selected') : ''}>${S.nameOf(target.provider)} · ${target.name}</option>`)}</select><p class="tc-hint">${t('Other agents may read this folder too. Shared file changes affect everyone using it.')}</p><label class="tc-label" for="skill-slug">${t('Folder name')}</label><input class="tc-input tc-mono" id="skill-slug" data-key="skill-slug" value="${view.slug}" placeholder="${t('my-skill')}" maxlength="64" spellcheck="false" autocapitalize="none"${disabled(view.saving)}><p class="tc-hint">${t('Lowercase letters, numbers and hyphens. The frontmatter name must match.')}</p></section>` : html`${renderBanner()}<p class="tc-insp-desc">${row()?.description || skill.description}</p>${renderOrigin()}${renderAvailability()}${renderLocations()}${renderFiles()}`}
            ${!creating ? renderPlugin() : ''}${renderEditor()}
          </div><div class="tc-sheet-foot tc-insp-foot">${footer()}</div>` });
      window.addEventListener('beforeunload', beforeUnload);
      const syncEditor = () => {
        editor.sync(view.layer.panel, { value: view.draft, disabled: view.loading || view.saving, readOnly: !view.editing || !creating && !detail()?.canEdit });
        const save = view.layer.panel.querySelector('[data-inspect-save]');
        if (save) save.disabled = view.loading || view.saving || (creating && !view.slug.trim());
        const size = view.layer.panel.querySelector('[data-editor-bytes]'); if (size) size.textContent = bytes(new TextEncoder().encode(view.draft).length);
        const changed = view.layer.panel.querySelector('[data-editor-dirty]'); if (changed) changed.textContent = dirty() ? t('Unsaved changes') : t('Saved');
      };
      view.layer.panel.addEventListener('input', event => {
        if (event.target.id === 'skill-content') { view.draft = event.target.value; view.generated = false; }
        if (event.target.id === 'skill-slug') {
          view.slug = event.target.value;
          if (view.generated) { view.draft = initial.replace('name: my-skill', 'name: ' + JSON.stringify(view.slug || 'my-skill')); const field = view.layer.panel.querySelector('#skill-content'); if (field) field.value = view.draft; }
        }
        syncEditor();
      });
      view.layer.panel.addEventListener('change', async event => {
        if (event.target.id === 'skill-target') view.target = event.target.value;
        if (event.target.id === 'skill-location' && skill?.unified) {
          if (view.saving || view.editing && (view.draft !== view.original)) {
            const yes = await Kit.confirm({ title: t('Switch location?'), body: t('Your unsaved changes will be lost. You can keep editing and download a copy first.'), confirm: t('Discard draft'), tone: 'danger' });
            if (!yes || active !== view) { event.target.value = row().key; return; }
          }
          view.selectedKey = event.target.value; view.data = null; view.draft = view.original = ''; view.error = null; view.linkError = null;
          view.editing = false; view.loading = true; repaint();
          selected = skill.installations.find(copy => copy.key === view.selectedKey) || selected;
          await readDetails(row());
          return;
        }
        if (event.target.id !== 'skill-file' || !event.target.files?.[0]) return;
        const file = event.target.files[0]; event.target.value = '';
        view.loading = true; view.error = null; repaint();
        try { const text = await readMarkdown(file); if (active !== view) return; view.draft = text; view.generated = false; }
        catch (error) { if (active !== view) return; view.error = error.message; }
        view.loading = false; repaint();
        const field = view.layer.panel.querySelector('#skill-content'); if (field) field.value = view.draft;
      });
      view.layer.panel.addEventListener('keydown', event => {
        if (!event.isComposing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's' && view.editing) { event.preventDefault(); view.layer.panel.querySelector('[data-inspect-save]')?.click(); }
      });
      const act = async (action, button) => {
        if (action === 'data-inspect-plugin' && !view.saving && !view.loading) { const id = row()?.byProvider?.codex?.pluginId; if (await view.close('plugin')) void getLibrary().viewPlugin?.(id); return; }
        if (action === 'data-inspect-hooks' && !view.saving && !view.loading) { getLibrary().reviewHooks(row()?.byProvider?.codex?.pluginId); return; }
        if (action === 'data-inspect-check-source') { if (!view.loading && !view.saving) await getLibrary().checkOne(row().key); return; }
        if (action === 'data-inspect-auto-update') {
          const current = row();
          if (!current?.origin || view.saving || view.loading) return;
          const on = !current.origin.autoUpdate;
          view.saving = true; view.error = null; repaint();
          const response = await api('/context/skills/auto', { body: { provider: current.provider, id: current.byProvider[current.provider].id, autoUpdate: on } });
          view.saving = false;
          if (!response.ok) { view.error = response.error; repaint(); return; }
          Kit.toast(on ? t('Auto-update on for {skill}', { skill: current.name }) : t('Auto-update off for {skill}. Manual checks still work.', { skill: current.name }));
          await refresh();
          view.layer.panel.querySelector('#skill-auto-toggle')?.focus({ preventScroll: true });
          return;
        }
        if (action === 'data-inspect-copy-source') { Kit.copy(row().origin.source, button, t('Repository address copied')); return; }
        if (action === 'data-inspect-rescan') { if (await view.close('refresh')) await refresh(); return; }
        if (action === 'data-inspect-link-source') {
          const field = view.layer.panel.querySelector('#skill-link-source');
          const source = field?.value?.trim() || '';
          if (!source) { view.linkError = t('Enter a repository, skill link or {example}.', { example: 'owner/repo' }); repaint(); field?.focus(); return; }
          view.linking = true; view.linkError = null; repaint();
          const current = row();
          const link = async body => api('/context/skills/link', { body: { provider: current.provider, id: current.byProvider[current.provider].id, source, ...body } });
          let response = await link({});
          if (!response.ok && response.code === 'mismatch') {
            const yes = await Kit.confirm({ title: t('Link a differently named skill?'), body: response.error, confirm: t('Link anyway'), tone: 'primary' });
            if (yes && active === view) response = await link({ allowNameMismatch: true });
            else { view.linking = false; if (active === view) repaint(); return; }
          }
          view.linking = false;
          if (!response.ok) { view.linkError = response.error; repaint(); return; }
          Kit.toast(t('Linked {skill} to its source', { skill: current.name }));
          await refresh();
          return;
        }
        if (action === 'data-inspect-unlink-source') {
          const current = row();
          const yes = await Kit.confirm({ title: t('Unlink source for {skill}?', { skill: current.name }), body: t('Keeps the files. Stops update checks and auto-updates for this skill. You can link it again later.'), confirm: t('Unlink source'), tone: 'danger' });
          if (!yes || active !== view) return;
          view.saving = true; repaint();
          const response = await api('/context/skills/unlink', { body: { provider: current.provider, id: current.byProvider[current.provider].id } });
          view.saving = false;
          if (!response.ok) { view.error = response.error; repaint(); return; }
          Kit.toast(t('Unlinked source'));
          await refresh();
          return;
        }
        if (action === 'data-inspect-menu') {
          Kit.menu(button, { label: t('Skill actions'), items: [
            { label: t('Copy path'), icon: 'copy', run: () => act('data-inspect-copy-path') },
            { label: t('Download {file}', { file: 'SKILL.md' }), icon: 'download', run: download },
            { label: row()?.origin ? row().update?.status === 'available' ? t('Review update…') : t('Review source…') : t('Reinstall from source…'), icon: 'download', run: () => act(row()?.origin ? 'data-inspect-review-source' : 'data-inspect-reinstall') },
            ...(row()?.origin && detail()?.canEdit ? [{ label: t('Unlink source…'), icon: 'link', run: () => act('data-inspect-unlink-source') }] : []),
            ...(detail()?.canRemove ? [{ sep: true }, { label: t('Remove…'), icon: 'trash-2', danger: true, run: () => act('data-inspect-remove') }] : []),
          ] }); return;
        }
        if ((action === 'data-inspect-close') || (action === 'data-inspect-cancel')) { await view.close('close'); return; }
        if ((action === 'data-inspect-copy')) { Kit.copy(view.draft, button, t('Skill Markdown copied')); return; }
        if ((action === 'data-inspect-download')) { download(); return; }
        if ((action === 'data-inspect-copy-path')) { Kit.copy(S.directory(detail().path), button, t('Skill folder path copied')); return; }
        if ((action === 'data-inspect-upload')) { view.layer.panel.querySelector('#skill-file').click(); return; }
        if ((action === 'data-inspect-edit')) { if (!detail()?.canEdit || view.loading) return; view.editing = true; repaint(); view.layer.panel.querySelector('#skill-content')?.focus(); return; }
        if (action === 'data-inspect-review-source') {
          const current = row();
          if (await view.close('review-source')) getLibrary().reviewUpdate(current);
          return;
        }
        if ((action === 'data-inspect-copy-to') || (action === 'data-inspect-reinstall')) {
          const agent = action === 'data-inspect-copy-to' ? button.getAttribute('data-inspect-copy-to') : null;
          if (!await view.close('copy')) return;
          getLibrary().install({ source: agent ? S.directory(detail().path) : detail().packageSource || '', names: agent ? [skill.name] : undefined, agents: agent ? [agent] : undefined, step: agent ? 2 : 1 }); return;
        }
        const remove = (action === 'data-inspect-remove');
        if (!remove && !(action === 'data-inspect-save') || view.saving || view.loading) return;
        if (!creating && !(remove ? detail()?.canRemove : detail()?.canEdit)) return;
        if (remove) {
          const yes = await Kit.confirm({ title: t('Remove {skill}?', { skill: skill.name }), body: view.data.removalKind === 'directory' ? t('Removes this local skill folder and its supporting files. Other agents using this folder lose it too.') : view.data.removalLinkedTarget ? t('Removes this installation entry. Linked target files are kept.') : t('Removes this Markdown file. Other files stay in place.'), consequences: [{ icon: 'trash-2', text: view.data.removalPath }], confirm: t('Remove skill'), tone: 'danger' });
          if (!yes || active !== view) return;
        }
        view.saving = true; view.error = null; repaint();
        const currentRow = row();
        const [provider, target] = creating ? view.target.split(':') : [currentRow.provider];
        const response = await api('/context/skills/' + (remove ? 'remove' : creating ? 'create' : 'save'), { body: { provider, id: creating ? undefined : currentRow.byProvider[provider].id, target, slug: view.slug, content: view.draft, revision: view.data?.revision, removalRevision: view.data?.removalRevision } });
        view.saving = false;
        if (!response.ok) { view.error = response.error; repaint(); return; }
        view.editing = false; view.layer.close('saved');
        Kit.toast(remove ? t('Removed local skill installation') : creating ? t('Created skill') : t('Saved {file}', { file: 'SKILL.md' }));
        await refresh();
      };
      view.layer.panel.addEventListener('click', event => {
        const button = event.target.closest('button');
        if (!button || button.disabled) return;
        const action = Array.from(button.attributes).find(attribute => attribute.name.startsWith('data-inspect-'))?.name;
        if (action) void act(action, button);
      });
      if (creating) return;
      await readDetails(row());
      if (active !== view || view.layer.closed) return;
      view.editing = editing && Boolean(view.data && detail()?.canEdit);
      repaint();
      if (view.editing) view.layer.panel.querySelector('#skill-content')?.focus();
    };
    return { open, repaint, close: reason => active ? active.close(reason) : true };
  };
  return { create, code };
})();
