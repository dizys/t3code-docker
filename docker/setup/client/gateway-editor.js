// Adding or changing a gateway, on one sheet with the same shape as Add MCP server:
// what it is on the left, what will change on the right, updating as it's filled in.
//
// A key typed here stays in this form until it is saved, and a saved key never comes
// back: the server only says which Vault credential holds it. The address and key are
// tested as soon as both are in. A management key is different. The gateway locks this
// server out after five failures, so it's only ever sent when someone presses a button,
// and a key it refused isn't sent again until it changes.
//
// "Hosted or other" has one field for both: a word searches models.dev's providers, and
// anything else is an address. A word is never tested as an address unless someone says
// it is one, and choosing a provider never sends a key that was typed for another.
const T3GatewayEditor = (() => {
  'use strict';
  const { html, raw, icon } = Kit, S = T3GatewayModel;
  const disabled = value => value ? raw(' disabled') : '';
  const checked = value => value ? raw(' checked') : '';

  const create = ctx => {
    let active = null;
    // Kept between openings, so a second look is instant.
    const directory = { state: 'idle', providers: [] };
    const loadDirectory = async () => {
      if (directory.state === 'loading') return;
      if (directory.state !== 'ready') directory.state = 'loading';
      // A new container fetches the list on the first ask, so give that a moment to land.
      for (let tries = 0; tries < 12; tries++) {
        const response = await Promise.resolve(ctx.api('/gateways/providers')).catch(() => null);
        if (response?.ok && response.data?.loaded) { directory.providers = response.data.providers; directory.state = 'ready'; break; }
        if (!response?.ok || !response.data?.refreshing || !active) break;
        await new Promise(resolve => setTimeout(resolve, 1200));
      }
      if (directory.state === 'loading') directory.state = 'failed';
      active?.relist();
    };
    const close = reason => active ? active.close(reason) : Promise.resolve(true);

    const open = async (gateway, { replaceKey = false, preset: chosen = null, limits = false } = {}) => {
      if (!await close('replaced')) return;
      const editing = Boolean(gateway), preset = S.presetOf(gateway?.preset) || S.presetOf(chosen) || S.presets()[0];
      const view = {
        editing, id: gateway?.id || null, busy: null, testing: null, result: null, tested: '', error: null, errors: {},
        preset: preset.id, presetTouched: Boolean(chosen),
        url: gateway?.url ?? preset.url, urlTouched: false,
        name: gateway?.name ?? '', nameTouched: editing,
        // A key deleted from the Vault can't be shown as saved: ask for a new one.
        key: '', keySource: editing && gateway.key.state === 'saved' ? 'saved' : 'type', credentialId: gateway?.key?.credentialId ?? null,
        replacing: replaceKey, closing: false, railOpen: !Kit.isPhone(),
        agents: new Set(editing ? [] : S.agents().filter(agent => ctx.installed(agent.id)).map(agent => agent.id)), agentsTouched: false,
        // Fixed at opening: a window that reloaded mustn't save what it read before that.
        revision: ctx.revision(), stale: false,
        provider: null, listOpen: false, option: 0, asAddress: false,
        // `held`: the key was entered for another destination, so it waits for a press. `choice` counts destinations chosen.
        held: false, choice: 0,
        // The address was left before the provider list arrived, so what it means is decided then.
        waiting: false,
        managementKey: '', limitsOpen: limits, refusedKeys: new Set(), replacingLimits: limits, allowPrivate: false,
      };
      if (replaceKey) view.keySource = 'type';
      active = view;
      const original = JSON.stringify([view.url, view.name]);

      const presetNow = () => S.presetOf(view.preset);
      // ---- one field for a provider's name or an address --------------------------
      const searching = () => !editing && S.cardOf(view.preset) === 'custom';
      /** Typed, but neither a provider nor an address yet. */
      const unresolved = () => searching() && !view.asAddress && !S.isAddress(view.url) && (S.isWord(view.url) || matches().rows.length > 0 || Boolean(view.url.trim()) && directory.state === 'loading');
      /** One word can name a container on this network. Two can't. */
      const couldBeHost = () => S.isWord(view.url) && !/\s/.test(view.url.trim());
      const matches = () => S.findProviders(directory.providers, view.url);
      /** What the open list offers, or null when there's nothing to show. */
      const listing = () => {
        if (!searching() || !view.listOpen || view.asAddress || !view.url.trim() || S.isAddress(view.url)) return null;
        const { rows, more } = matches();
        if (!rows.length && !unresolved()) return null;
        return { rows, more, options: [...rows.map(row => row.provider), ...(/\s/.test(view.url.trim()) ? [] : [null])] };
      };
      /** Enter takes the first match for a word. Something with a dot may be an address, so only in full. */
      const firstOption = () => {
        const { rows } = matches();
        if (!rows.length) return couldBeHost() && directory.state === 'ready' ? 0 : -1;
        return S.isWord(view.url) || S.exactProvider(directory.providers, view.url) === rows[0].provider ? 0 : -1;
      };
      /** A key entered for one place never follows to another on its own, not even from a test or an add already under way. */
      const newDestination = () => { view.waiting = false; view.choice++; view.held = keyed(); };
      const chooseProvider = (provider, { focus = true } = {}) => {
        view.listOpen = false; view.asAddress = false; view.provider = provider; newDestination();
        view.url = provider.url ?? ''; view.urlTouched = false; view.allowPrivate = false;
        view.preset = provider.url ? S.presetAt(provider.url) : 'custom'; view.presetTouched = true;
        view.result = null; view.tested = ''; view.errors = {}; view.error = null; paint();
        if (!focus) return;
        const next = view.layer.panel.querySelector(provider.url ? '#gw-key' : '#gw-url') || view.layer.panel.querySelector('[data-key="gw-test"]');
        next?.focus({ preventScroll: true });
        Kit.announce(provider.url ? t('Address filled in for {name}.', { name: provider.name }) : t('{site} has no address for {name}.', { site: 'models.dev', name: provider.name }));
      };
      const useAsAddress = () => { view.listOpen = false; view.asAddress = true; view.provider = null; view.errors = {}; paint(); testWhenReady(); };
      const chooseOption = index => { const found = listing(); if (!found || !Number.isInteger(index) || index < 0 || index >= found.options.length) return false; const provider = found.options[index]; if (provider) chooseProvider(provider); else useAsAddress(); return true; };
      const askForProvider = () => { view.errors = { url: t('Choose a provider from the list, or enter a full address.') }; paint(); };

      /** Leaving the field is the moment to say what was typed: a provider in full, an address, or neither yet. */
      const leaveAddress = () => {
        if (view.provider?.url) return;
        if (directory.state === 'loading' && unresolved()) { view.waiting = true; return; }
        const exact = view.asAddress ? null : S.exactProvider(directory.providers, view.url);
        if (exact) return chooseProvider(exact, { focus: false });
        // Nothing by that name, so it's the address it could be. That still asks before a key is sent.
        if (unresolved() && couldBeHost() && directory.state === 'ready' && !matches().rows.length) return useAsAddress();
        if (unresolved()) return askForProvider();
        testWhenReady();
      };

      const suggested = () => {
        if (view.provider) return view.provider.name;
        if (presetNow()?.id !== 'custom') return presetNow()?.name || '';
        try { return new URL(/^[a-z]+:\/\//i.test(view.url) ? view.url : 'http://' + view.url).hostname.split('.').slice(-2, -1)[0] || ''; } catch { return ''; }
      };
      const nameNow = () => view.name.trim() || suggested();
      const dirty = () => Boolean(view.key) || Boolean(view.managementKey) || JSON.stringify([view.url, view.name]) !== original && (editing || view.urlTouched && !unresolved() || view.nameTouched);
      // Nothing typed leaves the saved key in place, on the server's side.
      const keyNow = () => view.keySource === 'vault' ? { credentialId: view.credentialId } : view.keySource === 'type' && view.key.trim() ? { key: view.key.trim() } : {};
      const keyed = () => view.keySource !== 'type' || Boolean(view.key.trim()) || gateway?.key.state === 'saved';
      const signature = () => JSON.stringify([view.url.trim(), keyNow(), view.allowPrivate]);
      const untested = () => !view.result || view.tested !== signature();

      const paint = () => { if (active !== view || view.layer?.closed) return; view.layer.render(); sync(); };
      view.repaint = paint;
      view.relist = () => {
        if (view.listOpen) view.option = firstOption();
        if (view.waiting && !view.listOpen) { view.waiting = false; leaveAddress(); }
        paint();
      };
      const sync = () => {
        for (const input of view.layer.panel.querySelectorAll('[data-gw-field]')) {
          const value = view[input.dataset.gwField] ?? '';
          if (input.value !== String(value)) input.value = value;
        }
        const name = view.layer.panel.querySelector('#gw-name');
        if (name) name.placeholder = suggested() || t('My gateway');
      };
      view.close = async reason => {
        if (view.busy) { Kit.announce(t('Wait for this to finish.')); return false; }
        if (dirty()) {
          view.closing = true;
          const yes = await Kit.confirm({ title: editing ? t('Discard your changes?') : t('Discard this gateway?'), body: t('What you’ve entered hasn’t been saved.'), confirm: tc('button', 'Discard'), tone: 'danger' });
          view.closing = false;
          if (!yes || active !== view) return false;
        }
        view.layer.close(reason);
        return true;
      };
      const beforeUnload = event => { if (view.busy || dirty()) { event.preventDefault(); event.returnValue = ''; } };
      window.addEventListener('beforeunload', beforeUnload);

      // ---- testing ---------------------------------------------------------------
      const pickPreset = id => {
        if (S.cardOf(view.preset) === id) return;
        const previous = S.presetOf(view.preset), next = S.presetOf(id), searched = unresolved();
        view.preset = id; view.presetTouched = true; view.provider = null; view.listOpen = false; view.asAddress = false; newDestination();
        // Only replace an address that came from the last preset.
        if (!view.urlTouched || searched || view.url === (previous?.url ?? '')) { view.url = next.url; view.urlTouched = false; view.allowPrivate = false; }
        else view.asAddress = true;
        view.result = null; view.tested = ''; view.errors = {}; view.error = null; paint();
        if (searching()) void loadDirectory();
        view.layer.panel.querySelector('#gw-url')?.focus({ preventScroll: true });
      };
      const runTest = () => {
        if (view.testing) return view.testing;
        if (unresolved()) { view.listOpen = true; view.option = firstOption(); askForProvider(); view.layer.panel.querySelector('#gw-url')?.focus({ preventScroll: true }); return Promise.resolve(null); }
        const asked = signature();
        view.held = false;
        view.busy = 'test'; view.result = null; view.errors = {}; view.error = null; paint();
        view.testing = ctx.api('/gateways/test', { body: { url: view.url, ...keyNow(), ...(view.allowPrivate ? { allowPrivateHost: true } : {}), ...(view.id ? { id: view.id } : {}) } }).then(response => {
          view.busy = null; view.testing = null;
          if (active !== view) return null;
          // Someone kept typing: this answer is about an address that's gone, and must not put it back.
          if (signature() !== asked) { paint(); testWhenReady(); return view.testing; }
          if (!response.ok) {
            const field = response.data?.field;
            if (field) view.errors[field] = response.error; else view.error = response.error;
            if (field === 'url') view.errors.urlCode = response.data.code;
            paint();
            return null;
          }
          const result = response.data.result;
          view.result = result;
          if (result.url) view.url = result.url;
          view.tested = signature();
          // A gateway that says what it is beats the card someone left selected.
          if (result.product && S.presetOf(result.product) && result.product !== view.preset && (view.preset === 'custom' || !view.presetTouched)) view.preset = result.product;
          if (!editing && result.ok && !view.agentsTouched) view.agents = new Set(S.agents().filter(agent => ctx.installed(agent.id) && S.availability(agent, result).usable).map(agent => agent.id));
          paint();
          // On a phone the answer lands below the fold, and a button that seems to do nothing gets pressed again.
          if (Kit.isPhone()) view.layer.panel.querySelector('[data-key="gw-check"]')?.scrollIntoView({ block: 'nearest', behavior: Kit.REDUCED.matches ? 'auto' : 'smooth' });
          return result;
        });
        return view.testing;
      };
      /** Test once there's enough to test. An address alone would only report that it needs a key. */
      const testWhenReady = () => {
        if (view.busy || view.held || !view.url.trim() || !untested() || unresolved()) return;
        // `Z.AI` could be a name or an address. Without the list to tell, a press decides.
        if (searching() && !view.asAddress && !S.isAddress(view.url) && directory.state !== 'ready') return;
        if (!keyed() && (view.provider || presetNow()?.id !== 'custom')) return;
        void runTest();
      };

      const connectionChanged = () => view.url.trim() !== gateway.url || Boolean(view.key.trim()) || (view.keySource === 'vault' && view.credentialId !== gateway.key.credentialId);
      const restarts = () => editing && connectionChanged() ? gateway.agents.filter(agent => agent.connected) : [];
      const failed = () => Boolean(view.result && !view.result.ok);
      const limitsAllowed = () => Boolean(presetNow()?.hub) && ctx.hubs();
      const limitsNow = () => limitsAllowed() && view.managementKey.trim() ? { managementKey: view.managementKey.trim() } : {};
      const refusedAgain = () => view.refusedKeys.has(view.managementKey.trim());
      // A hub at the address that this gateway didn't set up belongs to someone's T3 settings.
      const foreignHub = () => !gateway?.limits?.owned && ctx.hubAt(view.url.trim());
      const refuseLimits = response => {
        // Only a wrong key is held against it. "Locked out" and "turned off" aren't about the key.
        if (response.data?.limits?.code === 'rejected') view.refusedKeys.add(view.managementKey.trim());
        view.errors.managementKey = response.error;
        view.errors.managementHint = response.data?.hint || '';
        view.limitsOpen = true;
        paint();
        const input = view.layer.panel.querySelector('#gw-management-key');
        input?.focus({ preventScroll: true });
        input?.closest('.tc-form-field')?.scrollIntoView({ block: 'nearest', behavior: Kit.REDUCED.matches ? 'auto' : 'smooth' });
      };
      const selection = () => S.agents().filter(agent => view.agents.has(agent.id) && ctx.installed(agent.id) && S.availability(agent, view.result).usable).map(agent => agent.id);
      const canSubmit = () => !view.busy && !view.stale && !refusedAgain() && view.url.trim() && (editing || selection().length);

      const finish = response => {
        ctx.accepted(response.data); ctx.reportFailures(response);
        view.key = ''; view.managementKey = '';
        view.layer.close('saved');
      };
      const handleFailure = async response => {
        if (response.data?.field === 'managementKey') return refuseLimits(response);
        if (response.data?.code === 'private-host') {
          view.errors.url = response.error;
          view.result = { ok: false, code: 'private-host', confirmHost: response.data.confirmHost, message: response.error };
          view.tested = '';
        }
        view.error = response.error;
        if (response.data?.code === 'conflict') { view.stale = editing; await ctx.reload(); if (!editing) view.revision = ctx.revision(); }
        paint();
      };
      const save = async ({ anyway = false } = {}) => {
        if (!canSubmit()) return;
        const nameOnly = editing && !connectionChanged(), { choice } = view;
        if (!nameOnly && !anyway) {
          let result = view.testing ? await view.testing : untested() ? await runTest() : view.result;
          if (view.choice !== choice) return;
          // Waiting on a test of something since changed: the changed version decides.
          if (!result && active === view && !view.error && !Object.keys(view.errors).length && untested()) result = await runTest();
          if (!result?.ok) return;
        }
        // Anything could have changed while that test ran.
        if (active !== view || view.choice !== choice || !canSubmit()) return;
        view.busy = 'save'; view.error = null; paint();
        const response = editing
          ? await ctx.api('/gateways/save', { body: { id: view.id, revision: view.revision, gateway: { url: view.url, name: nameNow(), preset: view.preset }, ...keyNow(), ...limitsNow(), ...(view.allowPrivate ? { allowPrivateHost: true } : {}) } })
          : await ctx.api('/gateways/create', { body: { revision: view.revision, gateway: { name: nameNow(), preset: view.preset, url: view.url, agents: selection() }, ...keyNow(), ...limitsNow(), ...(view.allowPrivate ? { allowPrivateHost: true } : {}) } });
        view.busy = null;
        if (active !== view) return;
        if (!response.ok) return handleFailure(response);
        const name = nameNow(), first = S.instanceNames(selection(), name)[0], results = response.data.results || [], allFailed = results.length > 0 && results.every(result => !result.ok);
        finish(response);
        if (allFailed) return;
        Kit.toast(editing ? t('Saved {name}', { name }) : t('Added {name}', { name }), editing ? {} : { detail: first ? t('Choose {name} in {product}’s model picker.', { name: first, product: 'T3 Code' }) : undefined });
        if (response.data.limitsStopped) Kit.toast(t('Limits stopped for {name}', { name }), { detail: t('Its management key was checked at the old address. Set it up again to bring them back.') });
      };
      const useSuggestion = url => { view.url = url; view.urlTouched = true; view.allowPrivate = false; view.result = null; paint(); void runTest(); };
      const pickSavedKey = button => Kit.menu(button, { label: t('Saved keys'), head: t('Saved in the Vault'), items: ctx.keys().map(entry => ({ label: entry.id, icon: 'key-round', run: () => { view.keySource = 'vault'; view.held = false; view.credentialId = entry.id; view.key = ''; view.result = null; paint(); testWhenReady(); } })) });

      // ---- the form --------------------------------------------------------------
      const field = (id, label, input, hint, error) => html`<div class="tc-form-field" data-key="gw-field-${id}"><label class="tc-label" for="gw-${id}">${label}</label>${input}${error ? html`<p class="tc-hint tc-hint--err" role="alert">${error}</p>` : hint ? html`<p class="tc-hint">${hint}</p>` : ''}</div>`;
      const presetTile = entry => entry.mark ? html`<span class="tc-tile tc-tile--mark" aria-hidden="true">${raw(T3C.agentMark(entry.mark))}</span>` : html`<span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('waypoints')}</span>`;
      // Leaving the address starts a test, so a press on a card can land during one. It still counts.
      const presetPicker = () => html`<div class="tc-gw-presets" role="radiogroup" aria-label="${t('Gateway type')}" data-key="gw-presets">${S.cards().map(entry => html`<button class="tc-gw-preset" type="button" role="radio" aria-checked="${String(S.cardOf(view.preset) === entry.id)}" data-key="gw-preset-${entry.id}" data-gw-editor="preset" data-id="${entry.id}"${disabled(view.busy === 'save')}>${presetTile(entry)}<span class="tc-gw-preset-text"><strong>${S.cardText(entry).name}</strong><small>${S.cardText(entry).blurb}</small></span></button>`)}</div>`;
      const marked = ({ provider, match }) => match ? html`${provider.name.slice(0, match[0])}<mark>${provider.name.slice(...match)}</mark>${provider.name.slice(match[1])}` : provider.name;
      const providerList = found => {
        const option = (index, key, content) => html`<li class="tc-option" role="option" id="gw-option-${index}" data-key="${key}" data-gw-option="${index}" aria-selected="${String(view.option === index)}">${content}</li>`;
        const note = found.rows.length ? '' : directory.state === 'loading' ? html`<div class="tc-combobox-note" role="status"><span class="tc-spinner" aria-hidden="true"></span>${t('Loading providers…')}</div>`
          : html`<div class="tc-combobox-note" role="status">${directory.state === 'failed' ? t('The provider list didn’t load. Paste the address instead.') : t('No provider matches “{query}”. Paste its address instead.', { query: view.url.trim() })}</div>`;
        const foot = found.more ? tn(found.more, '{count} more match. Keep typing.', '{count} more matches. Keep typing.') : t('Names and addresses from {site}, not checked by Setup.', { site: 'models.dev' });
        return html`<div class="tc-gw-suggest" data-key="gw-suggest">${note}${!found.options.length ? '' : html`<ul class="tc-listbox" id="gw-providers" role="listbox" aria-label="${t('Providers')}">${found.options.map((provider, index) => provider
          ? option(index, 'gw-provider-' + provider.id, html`<span class="tc-truncate">${marked(found.rows[index])}</span><span class="${'tc-option-meta' + (provider.url ? ' tc-mono' : '')}">${provider.url ? found.rows[index].host : t('No address listed')}</span>`)
          : option(index, 'gw-provider-address', html`<span class="tc-truncate">${t('Use “{text}” as an address', { text: view.url.trim() })}</span>`))}</ul>`}${found.rows.length ? html`<p class="tc-gw-suggest-foot">${foot}</p>` : ''}</div>`;
      };
      const providerHint = () => {
        const provider = view.provider;
        if (provider?.url) return t('Address from {site}. Your key is sent to {host}.', { site: 'models.dev', host: S.hostOf(provider.url) });
        if (provider && !view.url.trim()) return provider.doc
          ? html`${th('{site} has no address for {name}. Paste it from {docs}.', { site: 'models.dev', name: provider.name, docs: html`<a class="tc-cred-link" href="${provider.doc}" target="_blank" rel="noopener noreferrer">${t('its docs')}</a>` })}`
          : t('{site} has no address for {name}. Paste it here.', { site: 'models.dev', name: provider.name });
        return view.url.trim() ? '' : t('Search for a hosted provider, or paste any address.');
      };
      const searchField = () => {
        const found = listing();
        return html`<div class="tc-form-field tc-gw-search" data-key="gw-field-url"><label class="tc-label" for="gw-url">${t('Provider or address')}</label><div class="tc-gw-search-box"><input class="tc-input" id="gw-url" data-gw-field="url" data-key="gw-url" type="text" role="combobox" aria-autocomplete="list" aria-expanded="${String(Boolean(found?.options.length))}" aria-controls="gw-providers"${found && view.option >= 0 ? html` aria-activedescendant="gw-option-${view.option}"` : ''} aria-describedby="gw-url-hint" autocomplete="off" spellcheck="false" autocapitalize="off" placeholder="${t('Name or https://…')}"${view.errors.url ? raw(' aria-invalid="true"') : ''}${disabled(view.busy === 'save')}>${found ? providerList(found) : ''}</div>${view.errors.url ? html`<p class="tc-hint tc-hint--err" id="gw-url-hint" role="alert">${view.errors.url}</p>` : html`<p class="tc-hint" id="gw-url-hint">${view.result?.notes?.[0] || providerHint() || t('Agents reach it from inside this container.')}</p>`}</div>`;
      };
      const addressField = () => searching() ? searchField() : field('url', tc('field', 'Address'),
        html`<input class="tc-input tc-input--mono" id="gw-url" data-gw-field="url" data-key="gw-url" type="url" inputmode="url" autocomplete="off" spellcheck="false" autocapitalize="off" placeholder="http://gateway:8317"${view.errors.url ? raw(' aria-invalid="true"') : ''}${disabled(view.busy === 'save')}>`,
        view.result?.notes?.[0] || t('Agents reach it from inside this container.'), view.errors.url);
      const keyField = () => {
        const saved = view.keySource === 'saved' || view.keySource === 'vault', keys = ctx.keys();
        const head = html`<div class="tc-label"><label for="gw-key">${t('API key')}</label>${keys.length && !saved ? html`<button class="tc-btn tc-btn--link tc-btn--xs" type="button" data-key="gw-saved-keys" data-gw-editor="saved-keys" aria-haspopup="menu">${t('Use a saved key')}</button>` : ''}</div>`;
        if (saved) return html`<div class="tc-form-field" data-key="gw-field-key">${head}<div class="tc-gw-held">${icon('lock')}<span>${th('Saved in the Vault as {key}', { key: html`<code>${view.credentialId}</code>` })}</span><span class="tc-spacer"></span><button class="tc-btn tc-btn--xs" type="button" data-key="gw-replace-key" data-gw-editor="replace-key"${disabled(view.busy)}>${tc('button', 'Replace')}</button></div></div>`;
        return html`<div class="tc-form-field" data-key="gw-field-key">${head}<input class="tc-input tc-input--mono" id="gw-key" data-gw-field="key" data-key="gw-key" type="password" autocomplete="new-password" spellcheck="false" autocapitalize="off" placeholder="${view.replacing ? t('The new key') : presetNow()?.id === 'custom' && !view.provider ? t('Optional') : ''}"${view.errors.key ? raw(' aria-invalid="true"') : ''}${disabled(view.busy === 'save')}>${view.errors.key ? html`<p class="tc-hint tc-hint--err" role="alert">${view.errors.key}</p>` : html`<p class="tc-hint">${view.provider && presetNow()?.id === 'custom' ? t('Your {name} key.', { name: view.provider.name }) : presetNow()?.id === 'custom' ? t('Leave this empty if your gateway doesn’t ask for one.') : presetNow()?.keyHint} ${t('It’s saved in the Vault.')}</p>`}</div>`;
      };
      const nameField = () => field('name', tc('field', 'Name'),
        html`<input class="tc-input" id="gw-name" data-gw-field="name" data-key="gw-name" type="text" autocomplete="off" maxlength="40" spellcheck="false"${view.errors.name ? raw(' aria-invalid="true"') : ''}${disabled(view.busy === 'save')}>`,
        html`${th('Shown in {product} as {name}', { product: 'T3 Code', name: html`<b>Claude · ${nameNow() || tc('field', 'Name')}</b>` })}`, view.errors.name);
      const check = () => {
        if (view.busy === 'test') return html`<div class="tc-gw-check" data-key="gw-check" role="status"><span class="tc-spinner" aria-hidden="true"></span><span class="tc-gw-check-text"><strong>${t('Testing from this container…')}</strong></span></div>`;
        const result = view.result;
        if (!result) {
          // Nothing changed yet, so the last health check still speaks for this address.
          const held = editing && !connectionChanged() ? gateway.check : null;
          if (held?.ok) return html`<div class="tc-gw-check" data-tone="ok" data-key="gw-check">${icon('circle-check')}<span class="tc-gw-check-text"><strong>${t('Connected')}</strong><span>${[held.listed ? S.models(held.count) : '', t('tested {time}', { time: T3Model.relTime(held.at, Date.now()) })].filter(Boolean).join(' · ')}</span></span><button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-key="gw-test" data-gw-editor="test">${t('Test again')}</button></div>`;
          return html`<div class="tc-gw-check" data-key="gw-check">${icon('circle-dashed')}<span class="tc-gw-check-text"><strong>${t('Not tested yet')}</strong><span>${t('From this container, and it can’t spend tokens.')}</span></span><button class="tc-btn tc-btn--xs" type="button" data-key="gw-test" data-gw-editor="test"${disabled(!view.url.trim())}>${tc('button', 'Test')}</button></div>`;
        }
        if (result.code === 'private-host') return html`<div class="tc-gw-check" data-tone="danger" data-key="gw-check" role="alert">${icon('circle-alert')}<span class="tc-gw-check-text"><strong>${t('Confirm “{host}” before any key is sent', { host: result.confirmHost || result.host || view.url.trim() })}</strong>${result.hint ? html`<span>${result.hint}</span>` : ''}</span><button class="tc-btn tc-btn--xs" type="button" data-key="gw-test" data-gw-editor="test">${t('Test again')}</button></div>`;
        if (!result.ok) return html`<div class="tc-gw-check" data-tone="danger" data-key="gw-check" role="alert">${icon('circle-alert')}<span class="tc-gw-check-text"><strong>${result.message}</strong>${result.hint ? html`<span>${result.hint}</span>` : ''}</span>${result.fix?.url ? html`<button class="tc-btn tc-btn--xs" type="button" data-key="gw-fix" data-gw-editor="fix" data-url="${result.fix.url}">${result.fix.label}</button>` : html`<button class="tc-btn tc-btn--xs" type="button" data-key="gw-test" data-gw-editor="test">${t('Test again')}</button>`}</div>`;
        const product = result.product && S.presetOf(result.product) ? S.presetOf(result.product).name : null;
        const facts = [t('{ms} ms', { ms: T3I18n.number(result.ms, { useGrouping: false }) }), result.models.listed ? S.models(result.models.ids.length) : t('No model list'), product].filter(Boolean);
        return html`<div class="tc-gw-check" data-tone="ok" data-key="gw-check" role="status">${icon('circle-check')}<span class="tc-gw-check-text"><strong>${t('Connected')}</strong><span>${facts.join(' · ')}</span>${result.insecure ? html`<span class="tc-warnline">${t('This is plain http on a public address, so the key isn’t protected in transit.')}</span>` : ''}</span><button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-key="gw-test" data-gw-editor="test">${t('Test again')}</button></div>`;
      };
      const limitsField = () => {
        if (!limitsAllowed()) return '';
        const held = editing ? gateway.limits : null, set = held && held.state !== 'off', moved = editing && held?.owned && view.url.trim() !== gateway.url;
        if (foreignHub()) return html`<div class="tc-form-field" data-key="gw-field-limits"><div class="tc-label"><span>${t('Limits')}</span></div><div class="tc-gw-held">${icon('gauge')}<span>${t('Already set up for this address')}</span></div></div>`;
        if (set && !view.replacingLimits && !moved) {
          const state = S.limitsState(held);
          return html`<div class="tc-form-field" data-key="gw-field-limits"><div class="tc-label"><span>${t('Limits')}</span></div><div class="tc-gw-held">${icon('gauge')}<span>${t('Showing in {product}', { product: 'T3 Code' })} · ${state.label}</span><span class="tc-spacer"></span><button class="tc-btn tc-btn--xs" type="button" data-key="gw-replace-limits" data-gw-editor="replace-limits"${disabled(view.busy)}>${t('Replace key')}</button></div></div>`;
        }
        const error = view.errors.managementKey || (refusedAgain() ? t('The gateway already turned this key down.') : '');
        return html`<details class="tc-gw-optional" data-key="gw-field-limits"${view.limitsOpen || moved ? raw(' open') : ''}><summary>${icon('chevron-right', 'tc-gw-optional-chev')}<span>${t('Show account limits in {product}', { product: 'T3 Code' })}</span><span class="tc-muted">${t('optional')}</span></summary><div class="tc-form-field"><label class="tc-label" for="gw-management-key">${t('Management key')}</label><input class="tc-input tc-input--mono" id="gw-management-key" data-gw-field="managementKey" data-key="gw-management-key" type="password" autocomplete="new-password" spellcheck="false" autocapitalize="off"${error ? raw(' aria-invalid="true"') : ''}${disabled(view.busy === 'save')}>${error ? html`<p class="tc-hint tc-hint--err" role="alert">${error}${view.errors.managementHint ? ' ' + view.errors.managementHint : ''}</p>` : html`<p class="tc-hint">${moved ? t('The key was checked at the old address, so Limits stop unless you enter it again.') : t('The key you chose for its management API. {product} keeps it in its own secret store, so agents can’t ask for it by name.', { product: 'T3 Code' })}</p>`}</div></details>`;
      };
      const conflict = () => ctx.conflicts().find(entry => entry.agent === 'claude' && (editing ? gateway.agents.some(agent => agent.id === 'claude' && agent.connected) : view.agents.has('claude')));
      const conflictBlock = () => {
        const found = conflict();
        return found && !found.active ? html`<div class="tc-notice tc-notice--warn" role="status" data-key="gw-editor-conflict">${icon('triangle-alert')}<div class="tc-notice-body"><strong class="tc-notice-title">${t('{agent}’s settings file would override this', { agent: 'Claude Code' })}</strong><span class="tc-notice-desc">${S.conflictSentence(found)}</span></div><button class="tc-btn tc-btn--sm" type="button" data-key="gw-editor-fix" data-gw-editor="fix-conflict" data-id="${found.id}">${t('Review…')}</button></div>` : '';
      };
      const privateField = () => {
        const needs = view.result?.code === 'private-host' || view.errors.urlCode === 'private-host';
        if (!needs && !view.allowPrivate) return '';
        let host = view.result?.confirmHost;
        if (!host) { try { host = new URL(/^[a-z]+:\/\//i.test(view.url) ? view.url : 'http://' + view.url).host; } catch { host = view.url; } }
        return html`<div class="tc-form-field" data-key="gw-field-private"><label class="tc-gw-private"><input class="tc-checkbox" type="checkbox" data-gw-private${view.allowPrivate ? raw(' checked') : ''}${disabled(view.busy === 'save')}>${t('I trust {host} with these credentials', { host })}</label><p class="tc-hint">${t('Local names, loopback and metadata addresses need confirmation before a key is sent.')}</p></div>`;
      };
      const main = () => html`${view.error ? html`<div class="tc-notice tc-notice--danger" role="alert">${icon('circle-alert')}<div class="tc-notice-body"><strong class="tc-notice-title">${t('That didn’t finish')}</strong><span class="tc-notice-desc">${view.error}</span></div>${view.stale ? html`<button class="tc-btn tc-btn--sm" type="button" data-key="gw-reopen" data-gw-editor="reopen">${t('Reopen')}</button>` : ''}</div>` : ''}${conflictBlock()}<div class="tc-form">${editing ? '' : presetPicker()}${addressField()}${privateField()}${keyField()}${check()}${nameField()}${limitsField()}</div>`;

      // ---- the rail --------------------------------------------------------------
      const pickRow = agent => {
        const fit = S.availability(agent, view.result), present = ctx.installed(agent.id), usable = fit.usable && present, on = usable && view.agents.has(agent.id);
        const note = !present ? t('Not installed') : !fit.usable ? t('This gateway has no {protocol}', { protocol: S.protocolShort(agent.protocol) }) : [fit.offered === null ? '' : S.models(fit.offered), S.protocolShort(agent.protocol)].filter(Boolean).join(' · ');
        return html`<label class="tc-agentpick-row" data-key="gw-pick-${agent.id}" data-off="${String(!on)}"${fit.unconfirmed ? html` title="${t('The gateway didn’t confirm this route.')}"` : ''}><input class="tc-checkbox" type="checkbox" data-gw-agent="${agent.id}"${checked(on)}${disabled(view.busy === 'save' || !usable)}><span class="tc-tile tc-tile--mark tc-tile--xs" aria-hidden="true">${raw(T3C.agentMark(agent.id))}</span><span class="tc-row-main"><span class="tc-avail-name">${agent.name}</span><span class="tc-avail-note">${note}</span></span></label>`;
      };
      const editRow = row => {
        const agent = S.agentOf(row.id), restarting = restarts().some(entry => entry.id === row.id);
        return html`<div class="tc-agentpick-row tc-gw-editrow" data-key="gw-pick-${row.id}" data-off="${String(!row.connected)}"><span class="tc-tile tc-tile--mark tc-tile--xs" aria-hidden="true">${raw(T3C.agentMark(row.id))}</span><span class="tc-row-main"><span class="tc-avail-name">${agent.name}</span><span class="tc-avail-note">${!row.connected ? t('Not using this gateway') : restarting ? tc('status', 'Restarts') : t('Stays as it is')}</span></span></div>`;
      };
      const planStat = (count, message) => {
        const number = T3I18n.number(count), index = message.indexOf(number);
        if (index === -1) return html`<div class="tc-plan-stat"><span>${message}</span></div>`;
        const before = message.slice(0, index).trimEnd(), after = message.slice(index + number.length).trimStart();
        return html`<div class="tc-plan-stat">${before ? html`<span>${before}</span>` : ''}<strong>${number}</strong>${after ? html`<span>${after}</span>` : ''}</div>`;
      };
      const stat = () => {
        if (editing) {
          const count = restarts().length;
          return html`<div class="tc-plan-section" data-key="gw-plan">${planStat(count, tn(count, '{count} agent restarts', '{count} agents restart'))}<p class="tc-hint">${count ? (count === 1 ? t('Turns running on it stop. Threads continue on the next message.') : t('Turns running on them stop. Threads continue on the next message.')) : view.name.trim() !== gateway.name ? t('A new name only changes what {product}’s picker shows.', { product: 'T3 Code' }) : t('Nothing has changed yet.')}</p></div>`;
        }
        const names = S.instanceNames(selection(), nameNow() || tc('field', 'Name'));
        return html`<div class="tc-plan-section" data-key="gw-plan">${planStat(names.length, tn(names.length, '{count} entry in {product}’s picker', '{count} entries in {product}’s picker', { product: 'T3 Code' }))}<p class="tc-hint">${names.length ? t('{names}.', { names: S.listOf(names) }) : t('Choose an agent above.')}</p></div>`;
      };
      const rail = () => {
        const count = editing ? restarts().length : selection().length, label = editing ? t('When you save') : t('Use in');
        return html`<details class="tc-wizard-rail-wrap"${view.railOpen || !Kit.isPhone() ? raw(' open data-open') : ''}><summary class="tc-wizard-rail-toggle"><span>${label}${editing ? '' : ' · ' + tn(count, '{count} agent', '{count} agents')}</span>${icon('chevron-down')}</summary><aside class="tc-wizard-rail"><span class="tc-insp-label">${label}</span><div class="tc-agentpick">${editing ? gateway.agents.map(editRow) : S.agents().map(pickRow)}</div>${stat()}<div class="tc-plan-bottom"><p class="tc-hint tc-gw-assure">${icon('shield-check')}<span>${t('Your direct sign-ins, threads, skills and {protocol} servers stay as they are.', { protocol: 'MCP' })}</span></p></div></aside></details>`;
      };

      // ---- the frame -------------------------------------------------------------
      const submitLabel = () => {
        if (view.busy === 'save') return editing ? t('Saving…') : t('Adding…');
        if (view.busy === 'test') return t('Testing…');
        if (editing) return restarts().length ? tn(restarts().length, 'Save and restart {count} agent', 'Save and restart {count} agents') : tc('button', 'Save');
        return selection().length ? tn(selection().length, 'Add to {count} agent', 'Add to {count} agents') : t('Add gateway');
      };
      const head = () => html`<div class="tc-wizard-head">${presetTile(presetNow() || {})}<div class="tc-sheet-head-text"><h2 class="tc-sheet-title" id="gw-editor-title">${editing ? t('Edit {name}', { name: gateway.name }) : t('Add a gateway')}</h2><span class="tc-small tc-muted">${editing ? [presetNow()?.id === 'custom' ? '' : presetNow()?.name, t('added {time}', { time: T3Model.relTime(gateway.createdAt, Date.now()) })].filter(Boolean).join(' · ') : t('Connect once. Each agent gets its own entry in {product}.', { product: 'T3 Code' })}</span></div><span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-key="gw-close" data-gw-editor="close" aria-label="${tc('button', 'Close')}"${disabled(view.busy === 'save')}>${icon('x')}</button></div>`;
      const shortcut = () => html`<kbd class="tc-kbd">${T3C.copyKeys?.startsWith('⌘') ? '⌘' : 'Ctrl'}</kbd><kbd class="tc-kbd">↵</kbd>`;
      const foot = () => html`<div class="tc-wizard-foot"><span class="tc-hint tc-gw-foot-hint">${editing ? th('{keys} to save', { keys: shortcut() }) : th('{keys} to add', { keys: shortcut() })}</span><span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost" type="button" data-key="gw-cancel" data-gw-editor="close"${disabled(view.busy === 'save')}>${t('Cancel')}</button>${failed() && S.canContinueAnyway(view.result) ? html`<button class="tc-btn" type="button" data-key="gw-anyway" data-gw-editor="anyway"${disabled(view.busy || (!editing && !selection().length))}>${editing ? t('Save anyway') : t('Add anyway')}</button>` : ''}<button class="tc-btn tc-btn--primary" type="submit" data-key="gw-submit"${disabled(!canSubmit() || failed())}>${view.busy === 'save' ? html`<span class="tc-spinner" aria-hidden="true"></span>` : ''}${submitLabel()}</button></div>`;

      view.layer = Kit.open({
        kind: 'center', backdrop: 'ignore', focus: replaceKey ? '#gw-key' : limits ? '#gw-management-key' : editing ? '#gw-url' : '#gw-url',
        panel: { tag: 'form', class: 'tc-wizard tc-mcp-editor tc-gw-editor', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'gw-editor-title', autocomplete: 'off', novalidate: true },
        onEscape: () => { if (listing()) { view.listOpen = false; paint(); } else void view.close('escape'); },
        onClose: () => { view.key = ''; view.managementKey = ''; window.removeEventListener('beforeunload', beforeUnload); if (active === view) active = null; },
        render: () => html`${head()}<div class="tc-wizard-grid"><div class="tc-wizard-main" data-key="gw-editor-main">${main()}</div>${rail()}</div>${foot()}`,
      });
      const panel = view.layer.panel;
      panel.addEventListener('input', event => {
        const name = event.target.dataset.gwField;
        if (!name) return;
        view[name] = event.target.value;
        if (name === 'url') {
          view.urlTouched = true; view.allowPrivate = false; view.asAddress = false; view.waiting = false; delete view.errors.url;
          // A provider without an address keeps its name while one is pasted in.
          if (view.provider?.url || S.isWord(view.url)) view.provider = null;
          if (searching()) { view.preset = 'custom'; view.listOpen = true; view.option = firstOption(); }
        }
        if (name === 'url' || name === 'key') view.held = false;
        if (name === 'name') view.nameTouched = true;
        if (name === 'managementKey') { delete view.errors.managementKey; delete view.errors.managementHint; }
        if ((name === 'url' || name === 'key') && view.result && untested()) { view.result = null; view.errors = {}; view.error = null; }
        if (name === 'key' && view.errors.key) delete view.errors.key;
        paint();
        if (name === 'url') panel.querySelector('#gw-providers')?.scrollTo?.(0, 0);
      });
      // Leaving a field is the moment it's finished. Never the management key: see above.
      panel.addEventListener('change', event => {
        if (event.target.id === 'gw-url' && searching()) return leaveAddress();
        if (event.target.id === 'gw-url' || event.target.id === 'gw-key') testWhenReady();
        if (event.target.matches('[data-gw-private]')) {
          view.allowPrivate = event.target.checked; view.held = false;
          view.result = null; view.tested = ''; view.errors = {};
          paint(); testWhenReady(); return;
        }
        if (event.target.dataset.gwAgent) {
          view.agentsTouched = true;
          if (event.target.checked) view.agents.add(event.target.dataset.gwAgent); else view.agents.delete(event.target.dataset.gwAgent);
          paint();
        }
      });
      panel.addEventListener('toggle', event => {
        if (event.target.matches('.tc-gw-optional')) view.limitsOpen = event.target.open;
        if (event.target.matches('.tc-wizard-rail-wrap') && Kit.isPhone()) { view.railOpen = event.target.open; event.target.toggleAttribute('data-open', view.railOpen); }
      }, true);
      // The list belongs to the field: it opens with it, closes with it, and the field keeps focus.
      panel.addEventListener('focusin', event => { if (event.target.id === 'gw-url' && searching() && directory.state === 'failed') void loadDirectory(); if (event.target.id === 'gw-url' && unresolved() && !view.listOpen) { view.listOpen = true; view.option = firstOption(); paint(); } });
      panel.addEventListener('focusout', event => {
        if (event.target.id !== 'gw-url' || !view.listOpen) return;
        view.listOpen = false;
        if (view.waiting && directory.state !== 'loading') { view.waiting = false; leaveAddress(); }
        paint();
      });
      panel.addEventListener('mousedown', event => { if (event.target.closest('.tc-gw-suggest')) event.preventDefault(); });
      panel.addEventListener('pointermove', event => { const option = event.target.closest('[data-gw-option]'); if (option && Number(option.dataset.gwOption) !== view.option) { view.option = Number(option.dataset.gwOption); paint(); } });
      panel.addEventListener('keydown', event => {
        if (event.target.id !== 'gw-url' || !searching() || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const wasOpen = Boolean(listing());
          view.listOpen = true;
          const found = listing();
          if (!found) return;
          event.preventDefault();
          if (!found.options.length) { paint(); return; }
          const count = found.options.length, step = event.key === 'ArrowDown' ? 1 : -1;
          view.option = !wasOpen ? Math.max(0, firstOption()) : view.option < 0 ? (step > 0 ? 0 : count - 1) : (view.option + step + count) % count;
          paint();
          panel.querySelector('#gw-option-' + view.option)?.scrollIntoView({ block: 'nearest' });
        } else if (event.key === 'Enter' && chooseOption(view.option)) event.preventDefault();
      });
      panel.addEventListener('keydown', event => { if (!event.isComposing && (event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void save(); } });
      panel.addEventListener('submit', event => { event.preventDefault(); void save(); });
      panel.addEventListener('click', event => {
        const option = event.target.closest('[data-gw-option]');
        if (option) { chooseOption(Number(option.dataset.gwOption)); return; }
        const button = event.target.closest('[data-gw-editor]');
        if (!button || button.disabled) return;
        const name = button.dataset.gwEditor;
        if (name === 'close') return void view.close('close');
        if (name === 'preset') return pickPreset(button.dataset.id);
        if (name === 'test') return void runTest();
        if (name === 'fix') return useSuggestion(button.dataset.url);
        if (name === 'anyway') return void save({ anyway: true });
        if (name === 'saved-keys') return pickSavedKey(button);
        if (name === 'replace-key') { view.keySource = 'type'; view.replacing = true; view.result = null; paint(); panel.querySelector('#gw-key')?.focus({ preventScroll: true }); return; }
        if (name === 'replace-limits') { view.replacingLimits = true; view.limitsOpen = true; paint(); panel.querySelector('#gw-management-key')?.focus({ preventScroll: true }); return; }
        if (name === 'fix-conflict') return void ctx.fixConflict?.(button.dataset.id);
        if (name === 'reopen') { view.key = ''; view.managementKey = ''; view.url = gateway.url; view.name = gateway.name; view.layer.close('reopen'); return void ctx.edit(view.id); }
      });
      sync();
      if (searching()) void loadDirectory();
    };

    return { open, close, repaint: () => active?.repaint(), isOpen: () => Boolean(active), beforeNavigate: async () => active ? active.close('route') : true };
  };
  return { create };
})();
