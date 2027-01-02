// The setup console.
//
// It lives in its own file, not inside a template literal in server.mjs, and
// that is deliberate: a template literal eats backslashes on the way out, so
// `/\s+/` reached the browser as `/s+/` and split names on the letter s. The
// same trap ate an apostrophe once before. `node --check` cannot catch either,
// because the corrupted result still parses. Kept as a real file, nothing
// rewrites it between here and the browser.
//
// Five scripts share one scope, in this order: client/base.js (BASE, where the
// API lives), design/ui.js (window.T3C: icons and copy), client/routes.js
// (T3Routes: the table of pages), client/model.js
// (T3Model: what every row, badge and step should say, as pure functions) and
// client/kit.js (Kit: markup, patching, overlays, toasts, keys). This file is
// the console on top of them:
//
//   data      /status every 15s (3s while work runs), /ports every 4s, paused
//             while the tab is hidden
//   routes    one per page in client/routes.js, plus #more on a phone
//   pages     one renderer per route, its head first, markup in, Kit.patch out
//   commands  every button carries data-cmd; the palette runs the same table
//   flows     pairing, sign-in, API keys, versions, confirmations
//
// The page keeps a few facts the server cannot know: a click still in flight
// (lifecycleBusy), an operation it is waiting to hear the end of
// (pendingOps), the error a row should keep showing (notices), a version typed
// but not yet installed (versionDrafts). Polling never repaints an overlay,
// and patching never undoes typing, focus or an expanded row.
(() => {
  'use strict';
  if (!document.getElementById('app')) return;

  const M = T3Model;
  const { html, raw, icon, cx, patch } = Kit;
  const $ = (id) => document.getElementById(id);
  const now = () => Date.now();
  const displayNumber = value => T3I18n.number(value, { useGrouping: false });
  // Counts previously rendered as digits without grouping, except in the registry and release picker.
  const ungrouped = (count, message) => T3I18n.locale === 'en' && count >= 1000
    ? message.replace(T3I18n.number(count), displayNumber(count)) : message;
  const listOf = names => {
    // Keep the original punctuation in English lists of three or more.
    if (T3I18n.locale === 'en' && names.length > 2) return T3I18n.list([names.slice(0, -1).join(', '), names.at(-1)]);
    return T3I18n.list(names);
  };
  // Let the list formatter place the separators while Kit escapes each code fragment.
  const codeList = names => listOf(names.map((_, i) => '{' + i + '}')).split(/\{(\d+)\}/).map((part, i) =>
    i % 2 ? html`<code>${names[Number(part)]}</code>` : part);
  const joinParts = parts => parts.filter(Boolean).reduce((first, second) =>
    first ? th('{first} · {second}', { first, second }) : second, null);
  // Keep complete verb phrases so the operation can agree with its object.
  const finishedText = (kind, name) => kind === 'install' ? t('Installed {name}', { name })
    : kind === 'update' ? t('Updated {name}', { name }) : t('Uninstalled {name}', { name });
  const failedText = (kind, name) => kind === 'install' ? t('Could not install {name}', { name })
    : kind === 'update' ? t('Could not update {name}', { name }) : t('Could not uninstall {name}', { name });
  const cancelledText = (kind, name) => kind === 'install' ? t('Cancelled: install {name}', { name })
    : kind === 'update' ? t('Cancelled: update {name}', { name }) : t('Cancelled: uninstall {name}', { name });
  const interruptedText = kind => kind === 'install' ? t('The setup service restarted during this install; the row shows where it ended up.')
    : kind === 'update' ? t('The setup service restarted during this update; the row shows where it ended up.')
    : t('The setup service restarted during this uninstall; the row shows where it ended up.');
  const access = T3AccessState.create();
  let accessNotice = null;
  const closeAccessNotice = () => { accessNotice?.close(); accessNotice = null; };
  const accessToast = (message, options) => { closeAccessNotice(); accessNotice = Kit.toast(message, options); };

  // ------------------------------------------------------------- embedded --
  // Opened from T3 Code's settings, in a dialog over T3 Code
  // (docker/t3-client/setup-bridge.js), rather than on its own. The two
  // documents share an origin and talk by message: this page says when it is
  // ready, when the person asked to close it and how many things need them;
  // T3 Code passes its theme. Nothing else is accepted from anywhere else.
  const EMBED = document.documentElement.getAttribute('data-embed') === 't3' && window.parent !== window;
  const TAB = EMBED && document.documentElement.dataset.host === 'tab';
  const toHost = (type, detail) => {
    if (EMBED) window.parent.postMessage(Object.assign({ source: 't3-setup', type }, detail), location.origin);
  };
  if (TAB) Kit.onModalChange(open => toHost('layer', { open }));
  // An embedded address opened in a tab of its own (copied, say) has nothing
  // to close back to: show the page as itself.
  if (!EMBED && document.documentElement.hasAttribute('data-embed')) {
    location.replace(BASE + '/' + location.hash);
    return;
  }

  // ------------------------------------------------------------------ api --
  let locked = false;
  let lastInput = now();
  const noteInput = () => { lastInput = now(); };
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchmove', 'input']) {
    window.addEventListener(type, noteInput, { capture: true, passive: true });
  }
  window.addEventListener('focus', noteInput);
  /**
   * One request to the setup API. Never throws: the answer carries `ok`,
   * `status`, the parsed body and a sentence for the user when it failed.
   */
  const api = async (path, { body, method, headers = {}, signal, rawBody, onProgress } = {}) => {
    let res;
    try {
      if(rawBody!==undefined&&onProgress)res=await new Promise((resolve,reject)=>{
        const xhr=new XMLHttpRequest();let idle;
        const arm=()=>{clearTimeout(idle);idle=setTimeout(()=>xhr.abort(),120000);};
        const abort=()=>xhr.abort();
        const cleanup=()=>{clearTimeout(idle);signal?.removeEventListener('abort',abort);};
        xhr.open(method||'POST',BASE+path);xhr.withCredentials=true;
        for(const [name,value]of Object.entries({accept:'application/json','content-type':'application/octet-stream',...headers}))xhr.setRequestHeader(name,value);
        xhr.upload.onprogress=event=>{arm();onProgress(event.loaded);};
        xhr.onprogress=arm;
        xhr.onload=()=>{cleanup();resolve({status:xhr.status,ok:xhr.status>=200&&xhr.status<300,json:async()=>JSON.parse(xhr.responseText)});};
        xhr.onerror=()=>{cleanup();reject(new Error(t('The upload connection was interrupted.')));};
        xhr.onabort=()=>{cleanup();reject(new DOMException(t('Upload paused or interrupted'),'AbortError'));};
        if(signal?.aborted){reject(new DOMException(t('Aborted'),'AbortError'));return;}signal?.addEventListener('abort',abort,{once:true});arm();xhr.send(rawBody);
      });else res = await fetch(BASE + path, {
        method: method || (body === undefined && rawBody === undefined ? 'GET' : 'POST'),
        headers: {
          accept: 'application/json',
          ...(now() - lastInput > 30_000 ? { 'x-t3-background': '1' } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        signal,
        body: rawBody === undefined ? body === undefined ? undefined : JSON.stringify(body) : rawBody,
        cache: 'no-store',
        credentials: 'same-origin',
      });
    } catch (error) {
      return { ok: false, status: 0, data: {}, error: t('Could not reach the setup service ({error})', { error: error.message || error }) };
    }
    // The key changed (a recreated container generates a new one) or the
    // cookie expired. The page itself asks for the key again.
    if (res.status === 401 && !locked) {
      locked = true;
      // The unlock form is served at this same address: reload it (going to
      // the same address with a #page in it would only scroll).
      location.reload();
    }
    if (res.status === 304) return { ok: true, status: 304, data: null, error: null };
    const data = await res.json().catch(() => ({}));
    const ok = res.ok && data.ok !== false;
    return { ok, status: res.status, data, error: ok ? null : (data.error || t('HTTP {status}', { status: res.status })) };
  };

  // ---------------------------------------------------------------- state --
  const state = {
    status: null,
    statusError: null,
    ports: null,
    portsAt: 0,
    providers: null,
    route: 'overview',
    // Instructions & skills' open tab, from the address: #instructions/skills.
    contextTab: 'instructions',
    toolFilter: '',
  };
  // What the page knows that /status cannot: see the header comment.
  const versionDrafts = new Map();   // agent id -> version typed in the dialog
  const lifecycleBusy = new Map();   // "harness:claude" -> kind, while the POST is in flight
  const pendingOps = new Map();      // accepted (202), waiting on /status for the end
  const notices = new Map();         // the last error or warning per row: {tone, text}
  const portsBusy = new Set();       // ports with a publish request in flight
  const expandedPorts = new Set();   // published ports showing their QR
  const ui = {
    busy: lifecycleBusy,
    pending: pendingOps,
    notices,
    portsBusy,
    expandedPorts,
    providerNames: [],
    // Pi's providers with a credential, saved or from the environment, and
    // how many of them auth.json holds.
    piNames: [],
    piSaved: 0,
    signingIn: null,
    // A source control CLI being signed out, while its request runs.
    signingOut: null,
    switchingSignIn: null,
    // This page's own address, once confirmed to be T3 Code's too: see checkHere.
    here: null,
    updatePosting: false,
    updateAwaiting: false,
  };

  const harness = (id) => ((state.status && state.status.harnesses) || []).find((h) => h.id === id) || null;
  // A toolchain, or a source control CLI: both are run as toolchains.
  const toolchain = (id) => [...((state.status && state.status.toolchains) || []), ...((state.status && state.status.sourceControl) || [])]
    .find((tool) => tool.id === id) || null;
  const addedTool = (id) => ((state.status && state.status.packages) || []).find((p) => p.id === id) || null;
  const nameOf = (target, id) => target === 'harness' ? (M.AGENTS[id] || {}).name || (harness(id) || {}).name || id
    : target === 'package' ? (addedTool(id) || {}).name || M.toolName(id)
      : (M.TOOLCHAINS[id] || M.SOURCE_CONTROL[id] || {}).name || (toolchain(id) || {}).name || id;
  // Where each kind of row's operations live in the API.
  const LIFECYCLE_PATH = { harness: 'harnesses', toolchain: 'toolchains', package: 'packages' };
  const storageUI = T3StorageUI.create({ api, getStatus: () => state.status, reload: () => loadStatus(), render: () => render() });
  const skillsUI = T3SkillsUI.create({ api, getStatus: () => state.status, render: () => render(),
    viewPlugin: id => pluginsUI.openNative('codex', id),
    readMarkdown: (file) => readMarkdownFile(file, 64 * 1024), downloadMarkdown: (...args) => downloadMarkdown(...args) });
  const pluginsUI = T3PluginsUI.create({ api, getStatus: () => state.status, render: () => render(), reviewHooks: id => skillsUI.hooks(id) });
  const mcpUI = T3McpUI.create({ api, getStatus: () => state.status, render: () => render() });
  const credentialsUI = T3CredentialsUI.create({ api, getStatus: () => state.status, render: () => render(), onChange: () => loadStatus(true) });
  const gatewaysUI = T3GatewaysUI.create({ api, getStatus: () => state.status, render: () => render(), onChange: () => loadStatus(true), go: (route) => go(route) });
  const servicesUI = T3ServicesUI.create({ api, installTool: (id, trigger) => openToolSheet({ id, trigger }), getStatus: () => state.status, render: () => render(), go: route => go(route) });
  const filesUI = T3FilesUI.create({ api, base: BASE, getStatus: () => state.status, getRoute: () => state.route, render: () => render(), go: route => go(route) });

  /** Whether this browser came in on its T3 Code session rather than the key, so Lock would end nothing. */
  const viaT3 = (s) => Boolean(s && s.viewer && s.viewer.via === 't3');

  /** Where "Open T3 Code" goes: the public URL, else T3 Code beside this page. */
  const t3Url = () => {
    const s = state.status;
    if (s && s.publicUrl) return s.publicUrl;
    if (BASE) return '/';
    const port = (s && s.t3 && s.t3.port) || 3773;
    return location.protocol + '//' + location.hostname + ':' + port + '/';
  };

  // --------------------------------------------------------------- polling --
  const POLL_MS = 15000;
  const FAST_MS = 3000;
  const PORTS_MS = 4000;
  let statusTimer = null;
  let portsTimer = null;
  let statusLoading = null;
  let portsLoading = null;

  const busyNow = (s) => Boolean(s && (
    storageUI.isBusy()
    ||
    s.updates?.refreshing
    || s.harnessCache?.refreshing
    || M.runtimeView(s)?.busy
    || ui.runtimeChecking
    || (s.setup && s.setup.state === 'running')
    || pendingOps.size > 0
    || Object.values(s.operations || {}).some((op) => op.state === 'running' || op.state === 'queued')
    || (s.harnesses || []).some((h) => h.inProgress)
    || (s.toolchains || []).some((tool) => tool.inProgress)
    || (s.packages || []).some((p) => p.inProgress)));

  // The address this page is open on can be offered as the public URL when it
  // is T3 Code's too: the console under a prefix on T3's own origin (one port,
  // or a proxy routing by path), or inside T3 Code's dialog. Confirmed rather
  // than assumed: this origin's /.well-known/t3/environment has to name the
  // environment the server reports for its own T3 Code.
  let hereChecked = false;
  const LOOPBACK_HOST = /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|\[::1\])$/i;
  const checkHere = async () => {
    const s = state.status;
    const id = s && s.server && s.server.environmentId;
    if (hereChecked || !id || !(BASE || EMBED)) return;
    hereChecked = true;
    try {
      const res = await fetch('/.well-known/t3/environment', { cache: 'no-store', credentials: 'same-origin', headers: { accept: 'application/json' } });
      const body = res.ok ? await res.json() : null;
      if (!body || body.environmentId !== id) return;
      ui.here = { url: location.origin, local: LOOPBACK_HOST.test(location.hostname) };
      render();
    } catch {
      // Not answering right now; the next poll asks again.
      hereChecked = false;
    }
  };

  const loadStatus = (fresh = false) => {
    // A completed mutation must read after an older poll, not join its snapshot.
    if (statusLoading) return fresh === true ? statusLoading.then(() => loadStatus()) : statusLoading;
    statusLoading = (async () => {
      const accessRevision = access.revision;
      const res = await api('/status');
      if (res.ok) {
        state.status = access.reconcile(res.data, state.status, accessRevision);
        state.statusError = null;
        settleOperations(res.data);
        settleRuntime(res.data);
        settleSoftwareCheck(res.data);
        storageUI.observe(res.data.storage);
        trackPairing(res.data);
        loadProvidersOnce();
        loadPiProvidersOnChange();
        tellAttention();
        checkHere();
        if (state.route === 'instructions' && state.contextTab === 'skills') skillsUI.activate();
        if (state.route === 'instructions' && state.contextTab === 'plugins') pluginsUI.activate();
        if (state.route === 'mcp') mcpUI.activate();
        // A link the page hasn't handled yet belongs to that navigation, which would close whatever this opened.
        if (state.route === 'vault' && (location.hash === shownHash || !location.hash.includes('/'))) credentialsUI.activate();
        if (state.route === 'gateways' && (location.hash === shownHash || !location.hash.includes('/'))) gatewaysUI.activate();
        if (state.route === 'files') filesUI.activate();
        if (['services', 'access', 'toolchains'].includes(state.route)) servicesUI.activate();
        if (state.route === 'instructions' && state.contextTab === 'instructions') void loadInstructionsPreview();
      } else if (!locked) {
        // Name the URL and the reason. "Could not read status" sent someone
        // hunting a migration bug when the page was calling the wrong path.
        state.statusError = res.error;
      }
      render();
      clearTimeout(statusTimer);
      const readingDevices = Object.values(state.status?.authLists || {}).some((entry) => entry.refreshing);
      if (!document.hidden && !locked) statusTimer = setTimeout(loadStatus, busyNow(state.status) || readingDevices || access.busy || pair.minting ? FAST_MS : POLL_MS);
    })().finally(() => { statusLoading = null; });
    return statusLoading;
  };

  // T3 Code shows the count beside Setup; the closed dialog keeps the last one.
  let toldAttention = null;
  const tellAttention = () => {
    const count = M.attentionCount(state.status, null, ui);
    if (count !== toldAttention) toHost('attention', { count });
    toldAttention = count;
  };

  const navIcons = M.navIcons(T3C.icons);
  let navFrame = null, toldNav = null, forceNav = false;
  const tellNav = (force = false) => {
    forceNav ||= force;
    if (!EMBED || navFrame !== null) return;
    navFrame = requestAnimationFrame(() => {
      navFrame = null;
      const model = { ...M.navModel(state.status, state.ports, ui, state.route), icons: navIcons };
      const serialized = JSON.stringify(model);
      if (forceNav || serialized !== toldNav) { toldNav = serialized; toHost('nav', model); }
      forceNav = false;
    });
  };

  // Polled separately and more often: a tunnel takes a few seconds to be
  // handed a hostname, and a port appearing moments after a dev server starts
  // is the whole point. This is the same /ports API t3-expose calls, so
  // publishing from a terminal shows up here without anything telling the page.
  const loadPorts = () => {
    if (portsLoading) return portsLoading;
    portsLoading = (async () => {
      const res = await api('/ports');
      if (res.ok) { state.ports = res.data; state.portsAt = now(); }
      render();
      clearTimeout(portsTimer);
      if (!document.hidden && !locked) portsTimer = setTimeout(loadPorts, PORTS_MS);
    })().finally(() => { portsLoading = null; });
    return portsLoading;
  };

  // A hidden tab polls nothing; coming back catches up at once.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { clearTimeout(statusTimer); clearTimeout(portsTimer); return; }
    loadStatus();
    loadPorts();
  });

  // OpenCode's row names its provider keys, and the key sheet lists them.
  let providersAsked = false, providersPending = null, providersTimer = null, providersRead = 0;
  const loadProviders = (refresh = false) => {
    if (providersPending && !refresh) return providersPending;
    clearTimeout(providersTimer);
    const read = ++providersRead;
    providersPending = (async () => {
      const res = await api('/providers' + (refresh ? '?refresh=1' : ''));
      if (read !== providersRead) return state.providers;
      providersPending = null;
      if (res.ok) {
        state.providers = res.data;
        const names = new Map((res.data.providers || []).map((p) => [p.id, p.name]));
        ui.providerNames = (res.data.configured || []).map((id) => names.get(id) || id);
      } else {
        state.providers = { ...(state.providers || {}), credentials: { ...(state.providers?.credentials || {}),
          stale: true, refreshing: false, error: t('Saved sign-ins could not be checked. Try again.') } };
      }
      // Native account reads warm in the background. Follow their progress
      // without clearing drafts or starting another native process per poll.
      if (state.providers?.credentials?.refreshing) providersTimer = setTimeout(() => {
        loadProviders().then(() => { render(); renderKeySheet(); });
      }, 1000);
      return state.providers;
    })();
    return providersPending;
  };
  const loadProvidersOnce = () => {
    if (providersAsked) return;
    const oc = harness('opencode');
    if (!oc || !oc.installed) return;
    providersAsked = true;
    loadProviders().then(render);
  };

  // Pi's row names the providers it is signed in to, and its sheet lists
  // them. A /login in a terminal changes them without Setup, so read them
  // again whenever the sign-in verdict changes.
  let piPending = null, piSeen, piRead = 0;
  // A read started before a save or removal must not land after it.
  const loadPiProviders = ({ fresh = false } = {}) => {
    if (piPending && !fresh) return piPending;
    const read = ++piRead;
    piPending = (async () => {
      const res = await api('/providers?agent=pi');
      if (read !== piRead) return state.piProviders;
      piPending = null;
      if (res.ok) {
        state.piProviders = res.data;
        const names = res.data.names || {};
        const credentials = res.data.credentials || {};
        const ids = [...new Set([...(credentials.saved || []).map((entry) => entry.provider), ...(credentials.env || []).map((entry) => entry.provider)])];
        ui.piNames = ids.map((id) => names[id] || id).sort((a, b) => a.localeCompare(b));
        ui.piSaved = (credentials.saved || []).length;
      } else {
        state.piProviders = { ...(state.piProviders || {}), credentials: { ...(state.piProviders?.credentials || {}), error: res.error || t('{agent}’s saved sign-ins could not be read.', { agent: 'Pi' }) } };
      }
      return state.piProviders;
    })();
    return piPending;
  };
  const loadPiProvidersOnChange = () => {
    const pi = harness('pi');
    const seen = pi && pi.installed ? String(pi.signedIn) + ':' + (pi.installedVersion || pi.version || '') : null;
    if (seen === piSeen) return;
    piSeen = seen;
    if (seen === null) { ui.piNames = []; ui.piSaved = 0; return; }
    loadPiProviders().then(() => { render(); renderKeySheet(); });
  };

  // ------------------------------------------------------------ operations --
  /** A click accepted earlier has finished: say how, once. */
  const settleOperations = (s) => {
    for (const [key, pending] of pendingOps) {
      const op = (s.operations || {})[key];
      // The id may hold colons of its own: package:npm:prettier.
      const target = key.slice(0, key.indexOf(':'));
      const id = key.slice(target.length + 1);
      if (!op) {
        // The setup service restarted and forgot it. Once nothing is running
        // for this row any more, stop waiting: the row shows where it ended.
        const facts = target === 'harness' ? harness(id) : target === 'package' ? addedTool(id) : toolchain(id);
        if (now() - pending.at > 10000 && !(facts && facts.inProgress)) {
          pendingOps.delete(key);
          notices.set(key, { tone: 'warn', text: interruptedText(pending.kind) });
        }
        continue;
      }
      if (op.state === 'running' || op.state === 'queued') continue;
      pendingOps.delete(key);
      if (op.state === 'ok') {
        if (pending.fromPlugins && state.route === 'services' && !Kit.top()) servicesUI.toolInstalled(id);
        if (op.warning) notices.set(key, { tone: 'warn', text: op.warning });
        else notices.delete(key);
        Kit.toast(op.message || finishedText(op.kind, pending.name), op.changed === false ? { tone: 'info' } : {});
      } else if (op.state === 'cancelled') {
        notices.delete(key);
        Kit.toast(cancelledText(pending.kind, pending.name), { tone: 'info' });
      } else {
        const text = op.error || failedText(op.kind, pending.name);
        notices.set(key, { tone: 'danger', text });
        const route = target === 'harness' ? 'agents' : M.SOURCE_CONTROL[id] ? 'sourcecontrol' : 'toolchains';
        Kit.toast(t('{operation}: {detail}', { operation: M.FAILED[op.kind], detail: pending.name }), {
          tone: 'danger',
          detail: text,
          action: state.route === route ? null : { label: tc('button', 'View'), run: () => go(route) },
        });
      }
    }
  };

  /**
   * Install, update or uninstall. The POST answers 202 as soon as the work
   * holds the lock (or is queued behind other work); /status says how it ends.
   */
  const callLifecycle = async (target, kind, id, version) => {
    const key = target + ':' + id;
    const name = nameOf(target, id);
    notices.delete(key);
    lifecycleBusy.set(key, kind);
    render();
    const res = await api('/' + LIFECYCLE_PATH[target] + '/' + kind, { body: version ? { id, version } : { id } });
    lifecycleBusy.delete(key);
    if (res.status === 202) {
      pendingOps.set(key, { kind, name, at: now() });
      if (target === 'harness') versionDrafts.delete(id);
    } else if (!res.ok) {
      notices.set(key, { tone: 'danger', text: res.error || failedText(kind, name) });
    } else {
      if (target === 'harness') versionDrafts.delete(id);
      notices.delete(key);
      Kit.toast(res.data.message || finishedText(kind, name), res.data.changed === false ? { tone: 'info' } : {});
    }
    render();
    await loadStatus();
    return res;
  };

  const cancelOperation = async (target, id) => {
    const res = await api('/' + LIFECYCLE_PATH[target] + '/cancel', { body: { id } });
    if (!res.ok) Kit.toast(t('Could not cancel'), { tone: 'danger', detail: res.error });
    await loadStatus();
  };

  const confirmUninstall = async (target, id) => {
    const name = nameOf(target, id);
    const facts = target === 'harness' ? harness(id) : target === 'package' ? addedTool(id) : toolchain(id);
    const version = facts && (facts.installedVersion || facts.version);
    const release = version ? name + ' ' + version : name;
    const ok = await Kit.confirm(target === 'package'
      ? {
        title: t('Uninstall {name}?', { name }),
        body: t('Removes {release} from your global {mise} config and from the volume. A project that pins its own version in {configFile} still gets that one.', { release, mise: 'mise', configFile: 'mise.toml' }),
        consequences: [
          { icon: 'trash-2', text: t('Removed: every release this console installed') },
          { icon: 'shield-check', text: t('Kept: project pins in {configFile} and {versionsFile}', { configFile: 'mise.toml', versionsFile: '.tool-versions' }) },
          { icon: 'plus', text: t('Add it again any time from Add a tool') },
        ],
        confirm: tc('button', 'Uninstall'),
      }
      : facts && facts.managedBy === 't3'
      ? {
        title: t('Uninstall {name}?', { name }),
        body: version
          ? t('{product} removes the {name} runtime it downloaded ({version}) and turns {name} off. Anything running in {name} has to stop first.', { name, version, product: 'T3 Code' })
          : t('{product} removes the {name} runtime it downloaded and turns {name} off. Anything running in {name} has to stop first.', { name, product: 'T3 Code' }),
        consequences: [
          { icon: 'trash-2', text: t('Removed: the runtime, from {product}’s data on the volume', { product: 'T3 Code' }) },
          { icon: 'shield-check', text: t('Kept: {product}’s {name} profile and its {google} sign-in', { name, product: 'T3 Code', google: 'Google' }) },
          { icon: 'download', text: t('Install it again any time from here') },
        ],
        confirm: tc('button', 'Uninstall'),
      }
      : M.SOURCE_CONTROL[id]
      ? {
        title: t('Uninstall {name}?', { name }),
        body: t('Removes {release} from the volume. {product} stops offering {provider} pull requests until it is installed again.', { release, provider: M.SOURCE_CONTROL[id].provider, product: 'T3 Code' }),
        consequences: [
          { icon: 'trash-2', text: t('Removed: every release this console installed') },
          { icon: 'shield-check', text: t('Kept: its sign-in, so installing again signs you straight back in') },
          { icon: 'lock', text: t('Stays uninstalled across restarts') },
        ],
        confirm: tc('button', 'Uninstall'),
      }
      : target === 'harness'
      ? {
        title: t('Uninstall {name}?', { name }),
        body: version ? t('Removes the {version} executable and its {product} wiring. Your sign-in and user data stay on the volume, so installing again signs you straight back in.', { version, product: 'T3 Code' }) : t('Removes the executable and its {product} wiring. Your sign-in and user data stay on the volume, so installing again signs you straight back in.', { product: 'T3 Code' }),
        consequences: [
          { icon: 'trash-2', text: t('Removed: the CLI and {product}’s provider path', { product: 'T3 Code' }) },
          { icon: 'shield-check', text: t('Kept: credentials, settings, history') },
          { icon: 'lock', text: t('Stays uninstalled across restarts') },
        ],
        confirm: tc('button', 'Uninstall'),
      }
      : {
        title: t('Uninstall {name}?', { name }),
        body: t('Removes {release} from the volume. A project that pins its own version in {configFile} still gets that one from {mise}.', { release, configFile: 'mise.toml', mise: 'mise' }),
        consequences: [
          { icon: 'trash-2', text: t('Removed: every release this console installed') },
          { icon: 'shield-check', text: t('Kept: project pins in {configFile} and {versionsFile}', { configFile: 'mise.toml', versionsFile: '.tool-versions' }) },
          { icon: 'lock', text: t('Stays uninstalled across restarts') },
        ],
        confirm: tc('button', 'Uninstall'),
      });
    if (ok) callLifecycle(target, 'uninstall', id);
  };

  /**
   * "Update all": one request each; the server runs them one after another.
   * `tools` is the Toolchains page's: the toolchains and the added tools;
   * `scm` the Source control page's CLIs; `all` the Updates page's, every one
   * of them but T3 Code, which restarts and so updates on its own button.
   */
  const updateAll = async (target) => {
    const rows = target === 'all' ? M.updatesView(state.status, ui, now()).due
      : target === 'harness' ? M.agentRows(state.status, ui, now())
        : target === 'scm' ? M.managedSourceControlRows(state.status, ui, now())
          : [...M.toolchainRows(state.status, ui, now()), ...M.packageRows(state.status, ui, now())];
    const due = rows.filter((r) => r.updateAvailable && r.state !== 'running' && r.state !== 'queued');
    if (!due.length) { Kit.toast(t('Everything is up to date'), { tone: 'info' }); return; }
    for (const row of due) await callLifecycle(row.target, 'update', row.id);
  };

  // ---------------------------------------------------------- auto-update --
  // Agents, toolchains, skills and T3 Code each have a switch on the Updates
  // page that saves as it is pressed, and a schedule of their own: how often
  // to look for a release, and how long the server must be quiet before one
  // installs.
  const AUTO_NAMES = { providers: t('Agents'), toolchains: t('Toolchains and tools'), skills: t('Skills'), t3: 'T3 Code' };
  const confirmT3AutoUpdate = () => Kit.confirm({
    title: t('Update {product} automatically?', { product: 'T3 Code' }),
    body: t('{product} is alpha software: a release can break it, or how it works with this setup console. Updates would install without asking, once nothing has used the server for a while.', { product: 'T3 Code' }),
    consequences: [
      { icon: 'circle-stop', text: t('Only {product} restarts. Active agent turns and terminals stop, and open apps reconnect.', { product: 'T3 Code' }) },
      { icon: 'shield-check', text: t('It stays on your Stable or Nightly channel, and goes back to the last version if a new one fails to start.') },
    ],
    confirm: t('Turn on automatic updates'), tone: 'primary',
  });

  /** Save one category's change on top of the policy as it stands. */
  const saveAutoPolicy = async (kind, change) => {
    const policy = JSON.parse(JSON.stringify(M.autoUpdateView(state.status, now()).policy));
    Object.assign(policy[kind], change);
    autoSaving.add(kind);
    render();
    const res = await api('/auto-update/policy', { body: policy });
    autoSaving.delete(kind);
    if (!res.ok) {
      Kit.toast(t('Couldn’t save automatic updates'), { tone: 'danger', detail: res.error || t('Try again.') });
      render();
      return false;
    }
    await loadStatus();
    return true;
  };

  const toggleAuto = async (kind) => {
    if (autoSaving.has(kind) || !AUTO_NAMES[kind]) return;
    const on = !M.autoUpdateView(state.status, now()).policy[kind].enabled;
    // T3 Code restarts itself to update: that is said, and agreed to, first.
    if (kind === 't3' && on && !(await confirmT3AutoUpdate())) return;
    const saved = await saveAutoPolicy(kind, { enabled: on });
    const toggle = document.querySelector('[data-key="auto-toggle-' + kind + '"]');
    if (toggle && toggle.isConnected) toggle.focus({ preventScroll: true });
    if (saved) Kit.announce(on ? t('{group}: automatic updates on', { group: AUTO_NAMES[kind] }) : t('{group}: automatic updates off', { group: AUTO_NAMES[kind] }));
  };

  const openSchedule = (kind, trigger) => {
    const policy = M.autoUpdateView(state.status, now()).policy[kind];
    if (!policy || !AUTO_NAMES[kind]) return;
    let saving = false;
    const layer = Kit.open({
      kind: 'center', returnTo: trigger, focus: '#auto-check',
      panel: { tag: 'form', class: 'tc-dialog tc-auto-schedule', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'auto-schedule-title', 'aria-describedby': 'auto-schedule-desc', novalidate: true },
      render: () => html`<div class="tc-dialog-body">
          <h2 class="tc-dialog-title" id="auto-schedule-title">${t('{group}: when to update', { group: AUTO_NAMES[kind] })}</h2>
          <p class="tc-dialog-desc" id="auto-schedule-desc">${t('How often to look for a new release, and how long the server must be quiet before one installs.')}</p>
          <div class="tc-storage-budgets">
            <div class="tc-field"><label class="tc-label" for="auto-check">${t('Check every')}</label><div class="tc-storage-input"><input class="tc-input" type="number" min="0.25" max="24" step="0.25" id="auto-check" value="${Math.round((policy.checkMinutes || 180) / 60 * 100) / 100}" inputmode="decimal"><span>${t('hours')}</span></div></div>
            <div class="tc-field"><label class="tc-label" for="auto-idle">${t('Install after')}</label><div class="tc-storage-input"><input class="tc-input" type="number" min="5" max="480" step="5" id="auto-idle" value="${policy.idleMinutes || 30}" inputmode="numeric"><span>${t('min quiet')}</span></div></div>
          </div>
          <p class="tc-hint">${t('Quiet means no {product} client and no setup page has done anything. Agent turns already running inside {product} aren’t visible here, so pick a window that fits how you work.', { product: 'T3 Code' })}</p>
          <p class="tc-hint tc-hint--err" id="auto-schedule-error" role="alert" hidden></p>
        </div>
        <div class="tc-dialog-foot"><button class="tc-btn tc-btn--ghost" type="button" data-schedule-cancel>${tc('button', 'Cancel')}</button><button class="tc-btn tc-btn--primary" type="submit" data-schedule-save>${tc('button', 'Save')}</button></div>`,
    });
    const panel = layer.panel;
    const message = (text) => { const el = panel.querySelector('#auto-schedule-error'); el.textContent = text; el.hidden = !text; };
    const read = (selector, min, max, words) => {
      const el = panel.querySelector(selector);
      const value = Number(el.value);
      el.removeAttribute('aria-invalid');
      if (!el.value.trim() || !Number.isFinite(value) || value < min || value > max) {
        el.setAttribute('aria-invalid', 'true');
        message(words);
        el.focus();
        return null;
      }
      return value;
    };
    panel.addEventListener('click', (event) => { if (event.target.closest('[data-schedule-cancel]') && !saving) layer.close('cancel'); });
    panel.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (saving) return;
      const hours = read('#auto-check', 0.25, 24, t('Check between every {min} and every {max} hours.', { min: displayNumber(0.25), max: displayNumber(24) }));
      if (hours === null) return;
      const idle = read('#auto-idle', 5, 480, t('Wait between {min} and {max} minutes.', { min: displayNumber(5), max: displayNumber(480) }));
      if (idle === null) return;
      saving = true;
      message('');
      panel.querySelectorAll('button, input').forEach((el) => { el.disabled = true; });
      const ok = await saveAutoPolicy(kind, { checkMinutes: Math.round(hours * 60), idleMinutes: Math.round(idle) });
      saving = false;
      if (layer.closed) return;
      if (!ok) { panel.querySelectorAll('button, input').forEach((el) => { el.disabled = false; }); message(t('Couldn’t save. Try again.')); return; }
      layer.close('saved');
      Kit.toast(t('{group} schedule saved', { group: AUTO_NAMES[kind] }), { tone: 'info' });
    });
  };

  // ------------------------------------------------------------- markup --
  // An agent shows its own mark; anything without one, its monogram.
  const tile = (row, size) => row.icon && !row.mark ? html`<span class="${cx('tc-tile tc-tile--icon', size && 'tc-tile--' + size)}" aria-hidden="true">${icon(row.icon)}</span>`
    : row.mark && T3C.agentMarks[row.mark]
    ? html`<span class="${cx('tc-tile tc-tile--mark', size && 'tc-tile--' + size, row.dim && 'tc-tile--dim')}" aria-hidden="true">${raw(T3C.agentMark(row.mark))}</span>`
    : html`<span class="${cx('tc-tile', size && 'tc-tile--' + size, row.dim && 'tc-tile--dim')}" style="--_tile: var(${row.hue})" aria-hidden="true">${row.mono}</span>`;
  const dot = (tone, extra) => html`<span class="${cx('tc-dot', 'tc-dot--' + tone, extra)}"></span>`;
  const badge = (b) => b ? html`<span class="${cx('tc-badge', b.tone && 'tc-badge--' + b.tone)}">${b.spinner ? html`<span class="tc-spinner" aria-hidden="true"></span>` : ''}${b.text}</span>` : '';
  // A status whose text names {code} places it in the sentence; otherwise the code follows the text.
  const statusText = (st) => st.code && st.text.includes('{code}')
    ? st.text.split('{code}').map((part, i) => i ? [html`<code>${st.code}</code>`, part] : part)
    : html`${st.text}${st.code ? html` <code>${st.code}</code>` : ''}`;
  const statusLine = (st, attrs) => html`<span class="tc-status"${attrs || ''}>${st.dot ? dot(st.dot) : ''}<span class="tc-status-text">${statusText(st)}</span></span>`;
  const noticeLine = (n) => n ? html`<span class="tc-status" role="${n.tone === 'danger' ? 'alert' : 'status'}">${dot(n.tone === 'danger' ? 'danger' : 'warn')}<span class="tc-status-text">${n.text}</span></span>` : '';
  const versionLabel = (row) => {
    if (!row.version) return '';
    // A newer release says where it goes; while work runs the row shows its progress instead.
    const next = row.versionTo || (row.updateAvailable && row.state !== 'running' && row.state !== 'queued' ? row.latest : null);
    return html`<span class="tc-version"><span class="tc-version-current">${row.version}</span>${next ? html` <span class="tc-version-target"><span class="tc-version-arrow" aria-label="${row.versionTo ? tc('version', 'to') : t('update available:')}">→</span> <span class="${row.versionTo ? 'tc-version-current' : 'tc-version-to'}">${next}</span></span>` : ''}</span>`;
  };
  const progressBar = (p) => html`<div class="tc-progress"${p && p.pct !== null ? '' : raw(' data-indeterminate')} style="--value: ${p && p.pct !== null ? p.pct : 0}%" role="progressbar" aria-label="${t('Progress')}"${p && p.pct !== null ? raw(' aria-valuenow="' + p.pct + '" aria-valuemin="0" aria-valuemax="100"') : ''}><span></span></div>`;
  const phaseText = (p, kind) => {
    if (p && p.phase) return p.phase[0].toUpperCase() + p.phase.slice(1);
    return (M.WORKING[kind] || tc('status', 'Working')) + '…';
  };
  const opLine = (row) => html`<div class="tc-op tc-row-op"><span class="tc-op-line tc-muted">${phaseText(row.progress, row.kind)}</span><span class="tc-op-pct">${M.progressText(row.progress)}</span>${progressBar(row.progress)}</div>`;

  const btnClass = (variant, size) => cx('tc-btn', size || 'tc-btn--sm', variant && 'tc-btn--' + variant);
  const actionButton = (row, opts) => {
    const a = row.action;
    if (!a) return '';
    if (a.cmd === 'copy') return copyButton(a.text, a.label, { ghost: false, size: 'tc-btn--sm' });
    // A list of calls to action (Needs you) keeps every button alike.
    const variant = opts.plain ? null : a.variant === 'primary' && opts.primary === false ? null : a.variant;
    return html`<button class="${btnClass(variant)}" type="button" data-cmd="${a.cmd}" data-target="${row.target}" data-id="${row.id}" data-key="act-${row.key}">${a.icon ? icon(a.icon) : ''}${a.label}</button>`;
  };
  // Only real controls occupy the action group; its last control uses the row inset.
  const menuButton = (row) => row.menu.length
    ? html`<button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" aria-label="${t('More for {name}', { name: row.name })}" aria-haspopup="menu" aria-expanded="${String(Kit.menuOpenFor('menu-' + row.key))}" data-cmd="row.menu" data-target="${row.target}" data-id="${row.id}" data-key="menu-${row.key}">${icon('ellipsis')}</button>`
    : '';

  /** An agent or toolchain row: tile, name and version, one status line, one verb, a menu. */
  const resourceRow = (row, opts = {}) => {
    const error = M.rowError(row);
    const noticeError = M.rowError(row, 'notice');
    const detail = (source) => html` <button class="tc-row-details" type="button" data-cmd="row.error" data-target="${row.target}" data-id="${row.id}" data-source="${source}" data-key="error-${source}-${row.key}" aria-label="${source === 'notice' ? t('Notice details for {name}', { name: row.name }) : t('Error details for {name}', { name: row.name })}">${t('Details')}</button>`;
    return html`
    <div class="${cx('tc-row tc-row--compact', (row.state === 'running' || row.state === 'signing') && 'tc-row--expanded')}" data-key="row-${row.key}">
      ${tile(row)}
      <div class="tc-row-main">
        <div class="tc-row-title"><span class="tc-row-name"${row.description ? html` title="${row.description}"` : ''}>${row.name}</span>${versionLabel(row)}${badge(row.badge)}</div>
        ${error ? html`<span class="tc-status" role="alert">${dot('danger')}<span class="tc-status-text">${error.text}${detail('status')}</span></span>` : statusLine(row.status, row.status.dot === 'danger' ? raw(' role="alert"') : '')}
        ${noticeError ? html`<span class="tc-status" role="alert">${dot('danger')}<span class="tc-status-text">${noticeError.text}${detail('notice')}</span></span>` : noticeLine(row.notice)}
        ${row.state === 'running' ? opLine(row) : ''}
      </div>
      <div class="${cx('tc-row-actions', (opts.wrap || ['harness.upgrade', 'harness.apikey'].includes(row.action?.cmd)) && 'tc-row-actions--wrap')}">${actionButton(row, opts)}${opts.menu === false ? '' : menuButton(row)}</div>
    </div>`;
  };

  const section = (id, title, body, { actions, level } = {}) => html`
    <section class="tc-section" data-key="${id}" aria-labelledby="${id}">
      <div class="tc-section-head"><${raw(level || 'h2')} class="tc-section-title" id="${id}">${title}</${raw(level || 'h2')}>${actions ? html`<div class="tc-section-actions">${actions}</div>` : ''}</div>
      ${body}
    </section>`;
  /**
   * The top of every page: its title, one line saying what it is for with a
   * link to the guide that explains the rest, and the page's main action.
   * Pages carry no explanation tables of their own; the guide is one press away.
   */
  const learnMore = (doc) => doc ? html`<a class="tc-page-learn" href="${T3Routes.docUrl(doc, state.status?.image?.version)}" target="_blank" rel="noopener">${t('Learn more')}<span class="tc-sr"> ${t('(opens the guide in a new tab)')}</span></a>` : '';
  const pageHead = (route, { title, sub, actions, doc } = {}) => {
    const page = T3Routes.page(route) || {};
    const line = sub === undefined ? page.summary : sub;
    const guide = doc === undefined ? page.doc : doc;
    return html`
      <header class="tc-page-head" data-key="page-head">
        <div class="tc-page-head-text">
          <h1 class="tc-page-title" id="title-${route}">${title || page.title}</h1>
          ${line || guide ? html`<p class="tc-page-sub">${line || ''}${line && guide ? ' ' : ''}${learnMore(guide)}</p>` : ''}
        </div>
        ${actions ? html`<div class="tc-page-head-actions">${actions}</div>` : ''}
      </header>`;
  };
  const muted = (text) => html`<span class="tc-small tc-muted">${text}</span>`;
  // An empty state's icon, on its card with two more fanned out behind it.
  const emptyIcon = (name, cls) => html`<span class="tc-empty-media" aria-hidden="true"><span class="tc-empty-icon">${icon(name, cls)}</span></span>`;
  const linkButton = (href, label, extra) => html`<a class="tc-btn tc-btn--ghost tc-btn--ghost-muted tc-btn--xs" href="${href}"${extra || ''}>${label}${icon('arrow-right')}</a>`;
  const notice = (tone, iconName, title, desc, action) => html`
    <div class="${cx('tc-notice', tone && 'tc-notice--' + tone)}"${tone === 'danger' ? raw(' role="alert"') : ''}>${icon(iconName)}<div class="tc-notice-body">${title ? html`<span class="tc-notice-title">${title}</span>` : ''}${desc ? html`<span class="tc-notice-desc">${desc}</span>` : ''}</div>${action || ''}</div>`;
  // `size` is a tc-btn size class; '' is the default size, absent is xs.
  const copyButton = (text, label, opts = {}) => {
    const size = opts.size === undefined ? 'tc-btn--xs' : opts.size;
    return opts.iconOnly
      ? html`<button class="${cx('tc-btn tc-btn--icon', opts.ghost !== false && 'tc-btn--ghost', size)}" type="button" data-cmd="copy" data-text="${text}" aria-label="${label}">${icon('copy')}</button>`
      : html`<button class="${cx('tc-btn', opts.ghost !== false && 'tc-btn--ghost', size)}" type="button" data-cmd="copy" data-text="${text}">${icon('copy')}<span data-label>${label || tc('button', 'Copy')}</span></button>`;
  };
  // `wrap` shows a long value whole, over several lines, rather than cut short.
  const copyField = (value, { code, actions, label, wrap } = {}) => html`
    <div class="${cx('tc-copyfield', code && 'tc-copyfield--code')}"${wrap ? raw(' data-wrap') : ''}><span class="tc-copyfield-value">${value}</span><span class="tc-copyfield-actions">${actions || copyButton(value, label)}</span></div>`;
  /**
   * qrencode's SVG, minus its XML prolog and the root's size in centimetres,
   * so the stylesheet sizes it. Only the root tag is touched: every module is
   * a <rect> with a width and height of its own.
   */
  const qrSvg = (svg) => {
    const text = String(svg || '');
    const at = text.indexOf('<svg');
    if (at < 0) return '';
    const tag = text.indexOf('>', at);
    return raw(text.slice(at, tag).replace(/\s(width|height)="[^"]*"/g, '') + text.slice(tag));
  };
  const skeletonGroup = (rows) => html`<div class="tc-group" aria-hidden="true">${Array.from({ length: rows }, (_, i) => html`<div class="tc-skel-row"><span class="tc-skel tc-skel--tile"></span><span class="tc-skel" style="width:${[38, 52, 30, 44][i % 4]}%"></span></div>`)}</div>`;

  // ------------------------------------------------------- page notices --
  /**
   * What could not be read, above the page it affects. Only failures are
   * said: a slow read, or one answered from the last check while a fresh one
   * runs, fills in by itself and is no news to anyone.
   */
  const pageNotices = (route) => {
    const s = state.status;
    const out = [];
    if (state.statusError) {
      out.push(notice('danger', 'circle-alert', t('Couldn’t reach the setup service'),
        html`${th('From {code}: {error}.', { code: html`<code>${BASE + '/status'}</code>`, error: state.statusError })}${BASE ? '' : html` ${th('If this page is served under a path prefix, set {code}.', { code: html`<code>T3_SETUP_BASE_PATH</code>` })}`}`,
        html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="refresh">${icon('refresh-cw')}${tc('button', 'Retry')}</button>`));
    }
    if (!s) return out;
    // What the first start is still installing, on every page but Overview,
    // whose checklist and activity already say it.
    const banner = M.setupBanner(s);
    if (banner && route !== 'overview') {
      out.push(html`<div class="tc-notice tc-notice--progress" role="status" data-key="setup-progress"><span class="tc-spinner tc-info" aria-hidden="true"></span><div class="tc-notice-body"><span class="tc-notice-desc"><strong>${t('First start')}</strong> · ${banner.text}</span></div>${progressBar({ pct: banner.pct })}<span class="tc-op-pct">${displayNumber(banner.done)}/${displayNumber(banner.total)}</span></div>`);
    }
    // A part that could not be read says so, instead of rendering as "none".
    if ((s.degraded || []).length) {
      out.push(notice('warn', 'triangle-alert', t('Some details couldn’t be read'),
        t('Couldn’t read {list}. The console tries again on its own.', { list: listOf(s.degraded.map((d) => d.what)) })));
    }
    if ((route === 'access' || route === 'overview') && Object.values(s.authLists || {}).some((entry) => entry.error)) {
      out.push(notice('warn', 'triangle-alert', t('Couldn’t refresh the device list'),
        t('Showing devices from the last check. The console keeps trying.')));
    }
    const setup = s.setup;
    if (setup && ['overview', 'agents', 'toolchains', 'sourcecontrol', 'updates'].includes(route)) {
      const items = setup.items || [];
      // After a finished run, anything still pending was not tried: the run
      // stops after three failures in a row, which is nearly always no network.
      const failed = M.setupFailures(s);
      if (setup.state !== 'running' && failed.length) {
        const title = failed.length === 1 ? t('First start couldn’t install {name}', { name: failed[0].name || failed[0].id })
          : ungrouped(failed.length, tn(failed.length, 'First start left {count} install unfinished', 'First start left {count} installs unfinished'));
        out.push(notice('warn', 'triangle-alert', title,
          html`${failed.length === 1 ? t('Try again from its row.') : t('Try again from each row.')} <button class="tc-row-details" type="button" data-cmd="setup.errors" data-key="setup-errors-${route}" aria-label="${t('Setup failure details')}">${t('Details')}</button>`));
      } else if (setup.state === 'interrupted') {
        const done = items.filter((i) => i.state === 'done').length;
        out.push(notice(null, 'history', t('First start stopped part way'), t('{done} of {total} installed. It carries on the next time the container starts.', { done: displayNumber(done), total: displayNumber(items.length) })));
      }
    }
    return out;
  };

  // ------------------------------------------------------------- overview --
  const stepAction = (a, size) => {
    if (!a) return '';
    const cls = cx('tc-btn', a.variant === 'primary' && 'tc-btn--primary', a.variant === 'ghost' && 'tc-btn--ghost', size || 'tc-btn--sm');
    if (a.cmd === 'goto') return html`<a class="${cls}" href="#${a.route}">${a.icon ? icon(a.icon) : ''}${a.label}</a>`;
    return html`<button class="${cls}" type="button" data-cmd="${a.cmd}"${a.copy ? html` data-text="${a.copy}"` : ''}>${a.icon ? icon(a.icon) : ''}${a.label}</button>`;
  };

  const readinessGroup = (r) => {
    const next = r.steps.find((step) => step.state === 'todo');
    return html`
      <section class="tc-group tc-group--brand" aria-labelledby="ready-title" data-key="readiness">
        <div class="tc-ready">
          <div class="tc-ready-head">
            <div class="tc-ready-heading"><span class="tc-small tc-muted">${t('Setup · {done} of {total} done', { done: displayNumber(r.done), total: displayNumber(r.total) })}</span><h2 class="tc-ready-title" id="ready-title">${r.title}</h2></div>
            <span class="tc-spacer"></span>
            <div class="tc-ready-meter" aria-hidden="true">${r.steps.map((step) => html`<span${step.done ? raw(' data-done') : ''}></span>`)}</div>
          </div>
          <p class="tc-page-lede">${r.lede}</p>
          ${next && next.action ? html`<div class="tc-phone-only tc-ready-cta">${stepAction(next.action, 'tc-btn--block')}${next.alt ? stepAction(Object.assign({ variant: 'ghost' }, next.alt), 'tc-btn--block') : ''}</div>` : ''}
        </div>
        <ol class="tc-checklist">
          ${r.steps.map((step, i) => html`
            <li class="${cx('tc-check', step.state === 'todo' && step.action && 'tc-desk-only')}" data-state="${step.state}" data-key="step-${step.id}">
              <span class="tc-check-mark">${step.done ? icon('check') : displayNumber(i + 1)}</span>
              <span class="tc-check-title">${step.title}</span>
              ${step.done && step.aside ? html`<span class="tc-check-aside tc-mono tc-muted">${step.aside}</span>` : ''}
              ${step.alt ? html`<span class="tc-check-actions">${stepAction(Object.assign({ variant: 'ghost' }, step.alt))}${stepAction(step.action)}</span>` : stepAction(step.action)}
              ${!step.done && step.desc ? html`<span class="tc-check-desc">${step.desc}</span>` : ''}
            </li>`)}
        </ol>
      </section>`;
  };

  /** Setup is done: a line that says so, and what is set up. */
  const readyLine = (s) => html`
    <section class="tc-group tc-group--brand" aria-labelledby="ready-title" data-key="ready">
      <div class="tc-ready-line">
        <span class="tc-check-mark" aria-hidden="true">${icon('check')}</span>
        <div class="tc-row-main"><h2 class="tc-ready-line-title" id="ready-title">${tc('status', 'Ready')}</h2><span class="tc-status">${M.readySummary(s, ui, state.ports)}</span></div>
      </div>
    </section>`;

  /** A button for an item's one action: a command, or a page to go to. */
  const itemAction = (a, primary) => !a ? ''
    : a.cmd === 'goto' ? html`<a class="${cx('tc-btn tc-btn--sm', primary && 'tc-btn--primary')}" href="#${a.route}">${a.label}</a>`
      : html`<button class="${cx('tc-btn tc-btn--sm', primary && 'tc-btn--primary')}" type="button" data-cmd="${a.cmd}"${a.id ? raw(' data-id="' + Kit.esc(a.id) + '"') : ''}>${a.icon ? icon(a.icon) : ''}${a.label}</button>`;

  /** A Needs you item that is not a row of its own page: the container's problems, a port. */
  const itemRow = (item) => html`
    <div class="tc-row tc-row--compact" data-key="needs-${item.key}">
      <span class="tc-tile tc-tile--icon" data-tone="${item.tone}" aria-hidden="true">${icon(item.icon)}</span>
      <div class="tc-row-main"><span class="tc-row-name">${item.name}</span><span class="tc-status"><span class="tc-status-text">${item.text}</span></span></div>
      <div class="tc-row-actions tc-row-actions--wrap">${itemAction(item.action)}</div>
    </div>`;
  // On a phone each item's one action goes under its words, so they read whole.
  const attentionRow = (item) => (item.icon ? itemRow(item) : resourceRow(item, { plain: true, menu: false, wrap: true }));

  const activitySection = (act, n) => {
    const lines = [];
    for (const row of act.running) {
      const p = row.progress;
      lines.push(html`<div class="tc-op" data-key="op-${row.key}"><span class="tc-op-line">${tile(row)}<span class="tc-truncate">${row.badge.text} ${row.name}${row.versionTo ? ' ' + row.versionTo : ''}</span></span><span class="tc-op-pct">${p && p.pct !== null ? p.pct + '%' : p && p.phase ? p.phase : ''}</span>${progressBar(p)}</div>`);
    }
    act.queued.forEach((row, i) => {
      lines.push(html`<div class="tc-op" data-key="op-${row.key}"><span class="tc-op-line">${tile(row)}<span class="tc-truncate tc-muted">${row.name}</span></span><span class="tc-op-pct">${i === 0 ? 'next' : 'queued'}</span></div>`);
    });
    for (const f of act.finished) {
      lines.push(html`<div class="tc-op" data-key="op-done-${f.key}"><span class="tc-op-line">${icon(f.ok ? 'circle-check' : 'circle-alert', f.ok ? 'tc-ok' : 'tc-danger')}<span class="tc-truncate">${f.text}</span></span><span class="tc-op-pct" title="${M.absTime(f.at)}">${M.relTime(f.at, n)}</span></div>`);
    }
    if (!lines.length) return '';
    return section('act-title', t('Activity'), html`<div class="tc-group"><div class="tc-card-body tc-op-list">${lines}</div></div>`);
  };

  /**
   * One release on the Overview: what is installed, what it goes to, and
   * Update. T3 Code's own restarts it, so its button asks first.
   */
  const updateRow = (row) => html`
    <div class="tc-row tc-row--compact" data-key="ov-up-${row.key}">
      ${row.runtime ? html`<span class="tc-row-lead tc-mark tc-runtime-mark" aria-hidden="true"></span>` : tile(row)}
      <div class="tc-row-main"><span class="tc-row-name">${row.name}</span><span class="tc-version">${row.version}${row.latest ? html` <span class="tc-version-arrow" aria-label="${tc('version', 'to')}">→</span> ${row.latest}` : ''}</span></div>
      <div class="tc-row-actions">${row.state === 'running'
        ? html`<span class="tc-badge tc-badge--info"><span class="tc-spinner" aria-hidden="true"></span>${tc('status', 'Updating')}</span>`
        : row.runtime ? html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="t3.update" data-key="ov-up-t3">${t('Update…')}</button>`
          : html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="${row.target}.update" data-target="${row.target}" data-id="${row.id}" data-key="ov-act-${row.key}">${tc('button', 'Update')}</button>`}</div>
    </div>`;

  const overviewUpdates = (s, n) => {
    const view = M.updatesView(s, ui, n);
    const rt = view.runtime;
    const rows = [
      ...(rt && (rt.available || rt.busy) ? [{ runtime: true, key: 't3', name: rt.integrationUpdate ? t('{product} integration', { product: 'T3 Code' }) : 'T3 Code', version: rt.version, latest: rt.versionTo, state: rt.busy ? 'running' : 'update' }] : []),
      ...view.available,
    ];
    const shown = rows.slice(0, 4);
    const checked = s.updates && s.updates.checkedAt ? t('Checked {time}.', { time: M.relTime(s.updates.checkedAt, n) }) : t('Checked every hour.');
    return section('ov-updates', t('Updates'), html`<div class="tc-group">
      ${shown.length ? html`<div class="tc-list">${shown.map(updateRow)}</div>`
        : html`<div class="tc-empty tc-empty--compact" role="status">${icon('circle-check', 'tc-ok')}<span class="tc-empty-desc">${t('Everything is up to date. {checked}', { checked })}</span></div>`}
      ${rows.length > shown.length ? html`<a class="tc-group-more" href="#updates">${ungrouped(rows.length - shown.length, tn(rows.length - shown.length, '{count} more update', '{count} more updates'))}${icon('arrow-right')}</a>` : ''}
    </div>`, { actions: view.due.length > 1 ? html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="updates.all">${t('Update all · {count}', { count: displayNumber(view.due.length) })}</button>` : linkButton('#updates', t('All updates')) });
  };

  const RECENT_ICONS = {
    'device.paired': 'smartphone', 'device.renamed': 'pencil', 'port.published': 'globe', 'port.stopped': 'circle-stop', 'harness.updated': 'circle-arrow-up',
    'harness.installed': 'download', 'harness.uninstalled': 'trash-2', 'harness.failed': 'circle-alert', 'harness.enabled': 'circle-check', 'signin.ok': 'log-in', 'signin.out': 'log-out', 'setup.finished': 'download',
    'toolchain.installed': 'download', 'toolchain.updated': 'circle-arrow-up', 'toolchain.uninstalled': 'trash-2', 'toolchain.failed': 'circle-alert',
    'package.installed': 'download', 'package.updated': 'circle-arrow-up', 'package.uninstalled': 'trash-2', 'package.failed': 'circle-alert',
    'url.set': 'globe', 'url.cleared': 'globe', 'key.replaced': 'key-round',
    'files.deleted':'trash-2', 'files.cleaned':'eraser', 'files.extracted':'file-archive', 'files.trash-emptied':'trash-2', 'files.managed':'file-code', 'files.t3-stopped':'circle-stop',
    'connect.linked': 'globe', 'connect.unlinked': 'globe', 't3.restarted': 'refresh-cw', 't3.updating': 'circle-arrow-up',
  };
  const recentSection = (s, n) => {
    const events = (s.events || []).slice(0, 6);
    return section('recent-title', t('Recent'), html`<div class="tc-group">${events.length
      ? html`<ol class="tc-log">${events.map((e) => html`
        <li data-key="ev-${e.at}-${e.kind}">${icon(RECENT_ICONS[e.kind] || 'activity')}<span class="tc-truncate">${e.text}${e.detail ? html` <span class="${cx(!/\s/.test(e.detail) && 'tc-mono')}">${e.detail}</span>` : ''}</span><time datetime="${new Date(e.at).toISOString()}" title="${M.absTime(e.at)}">${M.relTime(e.at, n)}</time></li>`)}</ol>`
      : html`<div class="tc-empty tc-empty--compact"><span class="tc-empty-desc">${t('Nothing yet since the setup service started.')}</span></div>`}</div>`);
  };

  /** A paired device: what it is, when it was last here, and (on Access) its menu. */
  const accessFeedback = (kind, id) => {
    const pending = access.pending(kind, id), error = access.error(kind, id);
    return pending ? html`<span class="tc-status tc-access-pending" role="status"><span class="tc-spinner" aria-hidden="true"></span>${pending.verb}</span>`
      : error ? html`<span class="tc-status tc-danger" role="alert">${icon('circle-alert', 'tc-icon--sm')}<span class="tc-status-text">${error}</span></span>` : '';
  };
  const deviceRow = (d, { manage, fresh } = {}) => html`
    <div class="tc-row tc-row--compact tc-device-row tc-access-row" data-key="dev-${d.id}" aria-busy="${String(Boolean(access.pending('session', d.id)))}">
      <span class="tc-tile tc-tile--icon" aria-hidden="true">${icon(d.icon)}</span>
      <div class="tc-row-main"><div class="tc-row-title"><span class="tc-row-name" title="${d.name}">${d.name}</span>${d.connected ? html`<span class="tc-dot tc-dot--ok tc-dot--live" role="img" aria-label="${t('Connected now')}"></span>` : ''}${fresh ? html`<span class="tc-badge tc-badge--ok">${tc('status', 'New')}</span>` : ''}</div>${accessFeedback('session', d.id) || html`<span class="tc-status" title="${d.seenTitle}">${d.status && d.ends ? t('{status} · {expiry}', { status: d.status, expiry: d.ends }) : d.status || d.ends}</span>`}</div>
      ${manage ? html`<div class="tc-row-actions"><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" aria-label="${t('More for {name}', { name: d.name })}" aria-haspopup="menu" aria-expanded="${String(Kit.menuOpenFor('menu-dev-' + d.id))}" data-cmd="device.menu" data-id="${d.id}" data-key="menu-dev-${d.id}"${access.pending('session', d.id) ? raw(' disabled') : ''}>${icon('ellipsis')}</button></div>` : ''}
    </div>`;

  /** The page a "Needs you" item lives on, and that page's link when they all share one. */
  const NEEDS_PAGES = { agents: t('All agents'), toolchains: t('All toolchains'), sourcecontrol: t('Source control'), ports: t('All ports'), server: t('Server'), storage: t('Storage'), updates: t('Updates'), vault: t('Vault'), gateways: t('Gateways') };
  const needsPage = (x) => x.target === 'credential' ? 'vault' : x.target === 'gateway' ? 'gateways' : x.target === 'port' ? 'ports' : x.target === 'harness' ? 'agents'
    : x.target === 'server' ? (x.action && x.action.route) || 'server'
      : x.target === 'toolchain' && M.SOURCE_CONTROL[x.id] ? 'sourcecontrol' : 'toolchains';

  /**
   * Overview: which server this is, then setup until it is done, and after
   * that a health check: what needs you, what can update, what happened.
   */
  const overviewPage = (s, n) => {
    const r = M.readiness(s, ui);
    // Until setup is done, signing agents in is its last step: said there, not twice.
    const needs = M.needsYou(s, state.ports, ui).filter((item) => r.ready || item.state !== 'signin');
    const pages = new Set(needs.map(needsPage));
    const [page] = pages;
    const server = s.server || {};
    const host = M.hostOf(s.publicUrl);
    const keep = (text) => text.replace(/ /g, '\u00a0');
    const sub = html`${host ? html`<span class="tc-nowrap">${host}</span> · ` : ''}${server.ok
      ? Number.isFinite(server.uptimeSeconds) ? t('{product} is running, {uptime}.', { uptime: keep(t('up {duration}', { duration: M.duration(server.uptimeSeconds) })), product: 'T3 Code' }) : t('{product} is running.', { product: 'T3 Code' })
      : t('{product} isn’t answering yet.', { product: 'T3 Code' })}`;
    const actions = EMBED ? '' : html`<a class="tc-btn tc-btn--sm" href="${t3Url()}" target="_blank" rel="noopener">${icon('external-link')}${t('Open {product}', { product: 'T3 Code' })}</a>`;
    return html`
      ${pageHead('overview', { sub, actions })}
      ${pageNotices('overview')}
      ${r.ready ? readyLine(s) : readinessGroup(r)}
      ${needs.length ? section('needs-title', t('Needs you'), html`<div class="tc-group"><div class="tc-list">${needs.map(attentionRow)}</div></div>`,
        pages.size === 1 && NEEDS_PAGES[page] ? { actions: linkButton('#' + page, NEEDS_PAGES[page]) } : undefined) : ''}
      ${activitySection(M.activity(s, ui, n), n)}
      ${r.ready ? html`<div class="tc-overview-split">${overviewUpdates(s, n)}${recentSection(s, n)}</div>` : ''}`;
  };

  // -------------------------------------------------------------- devices --
  // A minted pairing link, tracked until the device it was made for shows up.
  // The sessions that existed at mint time are the baseline; a new one is what
  // proves the scan landed. Held here, not in the DOM, so the poll can advance
  // the tracker without repainting the QR underneath it.
  const pair = {
    label: '',
    ttl: '30d',
    showForm: true,
    minting: false,
    error: null,
    minted: null,       // {id, pairUrl, credential, expiresAt, qr, label, baseline, seen, outcome, pairedName, pairedId}
    freshSession: null, // the session that just paired, for its "New" badge
  };
  const TTLS = [['1h', tn(1, '{count} hour', '{count} hours')], ['7d', tn(7, '{count} day', '{count} days')], ['30d', tn(30, '{count} day', '{count} days')]];

  const trackPairing = (s) => {
    const m = pair.minted;
    if (!m || m.outcome) return;
    if (m.expiresAt && Date.parse(m.expiresAt) < now()) { m.outcome = 'expired'; return; }
    // Missing or stale snapshots cannot establish a pairing or revocation.
    if (s.authLists && Object.values(s.authLists).some((entry) => !entry.available || entry.stale)) return;
    const sessions = s.sessions || [];
    if (m.baseline === null) { m.baseline = new Set(sessions.map((c) => c.sessionId)); return; }
    const fresh = sessions.find((c) => !m.baseline.has(c.sessionId));
    if (fresh) {
      m.outcome = 'paired';
      m.pairedName = M.deviceName(fresh);
      pair.freshSession = fresh.sessionId;
      accessToast(t('Paired with {name}', { name: m.pairedName }), { detail: t('It is already signed in.') });
      return;
    }
    const listed = (s.pairings || []).some((l) => l.id === m.id);
    if (listed) { m.seen = true; m.missingAt = null; }
    else if (s.authLists && m.missingAt == null) m.missingAt = s.authLists.pairing.at;
    // Only call it revoked once the list has shown the link at least once: the
    // status read that follows a mint can land before the pairing is listed.
    // A consumed link can disappear before the independent session read catches
    // the new device. Wait for a session read after the first missing result.
    if (m.seen && !listed && (!s.authLists || s.authLists.session.at >= m.missingAt)) m.outcome = 'revoked';
  };

  const mint = async () => {
    const s = state.status;
    if (pair.minting) return;
    closeAccessNotice();
    if (s && !s.publicUrl) {
      pair.error = t('Set the public URL first: a pairing link points at it, and without it a device has nowhere to go.');
      render();
      return;
    }
    const label = pair.showForm ? pair.label.trim() : (pair.minted && pair.minted.label) || '';
    pair.minting = true;
    pair.error = null;
    Kit.announce(t('Creating pairing link.'));
    render();
    const res = await api('/pair', { body: { ttl: pair.ttl, label } });
    pair.minting = false;
    if (!res.ok) {
      pair.error = res.error || t('Could not create a link');
      pair.showForm = true;
      render();
      return;
    }
    // Baseline the session list before the ceremony goes up. Null only if no
    // status read has finished yet; the next one captures it instead.
    pair.minted = {
      id: res.data.id,
      pairUrl: res.data.pairUrl,
      credential: res.data.credential || null,
      expiresAt: res.data.expiresAt,
      qr: res.data.qr,
      label,
      ttl: pair.ttl,
      baseline: s && s.authLists?.session.available !== false ? new Set((s.sessions || []).map((c) => c.sessionId)) : null,
      seen: false,
      outcome: null,
    };
    pair.showForm = false;
    pair.freshSession = null;
    pair.label = '';
    render();
    Kit.announce(t('Pairing link created. Waiting for the device.'));
    loadStatus();
  };

  const pairSteps = (m) => {
    const failed = m.outcome === 'expired' || m.outcome === 'revoked';
    const paired = m.outcome === 'paired';
    const stepState = [ 'done', failed ? 'failed' : paired ? 'done' : 'active', paired ? 'done' : '' ];
    const labels = [[t('Link created'), tc('status', 'Created')], [failed ? (m.outcome === 'expired' ? t('Link expired') : t('Link revoked')) : t('Waiting for the device'), failed ? (m.outcome === 'expired' ? tc('status', 'Expired') : tc('status', 'Revoked')) : tc('status', 'Waiting')], [tc('status', 'Paired'), tc('status', 'Paired')]];
    const parts = [];
    labels.forEach(([long, short], i) => {
      if (i) parts.push(html`<span class="tc-step-line"${stepState[i - 1] === 'done' && stepState[i] !== '' ? raw(' data-done') : ''} aria-hidden="true"></span>`);
      const mark = stepState[i] === 'done' ? icon('check') : stepState[i] === 'failed' ? icon('x') : displayNumber(i + 1);
      parts.push(html`<li class="tc-step"${stepState[i] ? raw(' data-state="' + stepState[i] + '"') : ''}${stepState[i] === 'active' ? raw(' aria-current="step"') : ''}><span class="tc-step-mark">${mark}</span><span class="tc-step-text-long">${long}</span><span class="tc-step-text-short">${short}</span></li>`);
    });
    return html`<ol class="tc-steps" aria-label="${t('Pairing progress')}">${parts}</ol>`;
  };

  const pairForm = (s) => {
    const noUrl = s && !s.publicUrl;
    return html`
      <div class="tc-group tc-group--brand" data-key="pair-form" aria-busy="${String(pair.minting)}"><div class="tc-card-body tc-pair-form">
        <div class="tc-pair-form-intro"><span class="tc-row-name">${t('A single-use link for one device')}</span><span class="tc-small tc-muted">${t('Scan it with the {product} app, open it in a browser, or paste the pair code into the desktop app.', { product: 'T3 Code' })}</span></div>
        <div class="tc-pair-form-fields">
          <div class="tc-field"><label class="tc-label" for="pair-label">${t('Label')} <span class="tc-label-opt">${t('optional')}</span></label><input id="pair-label" class="tc-input" value="${pair.label}" placeholder="${t('e.g. {device}', { device: 'iPhone' })}" maxlength="64" autocomplete="off" spellcheck="false"${pair.minting ? raw(' disabled') : ''}></div>
          <div class="tc-field"><span class="tc-label" id="ttl-label">${t('Expires in')}</span><div class="tc-seg" role="group" aria-labelledby="ttl-label">${TTLS.map(([value, label]) => html`<button type="button" aria-pressed="${String(pair.ttl === value)}" data-cmd="pair.ttl" data-value="${value}"${pair.minting ? raw(' disabled') : ''}>${label}</button>`)}</div></div>
        </div>
        <button class="${cx('tc-btn', !noUrl && 'tc-btn--primary')}" type="button" data-cmd="pair.start" data-key="pair-create" aria-keyshortcuts="P" title="${t('Create pairing link · {key}', { key: 'P' })}"${pair.minting || noUrl ? raw(' disabled') : ''}>${pair.minting ? html`<span class="tc-spinner" aria-hidden="true"></span>${t('Creating link…')}` : html`${icon('link')}${t('Create pairing link')}`}</button>
        ${noUrl ? html`<p class="tc-hint tc-pair-form-note">${icon('info', 'tc-icon--sm')}${t('A pairing link points at the public URL, so set it above first.')}</p>` : ''}
        ${pair.error && !noUrl ? html`<p class="tc-hint tc-hint--err tc-pair-form-note" role="alert">${pair.error}</p>` : ''}
      </div></div>`;
  };

  const pairCeremony = (m, s, n) => {
    if (m.outcome === 'paired') {
      return html`
        <div class="tc-group tc-group--brand" data-key="pair-done"><div class="tc-card-body tc-pair-done">
          ${pairSteps(m)}
          ${emptyIcon('smartphone', 'tc-icon--lg')}
          <div class="tc-pair-done-text"><h3 class="tc-pair-done-title">${t('Paired with {name}', { name: m.pairedName })}</h3><p class="tc-page-lede">${EMBED ? t('It is already signed in.') : t('It is already signed in. You can close this page.')}</p></div>
          <div class="tc-pair-done-actions">${EMBED
            ? html`<button class="tc-btn tc-btn--primary" type="button" data-cmd="embed.close">${tc('button', 'Done')}</button>`
            : html`<a class="tc-btn tc-btn--primary" href="${t3Url()}" target="_blank" rel="noopener">${icon('external-link')}${t('Open {product}', { product: 'T3 Code' })}</a>`}<button class="tc-btn tc-btn--ghost" type="button" data-cmd="pair.new">${t('Pair another device')}</button></div>
        </div></div>`;
    }
    if (m.outcome) {
      return html`
        <div class="tc-group tc-group--brand" data-key="pair-ended"><div class="tc-card-body tc-stack tc-pair-body">
          ${pairSteps(m)}
          <p class="tc-page-lede">${m.outcome === 'expired' ? t('This link expired before a device used it. Create another one to pair.') : t('This link was revoked before a device used it. Create another one to pair.')}</p>
          <div><button class="tc-btn tc-btn--primary" type="button" data-cmd="pair.again">${icon('link')}${t('Create another link')}</button></div>
        </div></div>`;
    }
    const code = m.credential;
    return html`
      <div class="tc-group tc-group--brand" data-key="pair-live">
        <div class="tc-card-body tc-stack tc-pair-body">
          ${pairSteps(m)}
          <div class="tc-pair">
            <div class="tc-pair-fields">
              <div class="tc-field tc-desk-only"><span class="tc-label">${t('Pairing link')}</span>${copyField(m.pairUrl, { actions: html`${copyButton(m.pairUrl)}<a class="tc-btn tc-btn--ghost tc-btn--xs tc-btn--icon" href="${m.pairUrl}" target="_blank" rel="noopener" aria-label="${t('Open pairing link')}">${icon('external-link')}</a>` })}</div>
              ${code ? html`<div class="tc-field"><span class="tc-label">${t('Pair code')}</span>${copyField(code, { code: code.length <= 14 })}<p class="tc-hint tc-desk-only">${t('For desktop clients that ask for a server URL and a code separately. The server URL is {url}.', { url: s.publicUrl })}</p></div>` : ''}
              <div class="tc-pair-phone-actions tc-phone-only">${copyButton(m.pairUrl, t('Copy link'), { ghost: false, size: '' })}<a class="tc-btn" href="${m.pairUrl}" target="_blank" rel="noopener">${icon('external-link')}${t('Open here')}</a></div>
              <div class="tc-notice tc-desk-only">${icon('shield-check')}<div class="tc-notice-body"><span class="tc-notice-desc">${t('The token lives in the link fragment. Treat the link like a password.')}</span></div></div>
            </div>
            ${m.qr ? html`<div class="tc-pair-qr"><div class="tc-qr" role="img" aria-label="${t('QR code for the pairing link')}" data-keep>${qrSvg(m.qr)}</div><div class="tc-qr-caption">${t('Scan with the {product} app', { product: 'T3 Code' })}</div></div>` : ''}
          </div>
        </div>
        <div class="tc-card-foot" aria-live="polite"><span class="tc-spinner tc-info" aria-hidden="true"></span><span>${access.pending('pairing', m.id) ? t('Revoking link…') : html`${t('Listening for the device…')}<span class="tc-desk-only"> ${t('this page updates on its own.')}</span>`}</span><span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-cmd="link.revoke" data-id="${m.id}"${access.pending('pairing', m.id) ? raw(' disabled') : ''}>${access.pending('pairing', m.id) ? t('Revoking…') : t('Revoke link')}</button></div>
      </div>`;
  };

  /** How devices reach this server: its public address, and T3 Connect. */
  const reachGroup = (s) => {
    const url = s.publicUrl;
    const source = M.publicUrlSource(s);
    const here = M.hereOffer(s, ui);
    const action = !url ? (here && !here.local
      ? html`<button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="url.use">${icon('check')}${t('Use {host}', { host: M.hostOf(here.url) })}</button>`
      : html`<button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="url.edit">${icon('globe')}${t('Set address')}</button>`)
      : s.publicUrlSource === 'env' ? '' : html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="url.edit">${tc('button', 'Change')}</button>`;
    return html`<div class="tc-group"><div class="tc-list">
      <div class="tc-row tc-row--compact" data-key="public-url">
        <span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('link')}</span>
        <div class="tc-row-main"><div class="tc-row-title"><span class="tc-row-name">${t('Public URL')}</span></div>
          ${url ? html`<span class="tc-status tc-url-line"><span class="tc-mono tc-truncate">${url}</span>${copyButton(url, t('Copy public URL'), { iconOnly: true })}${source && s.publicUrlSource !== 'saved' ? html`<span class="tc-url-source">${s.publicUrlSource === 'env' ? t('from {variable}', { variable: 'T3_PUBLIC_URL' }) : source}</span>` : ''}</span>`
            : html`<span class="tc-status">${dot('warn')}<span class="tc-status-text">${here && !here.local ? t('Not set. Pairing links point at it, so they need one: this page is open at {host}, and {product} answers there too.', { host: M.hostOf(here.url), product: 'T3 Code' }) : t('Not set. Pairing links point at it, so they need one.')}</span></span>`}
        </div>
        <div class="tc-row-actions tc-row-actions--wrap">${action}${!url && here && !here.local ? html`<button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" aria-label="${t('More for the public URL')}" aria-haspopup="menu" aria-expanded="${String(Kit.menuOpenFor('menu-url'))}" data-cmd="url.menu" data-key="menu-url">${icon('ellipsis')}</button>` : ''}</div>
      </div>
      ${connectRow(s)}
      ${connectPreferenceRows(s)}
    </div></div>`;
  };

  const accessPage = (s, n) => {
    const tab = servicesUI.accessTab();
    // Keep the tab containers distinct from refresh notices so their controls
    // survive when a notice is inserted or removed.
    const heading = html`${pageHead('access')}${pageNotices('access')}${servicesUI.accessTabs()}`;
    if (tab === 'connections') return html`${heading}<div class="tc-tabpanel" id="access-tabpanel" data-key="access-tabpanel" role="tabpanel" aria-label="${t('Connections')}">${section('reach-title', t('How devices reach {product}', { product: 'T3 Code' }), reachGroup(s))}${servicesUI.connectionsContent()}</div>`;
    if (tab === 'ssh') return html`${heading}<div class="tc-tabpanel" id="access-tabpanel" data-key="access-tabpanel" role="tabpanel" aria-label="SSH">${servicesUI.sshContent()}</div>`;
    const devices = M.deviceRows(s.sessions, n);
    const m = pair.minted;
    const waiting = m && !m.outcome ? m.id : null;
    const links = M.linkRows(s.pairings, waiting, n);
    const ceremony = m && !pair.showForm;
    const sub = ceremony && !m.outcome
      ? m.label ? t('“{label}” · single use · expires {time}', { label: m.label, time: M.relTime(m.expiresAt, n) }) : t('single use · expires {time}', { time: M.relTime(m.expiresAt, n) })
      : null;
    // With no address yet, how devices reach the server is the first thing to do.
    return html`
      ${heading}<div class="tc-tabpanel" id="access-tabpanel" data-key="access-tabpanel" role="tabpanel" aria-label="${t('Devices')}">
      ${s.publicUrl ? '' : html`<div class="tc-notice tc-notice--warn"><div class="tc-notice-body"><span class="tc-notice-desc">${t('Set a public address before pairing another device.')}</span></div><a class="tc-btn tc-btn--sm" href="#access/connections">${t('Open Connections')}</a></div>`}
      ${section('pair-title', t('Pair a device'), ceremony ? pairCeremony(m, s, n) : pairForm(s),
        { actions: ceremony ? html`${sub ? muted(sub) : ''}<button class="tc-btn tc-btn--sm" type="button" data-cmd="pair.new" aria-keyshortcuts="P" title="${t('New link · {key}', { key: 'P' })}"${pair.minting ? raw(' disabled') : ''}>${pair.minting ? html`<span class="tc-spinner" aria-hidden="true"></span>${t('Creating link…')}` : html`${icon('plus')}${t('New link')}`}</button>` : null })}
      ${section('paired-title', t('Paired devices'), devices.length
        ? html`<div class="tc-group"><div class="tc-list">${devices.map((d) => deviceRow(d, { manage: true, fresh: d.id === pair.freshSession }))}</div></div>`
        : s.authLists?.session.available === false ? html`<div class="tc-group"><div class="tc-empty tc-empty--compact" role="status">
            <span class="tc-spinner tc-info" aria-hidden="true"></span><span class="tc-empty-desc">${t('Reading paired devices…')}</span>
          </div></div>`
        : html`<div class="tc-group"><div class="tc-empty">
            ${emptyIcon('smartphone')}
            <span class="tc-empty-title">${t('No devices paired yet')}</span>
            <span class="tc-empty-desc">${t('Create a link above, then scan it with the phone you want to drive this server from.')}</span>
          </div></div>`)}
      ${links.length ? section('links-title', t('Unused links'), html`<div class="tc-group"><div class="tc-list">${links.map((l) => html`
        <div class="tc-row tc-row--compact tc-access-row" data-key="link-${l.id}" aria-busy="${String(Boolean(access.pending('pairing', l.id)))}">
          <span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('link')}</span>
          <div class="tc-row-main"><div class="tc-row-title"><span class="tc-row-name">${l.name}</span>${l.waiting ? html`<span class="tc-badge tc-badge--info">${tc('status', 'Waiting')}</span>` : ''}</div>${accessFeedback('pairing', l.id) || html`<span class="tc-status" title="${l.expiresTitle}">${l.status}</span>`}</div>
          <div class="tc-row-actions"><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" aria-label="${t('More for link {name}', { name: l.name })}" aria-haspopup="menu" aria-expanded="${String(Kit.menuOpenFor('menu-link-' + l.id))}" data-cmd="link.menu" data-id="${l.id}" data-key="menu-link-${l.id}"${access.pending('pairing', l.id) ? raw(' disabled') : ''}>${icon('ellipsis')}</button></div>
        </div>`)}</div></div>`) : ''}
      </div>`;
  };

  /** T3 Connect: where it stands, the one thing to do next, and a menu for the rest. */
  const connectRow = (s) => {
    const view = M.connectView(s);
    const menu = view.menu || [];
    return html`<div class="tc-row tc-row--compact" data-key="connect">
      <span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('globe')}</span>
      <div class="tc-row-main"><div class="tc-row-title"><span class="tc-row-name">T3 Connect</span>${badge(view.badge)}</div><span class="tc-status tc-status--prose">${view.text}</span></div>
      <div class="tc-row-actions tc-row-actions--wrap">${view.action ? html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="${view.action.cmd}">${view.action.icon ? icon(view.action.icon) : ''}${view.action.label}</button>` : ''}${menu.length ? html`<button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" aria-label="${t('More for {connect}', { connect: 'T3 Connect' })}" aria-haspopup="menu" aria-expanded="${String(Kit.menuOpenFor('menu-connect'))}" data-cmd="connect.menu" data-key="menu-connect">${icon('ellipsis')}</button>` : ''}</div>
    </div>`;
  };

  let connectSaving = null;
  let connectPreferenceError = null;
  const connectPreferenceRows = (s) => {
    const prefs = s.connect?.preferences;
    const reason = !s.connect ? t('Connection settings are unavailable. Try again after {product} is ready.', { product: 'T3 Code' })
      : s.connect.revoked ? t('This server was removed from your {brand} account. Set up {connect} again above.', { brand: 'T3', connect: 'T3 Connect' })
      : !s.connect.linked ? t('Set up {connect} above to link this server to your {brand} account.', { connect: 'T3 Connect', brand: 'T3' })
        : !prefs ? t('Could not read connection settings. Check that {product} is running and up to date.', { product: 'T3 Code' }) : null;
    return html`${[
      ['publishAgentActivity', t('Publish agent activity'), 'smartphone', t('Send agent activity to mobile notifications and Live Activities. Sign in to the same {brand} account in the mobile app and allow notifications.', { brand: 'T3' })],
      ['holdWebhooksWhileOffline', t('Hold webhooks while offline'), 'clock', t('{connect} stores webhook requests for up to {hours} hours while this server is offline, then delivers them. Turning this off still delivers requests already held.', { connect: 'T3 Connect', hours: displayNumber(24) })],
    ].map(([key, label, glyph, help]) => {
      const saving = connectSaving === key;
      const error = connectPreferenceError?.key === key ? connectPreferenceError.message : null;
      const unavailable = reason || (key === 'holdWebhooksWhileOffline'
        ? prefs.holdWebhooksWhileOffline === null ? t('Update {product} to manage offline webhook holding.', { product: 'T3 Code' })
          : !prefs.managedTunnelActive ? t('Requires an active {connect} tunnel.', { connect: 'T3 Connect' }) : null : null);
      return html`<div class="tc-row tc-row--compact" data-key="connect-${key}"${saving ? raw(' aria-busy="true"') : ''}>
        <span class="tc-tile tc-tile--icon" aria-hidden="true">${icon(glyph)}</span>
        <div class="tc-row-main">
          <div class="tc-row-title"><span class="tc-row-name" id="connect-${key}-name">${label}</span>${saving ? html`<span class="tc-status tc-access-pending" role="status"><span class="tc-spinner" aria-hidden="true"></span>${t('Saving…')}</span>` : ''}</div>
          <span class="tc-status tc-status--prose" id="connect-${key}-desc">${unavailable || help}</span>
          ${error ? html`<span class="tc-status tc-status--prose tc-danger" role="alert" id="connect-${key}-error">${error}</span>` : ''}
        </div>
        <div class="tc-row-actions"><label class="tc-switch-hit" for="connect-toggle-${key}"><button class="tc-switch" id="connect-toggle-${key}" type="button" role="switch" aria-checked="${String(prefs?.[key] === true)}" aria-labelledby="connect-${key}-name" aria-describedby="connect-${key}-desc${error ? ' connect-' + key + '-error' : ''}" data-cmd="connect.preference" data-id="${key}" data-key="connect-toggle-${key}"${unavailable || connectSaving ? raw(' disabled') : ''}${saving ? raw(' aria-busy="true"') : ''}></button></label></div>
      </div>`;
    })}`;
  };

  const saveConnectPreference = async (key) => {
    const prefs = state.status?.connect?.preferences;
    if (connectSaving || !prefs || !['publishAgentActivity', 'holdWebhooksWhileOffline'].includes(key)) return;
    const enabled = !prefs[key];
    connectSaving = key;
    connectPreferenceError = null;
    render();
    const res = await api('/connect/preferences', { body: { [key]: enabled } });
    await loadStatus();
    connectSaving = null;
    if (!res.ok) connectPreferenceError = { key, message: res.error || t('Could not save the setting. Try again.') };
    else {
      if (state.status?.connect) state.status.connect.preferences = res.data.preferences;
      Kit.announce(key === 'publishAgentActivity' ? (enabled ? t('Agent activity publishing on') : t('Agent activity publishing off')) : (enabled ? t('Offline webhook holding on') : t('Offline webhook holding off')));
    }
    render();
    document.querySelector('[data-key="connect-toggle-' + key + '"]')?.focus({ preventScroll: true });
  };

  // --------------------------------------------------------------- agents --
  const settleSoftwareCheck = (s) => {
    if (!ui.updateAwaiting || s.updates?.refreshing) return;
    ui.updateAwaiting = false;
    const failures = Object.keys(s.updates?.errors || {});
    Kit.toast(failures.length ? t('Some update checks failed') : t('Update check complete'), {
      tone: failures.length ? 'warn' : 'info',
      detail: failures.length ? ungrouped(failures.length, tn(failures.length, '{count} source could not be verified. Last known releases are kept.', '{count} sources could not be verified. Last known releases are kept.')) : t('Available releases are shown beside each tool.'),
      ...(failures.length ? { action: { label: tc('button', 'Review'), run: () => openUpdateChecks(null, null) } } : {}),
    });
  };

  const requestUpdateCheck = async () => {
    if (ui.updatePosting || ui.updateAwaiting || state.status?.updates?.manual) return;
    ui.updatePosting = true;
    render();
    const res = await api('/updates/check', { body: {} });
    if (!res.ok) {
      ui.updatePosting = false;
      Kit.toast(t('Couldn’t start the update check'), { tone: 'danger', detail: res.error });
      render();
      return;
    }
    // A status read started before the POST cannot report its completion.
    if (statusLoading) await statusLoading;
    ui.updatePosting = false;
    ui.updateAwaiting = true;
    Kit.announce(t('Checking for updates'));
    render();
    await loadStatus();
  };

  const openUpdateChecks = (scope, trigger) => {
    const failures = Object.entries(state.status?.updates?.errors || {}).filter(([key]) => !scope || (scope === 'harness' ? key.startsWith('harness:') : !key.startsWith('harness:')));
    const sources = failures.map(([key, detail]) => {
      const split = key.indexOf(':');
      return { name: nameOf(key.slice(0, split), key.slice(split + 1)), detail };
    });
    const report = sources.map((source) => source.name + '\n' + source.detail).join('\n\n');
    const layer = Kit.open({
      kind: 'center', returnTo: trigger, focus: '[data-check-close]',
      panel: { class: 'tc-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'update-check-title', 'aria-describedby': 'update-check-desc' },
      render: () => html`<div class="tc-dialog-body">
        <h2 class="tc-dialog-title" id="update-check-title">${t('Update checks')}</h2>
        <p class="tc-dialog-desc" id="update-check-desc">${sources.length ? t('These sources could not be verified. Last known releases are still shown. Check again to refresh them.') : t('No failed checks remain. You can check again for fresh releases.')}</p>
        ${sources.length ? html`<ul class="tc-check-failures">${sources.map((source) => html`<li><strong>${source.name}</strong><details><summary>${t('Technical details')}</summary><pre class="tc-error-detail">${source.detail}</pre></details></li>`)}</ul>` : ''}
      </div><div class="tc-dialog-foot">
        ${sources.length ? copyButton(report, t('Copy details')) : ''}
        <button class="tc-btn tc-btn--ghost" type="button" data-check-close>${tc('button', 'Close')}</button>
        <button class="tc-btn tc-btn--primary" type="button" data-check-retry>${t('Check again')}</button>
      </div>`,
    });
    layer.panel.addEventListener('click', (e) => {
      if (e.target.closest('[data-check-close]')) layer.close('close');
      if (e.target.closest('[data-check-retry]')) { layer.close('retry'); requestUpdateCheck(); }
    });
  };

  const openErrorDetails = ({ title, description, detail }, trigger) => {
    const layer = Kit.open({
      kind: 'center', returnTo: trigger, focus: '[data-error-close]',
      panel: { class: 'tc-dialog tc-error-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'row-error-title', 'aria-describedby': 'row-error-desc' },
      render: () => html`<div class="tc-dialog-body"><h2 class="tc-dialog-title" id="row-error-title">${title}</h2><p class="tc-dialog-desc" id="row-error-desc">${description}</p><pre class="tc-error-detail">${detail}</pre></div><div class="tc-dialog-foot">${copyButton(detail, t('Copy details'))}<button class="tc-btn" type="button" data-error-close>${tc('button', 'Close')}</button></div>`,
    });
    layer.panel.addEventListener('click', (e) => { if (e.target.closest('[data-error-close]')) layer.close('close'); });
  };
  /**
   * A page's own Update all, when something on it has one. Checking for
   * updates, and their schedule, are the Updates page's.
   */
  const updateAllButton = (rows, cmd) => {
    const due = rows.filter((r) => r.updateAvailable && r.state !== 'running' && r.state !== 'queued').length;
    return due ? html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="${cmd}">${icon('circle-arrow-up')}${t('Update all · {count}', { count: displayNumber(due) })}</button>` : '';
  };

  const agentsPage = (s, n) => {
    const rows = M.agentRows(s, ui, n);
    return html`
      ${pageHead('agents', { actions: updateAllButton(rows, 'harness.updateAll') })}
      ${pageNotices('agents')}
      <div class="tc-group" data-key="agents-list">
        ${rows.length ? html`<div class="tc-list">${rows.map((row) => resourceRow(row))}</div>`
          : html`<div class="tc-empty tc-empty--compact"><span class="tc-empty-desc">${t('Couldn’t read the agents just now. The console tries again on its own.')}</span></div>`}
        <div class="tc-card-foot">${icon('info', 'tc-icon--sm')}<span>${th('Turn each agent on in {product} under {settings}. To use your own endpoint, {link}.', { settings: TAB ? html`<button class="tc-crumb-link tc-settings-link" type="button" data-cmd="embed.settings" data-path="/settings/providers">${t('Settings → Providers')}</button>` : t('Settings → Providers'), link: html`<a class="tc-cred-link" href="#gateways">${t('add a gateway')}</a>`, product: 'T3 Code' })}</span></div>
      </div>`;
  };

  // ----------------------------------------------------------- toolchains --
  // What every image already has, said once under the lists rather than as a
  // section of its own: none of it is managed here.
  const IN_THE_IMAGE = ['Node', 'Python', 'git', 'clang', 'CMake', 'psql', 'redis-cli', 'ffmpeg', 'ImageMagick'];
  const toolchainsPage = (s, n) => {
    const rows = M.toolchainRows(s, ui, n);
    const added = M.packageRows(s, ui, n);
    const browserImage = (s.image && s.image.variant === 'browser') || Boolean(s.browser);
    // A filter once the list is long enough to need one; it matches the name,
    // the commands a tool provides and its description.
    const filterable = added.length > 6;
    const q = filterable ? state.toolFilter.trim().toLowerCase() : '';
    const shown = q ? added.filter((r) => [r.name, r.id, ...(r.bins || []), r.description || ''].join(' ').toLowerCase().includes(q)) : added;
    const addButton = html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="package.add" data-key="tool-add" aria-keyshortcuts="N" title="${t('Add a tool · {key}', { key: 'N' })}">${icon('plus')}${tc('button', 'Add a tool')}</button>`;
    const filter = filterable ? html`<div class="tc-inputwrap tc-tool-filter">${icon('search')}<input class="tc-input tc-input--sm" id="tool-filter" type="search" placeholder="${tc('button', 'Filter')}" aria-label="${t('Filter added tools')}" autocomplete="off" spellcheck="false"></div>` : '';
    return html`
      ${pageHead('toolchains', { actions: updateAllButton([...rows, ...added], 'tools.updateAll') })}
      ${pageNotices('toolchains')}
      ${section('tc-title', t('Default toolchains'), html`<div class="tc-group">
        ${rows.length ? html`<div class="tc-list">${rows.map((row) => resourceRow(row))}</div>`
          : html`<div class="tc-empty tc-empty--compact"><span class="tc-empty-desc">${t('Couldn’t read the toolchains just now. The console tries again on its own.')}</span></div>`}
        <div class="tc-card-foot">${icon('info', 'tc-icon--sm')}<span>${th('Available in every directory. A project that pins a version in {code} or {code2} gets that one instead.', { code: html`<code>mise.toml</code>`, code2: html`<code>.tool-versions</code>` })}</span></div>
      </div>`)}
      ${section('pk-title', t('Added tools'), html`<div class="tc-group">
        ${shown.length ? html`<div class="tc-list">${shown.map((row) => resourceRow(row))}</div>`
          : added.length ? html`<div class="tc-empty tc-empty--compact"><span class="tc-empty-desc">${t('No added tool matches “{query}”.', { query: state.toolFilter.trim() })}</span></div>`
            : toolsEmpty()}
        ${added.length ? html`<div class="tc-card-foot">${icon('info', 'tc-icon--sm')}<span>${th('Tools added with {code} in a terminal show up here too.', { code: html`<code class="tc-nowrap">mise use -g</code>` })}</span></div>` : ''}
      </div>`, { actions: html`${filter}${addButton}` })}
      ${servicesUI.toolchainsContent()}
      <p class="tc-page-foot">${t('Also in the image: {list}.', { list: listOf([...IN_THE_IMAGE, ...(browserImage ? [t('headless {chromium}', { chromium: 'Chromium' })] : [])]) })}</p>`;
  };

  // A first look at what can be added: one press opens the sheet on that tool.
  const QUICK_ADD = ['kubectl', 'terraform', 'aws-cli', 'java', 'zig', 'just'];
  const toolsEmpty = () => html`<div class="tc-empty">
    ${emptyIcon('plus')}
    <span class="tc-empty-title">${t('Add any tool {mise} can install', { mise: 'mise' })}</span>
    <span class="tc-empty-desc">${th('Cloud CLIs, other languages, linters: about a thousand tools, each pinned to an exact version like the toolchains above. Or name one with a backend, like {code}.', { code: html`<code class="tc-nowrap">npm:prettier</code>` })}</span>
    <div class="tc-chips" role="group" aria-label="${t('Suggestions')}">${QUICK_ADD.map((name) => html`<button class="tc-chip-btn" type="button" data-cmd="package.add" data-id="${name}">${name}</button>`)}</div>
    <button class="tc-btn tc-btn--primary tc-btn--sm tc-empty-cta" type="button" data-cmd="package.add">${icon('plus')}${tc('button', 'Add a tool')}</button>
  </div>`;

  // ------------------------------------------------------- source control --
  // The CLI T3 Code drives for each source control host. A row tells the
  // provider apart from the CLI's name, and who it is signed in as.
  const sourceControlPage = (s, n) => {
    const rows = M.sourceControlRows(s, ui, n);
    return html`
      ${pageHead('sourcecontrol', { actions: updateAllButton(M.managedSourceControlRows(s, ui, n), 'scm.updateAll') })}
      ${pageNotices('sourcecontrol')}
      <div class="tc-group" data-key="scm-list">
        ${rows.length ? html`<div class="tc-list">${rows.map((row) => resourceRow(row))}</div>`
          : html`<div class="tc-empty tc-empty--compact"><span class="tc-empty-desc">${t('Couldn’t read the source control CLIs just now. The console tries again on its own.')}</span></div>`}
        <div class="tc-card-foot">${icon('info', 'tc-icon--sm')}<span>${th('{bitbucket} needs no CLI: add its token in {product} under {settings}.', { settings: TAB ? html`<button class="tc-crumb-link tc-settings-link" type="button" data-cmd="embed.settings" data-path="/settings/source-control">${t('Settings → Source Control')}</button>` : t('Settings → Source Control'), bitbucket: 'Bitbucket', product: 'T3 Code' })}</span></div>
      </div>`;
  };

  // ---------------------------------------------------------------- ports --
  const portRow = (p) => {
    // The number is the row's name; the tile says whether it is out on the internet.
    // A link or an error needs the row's width, so on a phone its buttons go under it.
    const tileEl = html`<span class="tc-tile tc-tile--icon tc-tile--port-state"${p.state === 'open' || p.state === 'starting' ? raw(' data-live') : ''} aria-hidden="true">${icon(p.state === 'open' || p.state === 'starting' ? 'globe' : 'ethernet-port')}</span>`;
    const proc = p.process ? html`<code>${p.process}</code>` : null;
    const where = p.address && p.address !== '0.0.0.0' && p.address !== '*' && p.address !== '::' ? html`<span class="tc-mono">${p.address}</span>` : null;
    let title = html`<span class="tc-row-name">${t('Port {port}', { port: p.port })}</span>`;
    let status;
    let actions;
    let panel = '';
    if (p.state === 'open') {
      title = html`${title}<span class="tc-badge tc-badge--info">${tc('status', 'Published')}</span>`;
      status = html`<span class="tc-status"><a class="tc-mono tc-truncate" href="${p.url}" target="_blank" rel="noopener">${p.url}</a></span>`;
      // The link is what a published port is for: one press copies it, and
      // the QR code, opening it and stopping it are in its menu.
      actions = html`${copyButton(p.url, t('Copy link'), { ghost: false, size: 'tc-btn--sm' })}<button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" aria-label="${t('More for port {port}', { port: p.port })}" aria-haspopup="menu" aria-expanded="${String(Kit.menuOpenFor('menu-port-' + p.port))}" data-cmd="port.menu" data-id="${p.port}" data-key="menu-port-${p.port}">${icon('ellipsis')}</button>`;
      // The QR code, for another device, once asked for.
      panel = p.expanded ? html`<div class="tc-row-panel tc-port-panel">
        ${p.qr ? html`<div class="tc-qr" role="img" aria-label="${t('QR code for port {port}', { port: p.port })}" data-keep>${qrSvg(p.qr)}</div>` : ''}
        <div class="tc-stack tc-port-panel-text"><span class="tc-hint">${t('Scan to open port {port} on another device.', { port: p.port })}</span></div>
      </div>` : '';
    } else if (p.state === 'starting') {
      title = html`${title}<span class="tc-badge tc-badge--info"><span class="tc-spinner" aria-hidden="true"></span>${tc('status', 'Publishing')}</span>`;
      status = html`<span class="tc-status"><span class="tc-status-text">${joinParts([proc, t('waiting for a public hostname…')])}</span></span>${progressBar(null)}`;
      actions = html`<button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-cmd="port.stop" data-id="${p.port}" data-key="stop-${p.port}">${tc('button', 'Cancel')}</button>`;
    } else if (p.state === 'failed') {
      title = html`${title}<span class="tc-badge tc-badge--danger">${tc('status', 'Failed')}</span>`;
      status = statusLine({ dot: 'danger', text: p.error || t('The tunnel failed') });
      actions = html`<button class="tc-btn tc-btn--warning tc-btn--sm" type="button" data-cmd="port.publish" data-id="${p.port}" data-key="pub-${p.port}">${icon('refresh-cw')}${tc('button', 'Retry')}</button>`;
    } else {
      status = p.db
        ? html`<span class="tc-status">${dot('warn')}<span class="tc-status-text">${joinParts([proc, t('looks like a database, so Publish asks first')])}</span></span>`
        : html`<span class="tc-status"><span class="tc-status-text">${proc || where ? joinParts([proc, where]) : p.listening ? t('Listening in the container') : t('Not listening right now')}</span></span>`;
      actions = html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="port.publish" data-id="${p.port}" data-key="pub-${p.port}">${p.db ? t('Publish…') : tc('button', 'Publish')}</button>`;
    }
    return html`
      <div class="${cx('tc-row tc-row--compact', p.expanded && 'tc-row--expanded')}" data-key="port-${p.port}">
        ${tileEl}
        <div class="tc-row-main"><div class="tc-row-title">${title}</div>${status}</div>
        <div class="${cx('tc-row-actions', (p.state === 'open' || p.state === 'failed') && 'tc-row-actions--wrap')}">${actions}</div>
        ${panel}
      </div>`;
  };

  const portsPage = (s, n) => {
    const ports = state.ports;
    const head = pageHead('ports');
    if (!ports) return html`${head}${pageNotices('ports')}${skeletonGroup(3)}`;
    if (ports.available === false) {
      return html`${head}${pageNotices('ports')}<div class="tc-group"><div class="tc-empty tc-empty--compact"><span class="tc-empty-title">${t('Publishing isn’t available in this image')}</span><span class="tc-empty-desc">${t('It has no {cloudflared}, so a port can’t get a public address from here.', { cloudflared: 'cloudflared' })}</span></div></div>`;
    }
    const rows = M.portRows(ports, ui, n);
    return html`
      ${head}
      ${pageNotices('ports')}
      ${section('pl-title', t('Listening in this container'), html`<div class="tc-group">
        ${rows.length ? html`<div class="tc-list">${rows.map(portRow)}</div>`
          : html`<div class="tc-empty tc-empty--compact">${emptyIcon('ethernet-port')}<span class="tc-empty-title">${t('Nothing is listening yet')}</span><span class="tc-empty-desc">${t('Start a dev server in a {product} terminal and it shows up here within a few seconds.', { product: 'T3 Code' })}</span></div>`}
        <div class="tc-card-foot">${icon('info', 'tc-icon--sm')}<span>${t('A published address is public: anyone who has it can open that port. Stop it when you’re done.')}</span></div>
      </div>`)}`;
  };

  const publishPort = async (port) => {
    const row = M.portRows(state.ports, ui, now()).find((p) => p.port === port);
    if (row && row.db) {
      const ok = await Kit.confirm({
        title: t('Publish port {port}?', { port }),
        body: t('{process} looks like a database. Publishing gives it a public URL that anyone holding it can reach.', { process: row.process ? row.process : t('Port {port}', { port }) }),
        consequences: [
          { icon: 'globe', text: t('Public: a random {domain} address', { domain: 'trycloudflare.com' }) },
          { icon: 'triangle-alert', text: t('Nothing in front of it checks who is connecting') },
          { icon: 'circle-stop', text: t('Stops when you press Stop or the container restarts') },
        ],
        confirm: t('Publish anyway'),
      });
      if (!ok) return;
    }
    portsBusy.add(port);
    render();
    const res = await api('/ports/expose', { body: { port } });
    portsBusy.delete(port);
    if (!res.ok) Kit.toast(t('Could not publish port {port}', { port }), { tone: 'danger', detail: res.error });
    await loadPorts();
  };

  const stopPort = async (port) => {
    expandedPorts.delete(port);
    const res = await api('/ports/unexpose', { body: { port } });
    if (!res.ok && res.status !== 404) Kit.toast(t('Could not stop port {port}', { port }), { tone: 'danger', detail: res.error });
    else Kit.toast(t('Stopped publishing port {port}', { port }), { tone: 'info' });
    await loadPorts();
  };

  // --------------------------------------------------------------- server --
  const kindBadge = (kind) => kind === 'durable' ? html`<span class="tc-badge tc-badge--ok">${tc('status', 'Durable')}</span>`
    : kind === 'anonymous' ? html`<span class="tc-badge tc-badge--warn">${tc('status', 'Anonymous')}</span>`
      : kind === 'none' ? html`<span class="tc-badge tc-badge--warn">${tc('status', 'Not mounted')}</span>` : '';
  const kindText = (kind, name) => kind === 'durable' ? (name ? html`${th('Volume {name}', { name: html`<span class="tc-nowrap">${name}</span>` })}` : t('Kept when the container is recreated'))
    : kind === 'anonymous' ? t('Anonymous volume · a recreated container starts without it')
      : kind === 'none' ? t('Inside the container · lost when it is removed') : null;

  // ------------------------------------------------------------- setup key --
  // The key itself is fetched only when someone asks to see it, never with
  // /status: status is polled, and copied whole into diagnostics.
  const keyView = { value: null };
  const KEY_STATES = {
    env: { text: html`${th('Set with {code} in the container’s settings.', { code: html`<code>T3_SETUP_KEY</code>` })}` },
    volume: { text: t('Made on the first start and kept on the volume, so it stays the same across restarts.') },
    boot: { text: html`${th('Made at this start because the volume couldn’t keep one, so it changes on every start. Set {code} to keep one.', { code: html`<code>T3_SETUP_KEY</code>` })}`, badge: t('Changes on restart'), tone: 'warn' },
  };
  const keyRow = (source, shortKey) => {
    const view = KEY_STATES[source] || KEY_STATES.env;
    return html`<div class="tc-row tc-row--compact" data-key="setup-key">
      <span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('key-round')}</span>
      <div class="tc-row-main"><div class="tc-row-title"><span class="tc-row-name">${t('Setup key')}</span>${view.badge ? html`<span class="tc-badge tc-badge--${view.tone}">${view.badge}</span>` : ''}</div>
        <span class="tc-status tc-status--prose">${view.text}</span>
        ${shortKey ? html`<span class="tc-status tc-status--warn">${t('This setup key has fewer than {count} characters. Use a longer key before exposing this console.', { count: displayNumber(16) })}</span>` : ''}
        ${keyView.value ? html`<div class="tc-key-field">${copyField(keyView.value, { label: tc('button', 'Copy'), wrap: true })}</div>` : ''}
      </div>
      <div class="tc-row-actions tc-row-actions--wrap">
        ${keyView.value
          ? html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="key.hide" data-key="key-toggle">${icon('eye-off')}${tc('button', 'Hide')}</button>`
          : html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="key.show" data-key="key-toggle">${icon('eye')}${tc('button', 'Show')}</button>`}
        ${source === 'env' ? '' : html`<button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" aria-label="${t('More for the setup key')}" aria-haspopup="menu" aria-expanded="${String(Kit.menuOpenFor('menu-key'))}" data-cmd="key.menu" data-key="menu-key">${icon('ellipsis')}</button>`}
      </div>
    </div>`;
  };

  /** A volume row: what lives there, and whether a recreated container keeps it. */
  const volumeRow = ({ key, name, path, kind, volume, holds, extra }) => html`
    <div class="tc-row tc-row--compact" data-key="volume-${key}">
      <span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('folder')}</span>
      <div class="tc-row-main"><div class="tc-row-title"><span class="tc-row-name">${name}</span><code class="tc-row-path">${path || '—'}</code>${kindBadge(kind)}</div>
        <span class="tc-status"><span class="tc-status-text">${joinParts([holds, kindText(kind, volume && kind === 'durable' ? volume : null), extra])}</span></span></div>
    </div>`;

  // A shell command shown whole, wrapped rather than cut, with its own Copy.
  const commandBlock = (text, label) => html`<div class="tc-cmd"><pre class="tc-cmd-text">${text}</pre>${copyButton(text, label || t('Copy command'), { iconOnly: true, size: 'tc-btn--sm' })}</div>`;

  /**
   * How to move a folder off an anonymous volume, with this container's own
   * volume hash in the command. Nothing here runs anything: these commands are
   * for the host, where the console cannot reach.
   */
  const openVolumeFix = (which, trigger) => {
    const paths = (state.status && state.status.paths) || {};
    const home = which === 'home';
    const kind = home ? paths.volumeKind : paths.stateKind;
    const where = home ? paths.volume || '/home/t3' : paths.state || '/home/t3/.t3';
    const hash = (home ? paths.volumeName : paths.stateVolumeName) || '<volume>';
    const named = home ? 't3-home' : 't3-state';
    const what = home ? t('agents, toolchains, caches and shell history') : t('conversations, sign-ins and settings');
    const layer = Kit.open({
      kind: 'center', returnTo: trigger, focus: '[data-fix-close]',
      panel: { class: 'tc-dialog tc-volume-fix', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'volume-fix-title', 'aria-describedby': 'volume-fix-desc' },
      render: () => html`<div class="tc-dialog-body">
        <h2 class="tc-dialog-title" id="volume-fix-title">${kind === 'none' ? t('Mount a volume at {where}', { where }) : t('Move {where} to a named volume', { where })}</h2>
        <p class="tc-dialog-desc" id="volume-fix-desc">${kind === 'none'
          ? html`${t('{where} is inside the container, so removing the container removes its {what}. Mount a named volume or a host folder there the next time you create it.', { where, what })}`
          : html`${t('{where} is on an anonymous volume. A restart keeps it, but a recreated container starts with a new, empty one and leaves its {what} behind. Copy it to a named volume, then mount that.', { where, what })}`}</p>
        ${kind === 'none' ? commandBlock('-v ' + named + ':' + where, t('Copy volume option')) : html`
          <ol class="tc-fix-steps">
            <li><span>${t('On the host, stop the container and make the named volume.')}</span>${commandBlock('docker stop t3code\ndocker volume create ' + named, t('Copy commands'))}</li>
            <li><span>${t('Copy this container’s volume into it. It runs in the image you already have.')}</span>${commandBlock('docker run --rm --entrypoint sh -v ' + hash + ':/from -v ' + named + ':/to dizys/t3code-docker -c \'cp -a /from/. /to/\'', t('Copy command'))}</li>
            <li><span>${th('Recreate the container with {code}, or in {compose}, {code2} under {code3}.', { code: html`<code>-v ${named}:${where}</code>`, code2: html`<code>- ${named}:${where}</code>`, code3: html`<code>volumes:</code>`, compose: 'Compose' })}</span></li>
          </ol>`}
        <p class="tc-hint">${th('Use your container’s name if it isn’t {code}.', { code: html`<code>t3code</code>` })} ${learnMore('configuration.md')}</p>
      </div><div class="tc-dialog-foot"><button class="tc-btn tc-btn--primary" type="button" data-fix-close>${tc('button', 'Done')}</button></div>`,
    });
    layer.panel.addEventListener('click', (e) => { if (e.target.closest('[data-fix-close]')) layer.close('done'); });
  };

  const serverPage = (s, n) => {
    const server = s.server || {};
    const image = s.image || {};
    const paths = s.paths || {};
    const t3 = s.t3 || {};
    const legacy = s.legacyEnv || [];
    const legacyVars = legacy.filter((name) => name !== 'PATH');
    const variables = codeList(legacyVars);
    const oldPath = th('the old {path}', { path: html`<code>PATH</code>` });
    const settings = !legacy.includes('PATH') ? variables : !legacyVars.length ? oldPath
      : th('{variables} and {path}', { variables, path: oldPath });
    const warnings = M.serverWarnings(s);
    const readout = (label, value, mono) => html`<div class="${cx('tc-readout', mono && 'tc-readout--wide')}"><span class="tc-readout-label">${label}</span><span class="${cx('tc-readout-value', mono && 'tc-mono tc-mono--body')}">${value}</span></div>`;
    const lost = warnings.filter((w) => w === 'home' || w === 'state');
    return html`
      ${pageHead('server', { actions: html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="diagnostics">${icon('copy')}<span data-label>${t('Copy diagnostics')}</span></button>` })}
      ${pageNotices('server')}
      ${lost.length ? notice('danger', 'triangle-alert', lost.includes('home') ? t('Recreating this container would lose its home folder') : t('Recreating this container would lose {product}’s state', { product: 'T3 Code' }),
        lost.includes('home') ? t('Agents, toolchains and caches live in it. A restart keeps them; a recreated container starts without them.')
          : t('Conversations, sign-ins and settings live in it. A restart keeps them; a recreated container starts without them.'),
        html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="volume.fix" data-id="${lost[0]}">${t('How to fix')}</button>`) : ''}
      ${legacy.length ? notice('warn', 'triangle-alert', t('Settings left over from an older image'),
        html`${th('This container’s environment still has {settings}, from an image that shipped its own {go}, {rust}, {bun} and {deno}. Nothing this image starts uses them. Remove them from the container’s settings so {code} stops seeing them too.', { settings, code: html`<code>docker exec</code>`, go: 'Go', rust: 'Rust', bun: 'Bun', deno: 'Deno' })}`) : ''}
      ${section('srv-t3', 'T3 Code', html`<div class="tc-group"><div class="tc-readouts tc-readouts--server">
        ${readout(t('Status'), server.ok ? html`${dot('ok')}${tc('status', 'Running')}` : html`${dot('danger')}${tc('status', 'Not answering')}`)}
        ${Number.isFinite(server.uptimeSeconds) ? readout(t('Up for'), M.duration(server.uptimeSeconds)) : ''}
        ${readout(t('Version'), server.version || '—', true)}
        ${readout(t('Image'), html`<span class="tc-truncate" title="${M.imageLabel(image).full || ''}">${M.imageLabel(image).text || tc('status', 'unversioned')}</span>`, true)}
      </div></div>`, { actions: t3.pid ? html`<button class="tc-btn tc-btn--xs" type="button" data-cmd="t3.restart"${M.runtimeView(s)?.busy ? raw(' disabled') : ''}>${icon('refresh-cw')}${tc('button', 'Restart')}</button>` : null })}
      ${section('srv-volumes', t('Volumes'), html`<div class="tc-group"><div class="tc-list">
        ${volumeRow({ key: 'home', name: t('Home'), path: paths.volume, kind: paths.volumeKind, volume: paths.volumeName, holds: t('Agents, toolchains and caches'),
          extra: Number.isFinite(paths.volumeBytes) ? M.formatBytes(paths.volumeBytes) : null })}
        ${volumeRow({ key: 'state', name: t('{brand} state', { brand: 'T3' }), path: paths.state, kind: paths.stateKind, volume: paths.stateVolumeName, holds: t('Conversations, sign-ins and settings') })}
        ${volumeRow({ key: 'workspace', name: t('Workspace'), path: paths.workspace, kind: paths.workspaceKind, volume: paths.workspaceVolumeName,
          holds: Number.isFinite(paths.workspaceProjects) ? ungrouped(paths.workspaceProjects, tn(paths.workspaceProjects, '{count} project', '{count} projects')) : t('Your projects') })}
      </div></div>`)}
      ${section('srv-network', t('Network'), html`<div class="tc-group"><dl class="tc-kv">
        ${t3.bind ? html`<dt>T3 Code</dt><dd><span class="tc-mono tc-mono--body">${t3.bind}</span><span class="tc-kv-aside">${/^(127\.|localhost|\[?::1)/.test(t3.bind) ? t('loopback, behind your proxy') : t('every interface in the container')}</span></dd>` : ''}
        <dt>${t('Setup console')}</dt><dd><span class="tc-mono tc-mono--body">${BASE || '/'}</span><span class="tc-kv-aside">${BASE ? t('on the same hostname · port {port}', { port: s.setupPort || 3774 }) : t('port {port}', { port: s.setupPort || 3774 })}</span></dd>
        ${s.singlePort ? html`<dt>${t('One port')}</dt><dd><span class="tc-mono tc-mono--body">${s.singlePort.port}</span><span class="tc-kv-aside">${t('{product} at /, this console at {prefix}', { prefix: s.singlePort.prefix, product: 'T3 Code' })}</span></dd>` : ''}
        ${s.platform ? html`<dt>${t('Platform')}</dt><dd><span class="tc-mono tc-mono--body">${s.platform}</span></dd>` : ''}
      </dl></div>`)}
      ${s.browser ? section('srv-browser', t('Agent browser'), html`<div class="tc-group"><dl class="tc-kv">
        <dt>${t('Headless {chromium}', { chromium: 'Chromium' })}</dt><dd>${s.browser.chromium ? html`${dot('ok')}${tc('status', 'Ready')}` : html`${dot('warn')}${tc('status', 'Missing')}`}</dd>
        ${s.browser.playwrightMcp ? html`<dt>Playwright MCP</dt><dd><span class="tc-mono tc-mono--body">${s.browser.playwrightMcp}</span></dd>` : ''}
        ${s.browser.devtoolsMcp ? html`<dt>Chrome DevTools MCP</dt><dd><span class="tc-mono tc-mono--body">${s.browser.devtoolsMcp}</span></dd>` : ''}
      </dl><div class="tc-card-foot">${icon('info', 'tc-icon--sm')}<span>${t('{claudeCode}, {codex} and {agent} are set up to use these.', { claudeCode: 'Claude Code', codex: 'Codex', agent: 'OpenCode' })}</span></div></div>`) : ''}
      ${section('srv-console', t('This console'), html`<div class="tc-group"><div class="tc-list">
        ${languageRow()}
        ${s.setupKeySource ? keyRow(s.setupKeySource, s.setupKeyShort) : ''}
        ${viaT3(s)
          ? html`<div class="tc-row tc-row--compact"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('shield-check')}</span><div class="tc-row-main"><span class="tc-row-name">${t('Signed in through {product}', { product: 'T3 Code' })}</span><span class="tc-status tc-status--prose">${t('This browser is paired with {product}, which already gives it a terminal here, so the console didn’t ask for the key. Revoking it under Access ends both.', { product: 'T3 Code' })}</span></div></div>`
          : html`<div class="tc-row tc-row--compact"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('lock')}</span><div class="tc-row-main"><span class="tc-row-name">${t('Lock this browser')}</span><span class="tc-status">${t('Ends this browser’s session here. Coming back takes the setup key.')}</span></div><div class="tc-row-actions tc-row-actions--wrap"><button class="tc-btn tc-btn--sm" type="button" data-cmd="lock">${tc('button', 'Lock')}</button></div></div>`}
        <div class="tc-row tc-row--compact"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('circle-stop')}</span><div class="tc-row-main"><span class="tc-row-name">${t('Turn the console off')}</span><span class="tc-status tc-status--prose">${th('Set {code} once you’re set up. Pairing then takes {code2} in a shell.', { code: html`<code>T3_SETUP_ENABLED=0</code>`, code2: html`<code class="tc-nowrap">t3-pair</code>` })}</span></div><div class="tc-row-actions tc-row-actions--wrap">${copyButton('T3_SETUP_ENABLED=0', t('Copy setting'), { ghost: false, size: 'tc-btn--sm' })}</div></div>
      </div></div>`)}`;
  };

  // -------------------------------------------------------------- storage --
  const storagePage = () => html`
    ${pageHead('storage', { actions: storageUI.actions() })}
    ${pageNotices('storage')}
    ${storageUI.content()}`;

  // -------------------------------------------------------------- updates --
  /** T3 Code's own release: its channel, where it stands, and the one thing to do. */
  const runtimeCard = (s) => {
    const view = M.runtimeView(s);
    if (!view) return '';
    const checking = ui.runtimeChecking || view.checking;
    const submitting = Boolean(ui.runtimeSubmitting);
    const busy = view.busy || checking || submitting;
    const channelName = view.channel === 'nightly' ? tc('status', 'Nightly') : tc('status', 'Stable');
    const targetVersion = view.versionTo;
    const state = view.busy ? view.phaseText : submitting ? t('Starting update') : checking ? t('Checking for updates') : view.integrationUpdate ? t('Container integration update available') : view.available ? t('{channelName} update available', { channelName })
      : view.checkError ? t('Couldn’t check for updates') : view.checkWarning ? (view.checkWarningKind === 'feed-behind' ? t('Compatible build delayed') : t('Update check incomplete'))
      : view.integrationMissing ? t('Check for a container integration update') : view.verified ? t('Up to date') : t('Not checked yet');
    return html`<div class="tc-group tc-runtime" data-key="runtime">
      <div class="tc-row tc-runtime-row">
        <span class="tc-row-lead tc-mark tc-runtime-mark" aria-hidden="true"></span>
        <div class="tc-row-main" role="status" aria-live="polite">
          <div class="tc-row-title"><span class="tc-row-name">T3 Code</span><span class="tc-version">${view.version || t('unknown version')}${targetVersion ? html` <span class="tc-version-arrow" aria-label="${tc('version', 'to')}">→</span> ${targetVersion}` : ''}</span>${busy ? html`<span class="tc-badge tc-badge--info"><span class="tc-spinner" aria-hidden="true"></span>${view.busy || submitting ? tc('status', 'Updating') : tc('status', 'Checking')}</span>` : ''}</div>
          <span class="tc-status">${view.available || view.busy ? '' : (view.checkError || view.checkWarning) ? dot('warn') : ''}<span class="tc-status-text">${view.checkedAt && !busy ? th('{state} · checked {time}', { state: html`<span>${state}</span>`, time: M.relTime(view.checkedAt, now()) }) : html`<span>${state}</span>`}</span></span>
        </div>
        <div class="tc-row-actions tc-row-actions--wrap">${view.available || view.error ? html`<button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="t3.update" data-channel="${view.error ? view.operation.channel : view.channel}"${busy || !view.supported || !view.latest ? raw(' disabled') : ''}>${view.error ? t('Retry update') : t('Update and restart')}</button>` : ''}</div>
      </div>
      <div class="tc-row tc-row--compact tc-runtime-channel">
        <div class="tc-row-main"><span class="tc-row-name">${t('Release channel')}</span><span class="tc-status">${view.channel === 'nightly' ? t('New features first. Nightly builds can be less reliable.') : t('Published releases, for everyday work.')}</span></div>
        <div class="tc-row-actions tc-runtime-channel-actions"><div class="tc-seg" role="group" aria-label="${t('{product} release channel', { product: 'T3 Code' })}">${['stable', 'nightly'].map((channel) => html`<button type="button" data-cmd="t3.channel" data-channel="${channel}" aria-pressed="${view.channel === channel}" ${busy || !view.supported ? 'disabled' : ''}>${channel === 'stable' ? icon('shield-check') : icon('moon')}${channel === 'stable' ? tc('status', 'Stable') : tc('status', 'Nightly')}</button>`)}</div></div>
      </div>
      ${view.error || view.checkError || view.checkWarning ? html`<div class="tc-runtime-notes">
        ${view.error ? notice('danger', 'circle-alert', t('The last {product} update didn’t finish', { product: 'T3 Code' }), view.error) : ''}
        ${view.checkError ? notice('warn', 'globe', t('Couldn’t check for {product} updates', { product: 'T3 Code' }), t('{error} The last known releases are shown.', { error: view.checkError })) : ''}
        ${view.checkWarning ? notice('warn', 'globe', t('Upstream release check'), view.checkWarning) : ''}
      </div>` : ''}
      ${!view.supported || view.separateHistory ? html`<div class="tc-card-foot">${icon('info', 'tc-icon--sm')}<span>${!view.supported
        ? t('Updating in place needs the container’s {product} supervisor. Pull a newer image once to turn it on.', { product: 'T3 Code' })
        : t('An older release shows its own, earlier conversations. Newer ones are kept for when you come back.')}</span></div>` : ''}
    </div>`;
  };

  // Each category's switch, as the Updates page shows it: what it covers, its
  // schedule in a sentence, and a way to change that schedule.
  // In the page's own order: T3 Code, then the agents, then the tools, then skills.
  const AUTO_KINDS = [
    ['t3', 'T3 Code', null],
    ['providers', t('Agents'), 'bot'],
    ['toolchains', t('Toolchains and tools'), 'wrench'],
    ['skills', t('Skills'), 'book-open'],
  ];
  const autoSaving = new Set();
  const autoRow = (auto, [kind, label, glyph]) => {
    const on = Boolean(auto.policy[kind] && auto.policy[kind].enabled);
    const busy = autoSaving.has(kind);
    return html`<div class="tc-row tc-row--compact" data-key="auto-${kind}">
      ${glyph ? html`<span class="tc-tile tc-tile--icon" aria-hidden="true">${icon(glyph)}</span>` : html`<span class="tc-row-lead tc-mark tc-runtime-mark" aria-hidden="true"></span>`}
      <div class="tc-row-main"><span class="tc-row-name" id="auto-${kind}-name">${label}</span><span class="tc-status" id="auto-${kind}-desc">${on && auto.lastChecked[kind] ? t('{schedule} {lastChecked}', { schedule: auto.schedule[kind], lastChecked: auto.lastChecked[kind] }) : auto.schedule[kind]}</span></div>
      <div class="tc-row-actions">
        ${on ? html`<button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-cmd="auto.schedule" data-id="${kind}" data-key="auto-schedule-${kind}" aria-label="${t('Change the {label} schedule', { label })}">${tc('button', 'Schedule')}</button>` : ''}
        <label class="tc-switch-hit" for="auto-toggle-${kind}"><button class="tc-switch" id="auto-toggle-${kind}" type="button" role="switch" aria-checked="${String(on)}" aria-labelledby="auto-${kind}-name" aria-describedby="auto-${kind}-desc" data-cmd="auto.toggle" data-id="${kind}" data-key="auto-toggle-${kind}"${busy ? raw(' disabled aria-busy="true"') : ''}></button></label>
      </div>
    </div>`;
  };

  const updatesPage = (s, n) => {
    const view = M.updatesView(s, ui, n);
    const auto = M.autoUpdateView(s, n);
    const check = M.updateCheckView(s, null, ui.updatePosting || ui.updateAwaiting);
    const checking = check.checking || ui.runtimeChecking;
    const failures = !checking ? check.failures : [];
    const lastChecked = s.updates && s.updates.checkedAt ? M.relTime(s.updates.checkedAt, n) : null;
    const idleCheckLabel = html`${icon('refresh-cw')}${t('Check for updates')}`;
    const headActions = html`
      <button class="tc-btn tc-btn--sm tc-update-check tc-update-check--label" type="button" data-cmd="updates.check" data-key="updates-check" aria-label="${checking ? t('Checking for updates') : t('Check for updates')}"${check.checking && !check.manual ? html` title="${t('Checking in the background. Press to check again now.')}"` : ''} aria-disabled="${String(Boolean(check.manual || ui.runtimeChecking))}"><span class="tc-update-check-size" aria-hidden="true">${idleCheckLabel}</span><span class="tc-update-check-content" aria-hidden="true">${checking ? html`<span class="tc-spinner"></span>${t('Checking…')}` : idleCheckLabel}</span></button>
      ${view.due.length ? html`<button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="updates.all" data-key="updates-all">${icon('circle-arrow-up')}${t('Update all · {count}', { count: displayNumber(view.due.length) })}</button>` : ''}`;
    return html`
      ${pageHead('updates', { actions: headActions })}
      ${pageNotices('updates')}
      ${failures.length ? notice('warn', 'globe', ungrouped(failures.length, tn(failures.length, '{count} source couldn’t be checked', '{count} sources couldn’t be checked')),
        t('Their last known releases are shown below.'), html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="updates.failures" data-key="updates-failures">${t('Details')}</button>`) : ''}
      <section class="tc-section" aria-label="T3 Code" data-key="up-t3">${runtimeCard(s) || html`<div class="tc-group"><div class="tc-empty tc-empty--compact"><span class="tc-empty-desc">${t('This {product} doesn’t report its release, so it updates with the image.', { product: 'T3 Code' })}</span></div></div>`}</section>
      ${section('up-available', t('Agents and tools'), html`<div class="tc-group">
        ${view.available.length || view.held.length ? html`<div class="tc-list">${view.available.map((row) => resourceRow(row))}${view.held.map((row) => resourceRow(Object.assign({}, row, { action: null, status: { dot: null, text: row.held.text } })))}</div>`
          : html`<div class="tc-empty tc-empty--compact" role="status">${emptyIcon('circle-check')}<span class="tc-empty-title">${view.upgrades.length ? t('No regular updates available') : t('Everything is up to date')}</span><span class="tc-empty-desc">${checking ? t('Checking for newer releases…') : lastChecked ? t('Checked {lastChecked}.', { lastChecked }) : t('Agents, toolchains, added tools and source control CLIs.')}</span></div>`}
      </div>`, { actions: view.available.length && lastChecked && !checking ? muted(t('Checked {lastChecked}', { lastChecked })) : null })}
      ${view.upgrades.length ? section('up-major', t('Major upgrades'), html`<div class="tc-group"><div class="tc-list">${view.upgrades.map(row => resourceRow(row))}</div><div class="tc-card-foot">${icon('info', 'tc-icon--sm')}<span>${t('Review data migrations separately. Update all and automatic updates keep the selected major version.')}</span></div></div>`) : ''}
      ${section('up-auto', t('Automatic updates'), html`<div class="tc-group">
        <div class="tc-list">${AUTO_KINDS.map((k) => autoRow(auto, k))}</div>
        <div class="tc-card-foot">${icon(auto.busy ? 'loader-circle' : 'clock', 'tc-icon--sm')}<span>${auto.busy ? html`${t('{status}.', { status: auto.busy })} ` : ''}${t('Installs wait until nothing has used this server for a while. {activity}.', { activity: auto.lastActivityText })}${auto.lastResult ? html` ${t('Last time: {result}.', { result: auto.lastResult })}` : ''}</span></div>
      </div>`)}`;
  };

  // ----------------------------------------------------------------- more --
  const THEMES = [['light', tc('theme', 'Light')], ['system', tc('theme', 'System')], ['dark', tc('theme', 'Dark')]];
  // T3 Code's language list, in the same order, each named in its own language.
  // The choice is T3's own setting, so T3 follows a change made here and Setup
  // follows one made in T3. An unknown saved value shows as the system default, as in T3.
  const languageSelect = (cls) => {
    const saved = T3I18n.language();
    const value = T3I18n.LOCALES.includes(saved) ? saved : T3I18n.SYSTEM;
    return html`<select class="${cx('tc-select tc-select--sm', cls)}" data-console-language data-key="console-language-${cls || 'row'}" aria-label="${t('Language')}">
      <option value="${T3I18n.SYSTEM}"${value === T3I18n.SYSTEM ? raw(' selected') : ''}>${t('System default')}</option>
      ${T3I18n.LOCALES.map((locale) => html`<option value="${locale}" lang="${locale}"${value === locale ? raw(' selected') : ''}>${T3I18n.NAMES[locale]}</option>`)}
    </select>`;
  };
  const languageRow = () => html`<div class="tc-row tc-row--compact" data-key="console-language-row"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('languages')}</span><div class="tc-row-main"><span class="tc-row-name">${t('Language')}</span><span class="tc-status">${t('Shared with T3 Code in this browser.')}</span></div><div class="tc-row-actions tc-row-actions--wrap">${languageSelect()}</div></div>`;
  const themeSeg = (cls) => html`<div class="${cx('tc-seg', cls)}" role="group" aria-label="${t('Theme')}">${THEMES.map(([mode, label]) => html`<button type="button" aria-pressed="${String(themeMode() === mode)}" data-cmd="theme" data-mode="${mode}">${label}</button>`)}</div>`;
  /** The phone's More: every page the tab bar has no room for, in the sidebar's groups. */
  const morePage = (s, n) => {
    const badges = M.navBadges(s, state.ports, ui);
    const said = M.summaries(s, state.ports, ui, n);
    const groups = T3Routes.grouped()
      .map((group) => ({ ...group, pages: group.pages.filter((page) => T3Routes.tabOf(page.route) === 'more') }))
      .filter((group) => group.pages.length);
    const aside = (route) => {
      const b = badges[route];
      if (b && b.tone === 'warn') return html`<span class="tc-badge tc-badge--warn">${ungrouped(b.count, tn(b.count, 'Needs you', '{count} need you'))}</span>`;
      return html`<span class="tc-linkrow-aside tc-truncate">${(said[route] || {}).text || ''}</span>`;
    };
    return html`
      ${pageHead('more')}
      ${groups.map((group) => section('more-' + group.id, group.label || t('Pages'), html`<div class="tc-group">${group.pages.map((page) => html`
        <a class="tc-linkrow" href="#${page.route}">${icon(page.icon)}<span class="tc-linkrow-label">${page.title}</span>${aside(page.route)}${icon('chevron-right')}</a>`)}</div>`))}
      ${section('pm-app', t('Appearance'), html`<div class="tc-group"><div class="tc-linkrow">${t('Theme')}${EMBED ? html`<span class="tc-linkrow-aside">${t('Follows {product}', { product: 'T3 Code' })}</span>` : themeSeg()}</div><div class="tc-linkrow">${t('Language')}<span class="tc-spacer"></span>${languageSelect('tc-language-more')}</div></div>`)}
      ${section('pm-srv', t('This browser'), html`<div class="tc-group">
        ${EMBED
          ? html`<a class="tc-linkrow" href="${BASE + '/' + location.hash}" target="_blank" rel="noopener" data-open-tab>${icon('layout-dashboard')}<span class="tc-linkrow-label">${t('Open in a new tab')}</span><span class="tc-spacer"></span>${icon('external-link')}</a>`
          : html`<a class="tc-linkrow" href="${t3Url()}" target="_blank" rel="noopener">${icon('layout-dashboard')}<span class="tc-linkrow-label">${t('Open {product}', { product: 'T3 Code' })}</span><span class="tc-spacer"></span>${icon('external-link')}</a>`}
        ${viaT3(s) ? '' : html`<button class="tc-linkrow" type="button" data-cmd="lock">${icon('lock')}<span class="tc-linkrow-label">${t('Lock this browser')}</span></button>`}
      </div>`)}`;
  };

  // -------------------------------------------------------------- context --
  // Metadata is polled; the editor loads instruction text on demand.
  const contextEditor = { loading: false, layer: null, content: '', saving: false, error: null, provider: null, revision: null, path: '', readError: false };
  const contextSwitching = new Set();
  const instructionsPreview = { signature: null, content: '', error: null, loading: false, generation: 0 };
  const loadInstructionsPreview = async (force = false) => {
    const file = state.status?.context?.agentsMd;
    if (file?.error) { instructionsPreview.generation++; instructionsPreview.loading = false; instructionsPreview.content = ''; instructionsPreview.error = file.error; instructionsPreview.signature = null; return; }
    if (!file?.present) { instructionsPreview.generation++; instructionsPreview.loading = false; instructionsPreview.content = ''; instructionsPreview.error = null; instructionsPreview.signature = null; return; }
    const signature = file.revision || String(file.bytes) + ':' + String(file.modifiedAt || '');
    if (!force && (instructionsPreview.loading || instructionsPreview.signature === signature)) return;
    const generation = ++instructionsPreview.generation;
    instructionsPreview.loading = true; instructionsPreview.error = null; instructionsPreview.signature = signature;
    render();
    const response = await api('/context/agents-md');
    if (generation !== instructionsPreview.generation) return;
    instructionsPreview.loading = false;
    if (response.ok) instructionsPreview.content = response.data.content || '';
    else instructionsPreview.error = response.error;
    render();
  };
  /**
   * What one agent reads at the start of a session, and the choice of it:
   * the shared AGENTS.md, a file of its own, or nothing. Each choice says
   * itself, so the row needs no explaining.
   */
  const contextProviderRow = (row) => {
    const busy = contextSwitching.has(row.id);
    const shared = M.contextView(state.status).present;
    const options = [
      ['shared', tc('status', 'Shared'), !shared && row.mode !== 'shared'],
      ['separate', t('Own file'), false],
      ['none', t('Nothing'), false],
    ];
    return html`
    <div class="tc-reads-row tc-context-provider" data-key="row-${row.key}">
      ${tile(row)}
      <div class="tc-row-main">
        <div class="tc-row-title"><span class="tc-row-name">${row.name}</span>${badge(row.badge)}</div>
        ${row.error ? statusLine(row.status) : html`<span class="tc-reads-path">${row.mode === 'shared' ? icon('link') : ''}<code title="${row.path || ''}">${T3SkillModel.displayPath(row.path, state.status?.paths?.volume) || row.ownFile}</code>${row.mode === 'shared' ? html`<span>${t('→ shared')}</span>` : ''}${row.mode === 'separate' && typeof row.bytes === 'number' ? html`<span>${M.formatBytes(row.bytes)}</span>` : ''}${row.mode === 'separate' ? html`<button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-cmd="context.provider.edit" data-id="${row.id}" aria-label="${t('Edit {name}’s {file}', { name: row.name, file: row.ownFile })}"${busy ? raw(' disabled') : ''}>${tc('button', 'Edit')}</button>` : ''}</span>`}
      </div>
      <div class="tc-seg" role="group" aria-label="${t('What {name} reads', { name: row.name })}">${options.map(([mode, label, off]) => html`<button type="button" data-key="instruction-mode-${row.id}-${mode}" data-cmd="context.provider.mode" data-id="${row.id}" data-mode="${mode}" aria-pressed="${String((row.mode || 'none') === mode)}" aria-label="${mode === 'separate' ? t('Own {file}', { file: row.ownFile }) : label}" title="${off ? t('Write the shared {file} first', { file: 'AGENTS.md' }) : mode === 'separate' ? t('Use {file}', { file: row.ownFile }) : label}"${busy || row.error || off ? raw(' disabled') : ''}>${label}</button>`)}</div>
    </div>`;
  };

  const CONTEXT_TABS = [['instructions', t('Instructions')], ['skills', t('Skills')], ['plugins', t('Plugins')]];
  /** Instructions, skills and plugins share a page, each at its own address. */
  const instructionsPage = (s) => {
    const tab = state.contextTab;
    const rows = M.contextProviderRows(s);
    const view = M.contextView(s);
    const previewLines = instructionsPreview.content.split('\n', 19);
    const panel = tab === 'skills'
      ? skillsUI.content()
      : tab === 'plugins' ? pluginsUI.content()
      : html`
        ${view.error ? notice('danger', 'circle-alert', t('Couldn’t read the instructions'), view.error) : ''}
        <div class="tc-ins-grid"><section class="tc-ins-section"><div class="tc-ins-section-head"><h2 class="tc-insp-label">${t('Shared instructions')}</h2><span class="tc-hint">${M.contextAgentsMdRow(s).readers.length ? t('Read by {list}', { list: listOf(M.contextAgentsMdRow(s).readers) }) : t('No agents set to Shared')}</span></div><div class="tc-group">
          ${view.error && !view.present ? html`<div class="tc-empty tc-ins-empty" role="status">${emptyIcon('triangle-alert')}<span class="tc-empty-title">${t('Shared instructions unavailable')}</span><span class="tc-empty-desc">${t('Read the file before making changes. Refresh to try again.')}</span><button class="tc-btn tc-btn--sm" type="button" data-cmd="refresh">${icon('refresh-cw')}${t('Try again')}</button></div>` : view.present ? html`<div class="tc-doc-head"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon('file-text')}</span><div class="tc-row-main"><strong>AGENTS.md</strong><span class="tc-hint" title="${M.absTime(s.context?.agentsMd?.modifiedAt)}">${s.context?.agentsMd?.modifiedAt ? t('{size} · saved {time}', { size: M.formatBytes(view.bytes), time: M.relTime(s.context.agentsMd.modifiedAt, now()) }) : M.formatBytes(view.bytes)}</span></div>${!view.error ? html`<button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-cmd="context.menu" aria-label="${t('Shared instructions actions')}">${icon('ellipsis')}</button><button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="context.edit">${icon('pencil')}${tc('button', 'Edit')}</button>` : html`<span class="tc-badge tc-badge--warn">${tc('status', 'Unavailable')}</span>`}</div>
            <div class="tc-doc-preview" data-preview-state="${instructionsPreview.loading ? 'loading' : instructionsPreview.error ? 'error' : 'content'}">${instructionsPreview.loading ? html`<p class="tc-hint" role="status">${t('Reading shared instructions…')}</p>` : instructionsPreview.error ? notice('warn', 'triangle-alert', t('Preview unavailable'), instructionsPreview.error, html`<button class="tc-btn tc-btn--sm" type="button" data-cmd="context.preview.retry">${t('Retry preview')}</button>`) : T3SkillInspector.code(previewLines.slice(0, 18).join('\n'), t('Shared {file} preview', { file: 'AGENTS.md' }))}</div>
            <div class="tc-card-foot tc-doc-foot"><code>${T3SkillModel.displayPath(s.context?.agentsMd?.path || '', s.paths?.volume)}</code><span>${previewLines.length > 18 && !instructionsPreview.loading && !instructionsPreview.error ? t('First {count} lines · On the state volume', { count: displayNumber(18) }) : t('On the state volume')}</span></div>` : html`<div class="tc-empty tc-ins-empty">${emptyIcon('file-text')}<span class="tc-empty-title">${t('No shared instructions yet')}</span><span class="tc-empty-desc">${t('Write them once and every agent set to Shared reads them.')}</span><button class="tc-btn tc-btn--primary tc-btn--sm" type="button" data-cmd="context.edit">${icon('pencil')}${t('Write {file}', { file: 'AGENTS.md' })}</button></div>`}
        </div></section><section class="tc-ins-section"><div class="tc-ins-section-head"><h2 class="tc-insp-label">${t('What each agent reads')}</h2></div><div class="tc-group">
          ${rows.length ? html`<div class="tc-list">${rows.map(contextProviderRow)}</div>`
            : html`<div class="tc-empty tc-empty--compact"><span class="tc-empty-desc">${t('No agent that reads global instructions is installed.')}</span></div>`}
          <div class="tc-card-foot">${icon('info', 'tc-icon--sm')}<span>${t('Switching away from an own file keeps it as a backup next to it.')}</span></div>
        </div><p class="tc-hint">${t('All eight agents can use shared or separate instructions. {cursor} loads this file through {brand}’s SDK integration. Other native rules and repository instructions still apply.', { cursor: 'Cursor', brand: 'T3' })}</p></section></div><p class="tc-hint tc-ins-session-note">${t('Agents read instructions when a session starts. Start a new one after you save.')}</p>`;
    return html`
      <header class="tc-instructions-phone-head"><a class="tc-btn tc-btn--ghost" href="#more">${icon('chevron-right', 'tc-back-icon')}${t('Setup')}</a><h1>${t('Instructions & skills')}</h1>${EMBED ? html`<button class="tc-btn tc-btn--ghost tc-btn--icon" type="button" data-cmd="embed.close" aria-label="${t('Close setup')}">${icon('x')}</button>` : html`<a class="tc-btn tc-btn--ghost tc-btn--icon" href="${T3Routes.docUrl('context-management.md', s.image?.version)}" target="_blank" rel="noopener" aria-label="${t('Instructions and skills guide')}">${icon('info')}</a>`}</header>
      ${pageHead('instructions')}
      <div class="tc-tabs" role="tablist" aria-label="${t('Instructions and skills')}" data-key="cx-tabs">${CONTEXT_TABS.map(([value, label]) => html`<button class="tc-tab-button" type="button" role="tab" id="cx-tab-${value}" aria-controls="cx-panel" aria-selected="${String(tab === value)}" tabindex="${tab === value ? '0' : '-1'}" data-cmd="context.tab" data-value="${value}">${label}${value === 'skills' && skillsUI.count() ? html` <span class="tc-tab-count">${displayNumber(skillsUI.count())}</span>` : ''}</button>`)}</div>
      ${pageNotices('instructions')}
      <div class="tc-tabpanel" role="tabpanel" id="cx-panel" aria-labelledby="cx-tab-${tab}" data-key="cx-panel-${tab}">${panel}</div>`;
  };

  const downloadMarkdown = (filename, content) => {
    const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const readMarkdownFile = async (file, maxBytes) => {
    if (!/\.md$/i.test(file.name)) throw new Error(t('Choose a Markdown (.md) file.'));
    if (file.size > maxBytes) throw new Error(t('File too large ({limit} KB max).', { limit: displayNumber(maxBytes / 1024) }));
    return file.text();
  };

  const openContextEditor = async (trigger, provider = null) => {
    if (contextEditor.layer) return;
    Object.assign(contextEditor, { content: '', original: '', loading: true, saving: false, error: null, provider, revision: null, path: '', readError: false });
    const providerRow = provider ? M.contextProviderRows(state.status).find(row => row.id === provider) : null;
    const providerName = providerRow?.name || provider;
    const filename = providerRow?.ownFile || 'AGENTS.md';
    const title = provider ? t('{provider}’s {file}', { provider: providerName, file: filename }) : t('Shared {file}', { file: 'AGENTS.md' });
    const readers = M.contextAgentsMdRow(state.status).readers;
    const isDirty = () => !contextEditor.readError && contextEditor.content !== contextEditor.original;
    const beforeUnload = event => { if (contextEditor.saving || isDirty()) { event.preventDefault(); event.returnValue = ''; } };
    const close = async () => {
      if (contextEditor.saving) { Kit.announce(t('Wait for instructions to finish saving before leaving')); return false; }
      if (isDirty()) {
        const confirmed = await Kit.confirm({ title: t('Discard these instruction changes?'), body: t('Your unsaved changes will be lost. You can keep editing and download a copy first.'), confirm: t('Discard draft'), tone: 'danger' });
        if (!confirmed || contextEditor.layer !== layer) return false;
      }
      if (contextEditor.layer !== layer) return false;
      layer.close('cancel'); return true;
    };
    const editor = T3CodeEditor.create({ id: 'cx-input', label: title, describedBy: 'cx-meta', placeholder: provider ? t('# {provider} instructions\n\nWrite guidance only {provider} should follow.', { provider: providerName }) : t('# Instructions\n\nWrite guidance every agent reading this file should follow.') });
    contextEditor.requestClose = close;
    const editorMeta = () => contextEditor.loading ? t('Loading…')
      : t('{size} · {status}', { size: M.formatBytes(new TextEncoder().encode(contextEditor.content).length), status: isDirty() ? t('Unsaved changes') : contextEditor.revision ? tc('status', 'Saved') : t('New file') });
    contextEditor.layer = Kit.open({
      kind: 'center',
      panel: { tag: 'div', class: 'tc-sheet tc-context-sheet ' + (Kit.isPhone() ? 'tc-sheet--bottom' : 'tc-sheet--inset'), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'cx-title' },
      returnTo: trigger,
      backdrop: 'ignore',
      onEscape: () => { if (!editor.escape()) void close(); },
      render: () => html`
        <div class="tc-sheet-head">${provider ? tile({ mark: provider }, 'lg') : html`<span class="tc-tile tc-tile--icon tc-tile--lg" aria-hidden="true">${icon('book-open')}</span>`}<div class="tc-sheet-head-text"><h2 class="tc-sheet-title" id="cx-title">${title}</h2><span class="tc-small tc-muted">${provider ? t('Only {provider} reads this file', { provider: providerName }) : readers.length ? t('Read by {list}', { list: listOf(readers) }) : t('For every agent set to read it')}</span></div><span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-sheet="close" aria-label="${tc('button', 'Close')}"${contextEditor.saving ? raw(' disabled') : ''}>${icon('x')}</button></div>
        <div class="tc-sheet-body">
          ${contextEditor.error ? notice('danger', 'circle-alert', t('Could not load or save instructions'), contextEditor.error) : ''}
          ${provider && contextEditor.path ? html`<span class="tc-hint tc-context-path" title="${contextEditor.path}">${contextEditor.path}</span>` : ''}
          <div class="tc-editor-toolbar"><label class="tc-label" for="cx-input">${filename}</label><div class="tc-editor-tools"><button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-sheet="upload" title="${t('Replace this draft from a Markdown file')}"${contextEditor.loading || contextEditor.saving || contextEditor.readError ? raw(' disabled') : ''}>${icon('upload')}${tc('button', 'Upload')}</button><button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-sheet="download" title="${t('Download, including unsaved edits')}"${contextEditor.loading || contextEditor.saving || contextEditor.readError ? raw(' disabled') : ''}>${icon('download')}${tc('button', 'Download')}</button><button class="tc-btn tc-btn--ghost tc-btn--sm" type="button" data-sheet="copy"${contextEditor.loading || contextEditor.saving || contextEditor.readError ? raw(' disabled') : ''}>${icon('copy')}${tc('button', 'Copy')}</button></div><input id="cx-file" data-key="cx-file" type="file" accept=".md,text/markdown" aria-label="${t('Upload instructions Markdown')}" hidden></div>
          ${editor.markup()}
          <div class="tc-editor-meta"><span id="cx-meta" data-key="cx-meta">${editorMeta()}</span><span>${provider ? t('Saving updates this file wherever it is used. Symlinks stay in place.') : t('Agents with a file of their own keep it.')}<span class="tc-desk-only"> ${t('{shortcut} to save.', { shortcut: 'Ctrl/⌘ S' })}</span></span></div>
        </div>
        <div class="tc-sheet-foot"><button class="tc-btn tc-btn--ghost" type="button" data-sheet="close"${contextEditor.saving ? raw(' disabled') : ''}>${tc('button', 'Cancel')}</button><button class="tc-btn tc-btn--primary" type="button" data-sheet="save"${!isDirty() || contextEditor.loading || contextEditor.saving ? raw(' disabled') : ''}>${contextEditor.saving ? t('Saving…') : tc('button', 'Save')}</button></div>`,
      onRender: layer => editor.sync(layer.panel, { value: contextEditor.content, disabled: contextEditor.loading || contextEditor.saving || contextEditor.readError }),
      focus: '#cx-input',
      onClose: () => { editor.destroy(); window.removeEventListener('beforeunload', beforeUnload); contextEditor.layer = null; contextEditor.requestClose = null; },
    });
    const layer = contextEditor.layer;
    const panel = layer.panel;
    window.addEventListener('beforeunload', beforeUnload);
    const syncEditor = () => {
      editor.sync(panel, { value: contextEditor.content, disabled: contextEditor.loading || contextEditor.saving || contextEditor.readError });
      const meta = panel.querySelector('#cx-meta');
      if (meta) meta.textContent = editorMeta();
      const save = panel.querySelector('[data-sheet="save"]');
      if (save) save.disabled = !isDirty() || contextEditor.loading || contextEditor.saving;
    };
    panel.addEventListener('change', async (e) => {
      if (e.target.id !== 'cx-file' || !e.target.files?.[0]) return;
      const file = e.target.files[0];
      e.target.value = '';
      contextEditor.loading = true;
      contextEditor.error = null;
      layer.render();
      try {
        const content = await readMarkdownFile(file, 64 * 1024);
        if (contextEditor.layer !== layer) return;
        contextEditor.content = content;
      } catch (error) {
        if (contextEditor.layer !== layer) return;
        contextEditor.error = error.message;
      }
      contextEditor.loading = false;
      layer.render();
      const area = panel.querySelector('#cx-input');
      if (area) { area.value = contextEditor.content; area.focus(); }
    });
    panel.addEventListener('input', (e) => {
      if (e.target.id === 'cx-input') { contextEditor.content = e.target.value; syncEditor(); }
    });
    panel.addEventListener('keydown', (e) => {
      if (!e.isComposing && e.target.id === 'cx-input' && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        panel.querySelector('[data-sheet="save"]')?.click();
      }
    });
    panel.addEventListener('click', async (e) => {
      const action = e.target.closest('[data-sheet]');
      if (!action || action.disabled) return;
      const what = action.getAttribute('data-sheet');
      if (what === 'close') await close();
      else if (what === 'upload') panel.querySelector('#cx-file').click();
      else if (what === 'download') downloadMarkdown(filename, contextEditor.content);
      else if (what === 'copy') Kit.copy(contextEditor.content, action, t('{file} copied', { file: filename }));
      else if (what === 'save') {
        if (!isDirty() || contextEditor.loading || contextEditor.saving) return;
        contextEditor.saving = true;
        contextEditor.error = null;
        contextEditor.layer.render();
        const body = { content: contextEditor.content, revision: contextEditor.revision };
        if (provider) body.provider = provider;
        const save = await api('/context/agents-md', { body });
        if (contextEditor.layer !== layer) return;
        contextEditor.saving = false;
        if (!save.ok) { contextEditor.error = save.error; contextEditor.layer.render(); return; }
        contextEditor.layer.close('saved');
        const skipped = (save.data?.reconcile?.skipped || []).filter((target) => !target.preserved);
        const details = skipped.map(item => t('{provider}: {reason}', { provider: item.provider, reason: item.reason }));
        Kit.toast(provider ? t('Saved {provider}’s {file}', { provider: providerName, file: filename }) : t('Saved the shared {file}', { file: 'AGENTS.md' }),
          details.length ? { tone: 'warn', detail: T3I18n.locale === 'en' ? details.join('; ') : T3I18n.list(details) } : undefined);
        loadStatus();
      }
    });
    // Load current content.
    const res = await api('/context/agents-md' + (provider ? '?provider=' + encodeURIComponent(provider) : ''));
    if (contextEditor.layer !== layer) return;
    contextEditor.loading = false;
    if (res.ok) {
      contextEditor.content = res.data.content || '';
      contextEditor.original = contextEditor.content;
      contextEditor.revision = res.data.revision || null;
      contextEditor.path = res.data.resolvedPath || res.data.path || '';
    } else {
      contextEditor.error = res.error;
      contextEditor.readError = true;
    }
    contextEditor.layer.render();
    const area = panel.querySelector('#cx-input');
    if (area) { area.value = contextEditor.content; area.focus(); }
  };

  // ---------------------------------------------------------------- shell --
  const PAGES = {
    files: () => html`${filesUI.phoneHead()}${pageHead('files')}${filesUI.content()}`,
    overview: overviewPage, access: accessPage, agents: agentsPage, instructions: instructionsPage,
    mcp: () => html`${mcpUI.phoneHead()}${pageHead('mcp', { sub: t('Servers your agents can start or connect to. Define one once, then add it to the agents you choose.') })}${mcpUI.content()}`,
    vault: () => html`${pageHead('vault')}${credentialsUI.content()}`,
    gateways: () => html`${gatewaysUI.phoneHead()}${pageHead('gateways')}${gatewaysUI.content()}`,
    services: () => html`${pageHead('services')}${servicesUI.content()}`,
    toolchains: toolchainsPage, sourcecontrol: sourceControlPage, ports: portsPage,
    updates: updatesPage, storage: storagePage, server: serverPage, more: morePage,
  };
  const ROUTES = Object.keys(PAGES);
  const titleOf = (route) => (T3Routes.page(route) || {}).title || route;

  /** A sidebar mark: a count of what needs the person, or a quiet sign of work or of something live. */
  const navMark = (value) => {
    const badge = M.navBadgeOf(value);
    if (!badge) return null;
    const count = badge.kind === 'warn' || badge.kind === 'count';
    return { cls: count ? 'tc-nav-badge tc-badge tc-badge--' + (badge.kind === 'warn' ? 'warn' : 'info') + ' tc-badge--count'
      : 'tc-nav-badge tc-nav-mark tc-nav-mark--' + badge.kind,
    text: count ? displayNumber(badge.count) : '', title: badge.label };
  };

  const renderShell = (s, n) => {
    if (TAB) return;
    const badges = M.navBadges(s, state.ports, ui);
    for (const route of ROUTES) {
      const el = $('nav-' + route);
      const mark = navMark(badges[route]);
      if (el) {
        const cls = mark ? mark.cls : 'tc-nav-badge';
        if (el.className !== cls) el.className = cls;
        if (el.textContent !== (mark ? mark.text : '')) el.textContent = mark ? mark.text : '';
        el.hidden = !mark;
        // Said with the link's name, so a screen reader hears "Agents, 2 things need you".
        if (mark) el.setAttribute('aria-label', mark.title); else el.removeAttribute('aria-label');
        el.title = mark ? mark.title : '';
      }
      const tab = $('tab-' + route);
      if (tab) tab.hidden = !(badges[route] && badges[route].tone === 'warn');
    }
    const server = s.server || {};
    const image = s.image || {};
    patch($('server-card'), html`
      <div class="tc-server-row">${dot(server.ok ? 'ok' : 'danger', server.ok && 'tc-dot--live')}<strong>${server.ok ? tc('status', 'Running') : tc('status', 'Not answering')}</strong></div>
      <div class="tc-server-row"><span class="tc-mono tc-truncate" title="${t('{product} {version} · image {image}', { version: server.version || '', image: M.imageLabel(image).full || tc('status', 'unversioned'), product: 'T3 Code' })}">${M.imageLabel(image).text || t('unversioned build')}</span></div>`);
    patch($('phone-status'), html`${dot(server.ok ? 'ok' : 'danger', server.ok && 'tc-dot--live')}${server.ok ? tc('status', 'Running') : tc('status', 'Down')}`);
    for (const link of document.querySelectorAll('[data-open-t3]')) if (link.getAttribute('href') !== t3Url()) link.setAttribute('href', t3Url());
    for (const link of document.querySelectorAll('[data-open-tab]')) if (link.getAttribute('href') !== BASE + '/' + location.hash) link.setAttribute('href', BASE + '/' + location.hash);
  };

  const render = () => {
    // Delivery happens after this render, including its early loading/error
    // returns. A route change never depends on the first /status response.
    tellNav();
    const s = state.status;
    const n = now();
    document.body.dataset.consoleRoute = state.route;
    const pageInfo = T3Routes.page(state.route);
    const title = pageInfo?.title || titleOf(state.route);
    if ($('current-page').textContent !== title) $('current-page').textContent = title;
    if (TAB) {
      if ($('current-page-compact').textContent !== title) $('current-page-compact').textContent = title;
      const attention = M.attentionCount(s, null, ui);
      $('page-attention').hidden = attention === 0;
      $('setup-pages').setAttribute('aria-label', attention ? ungrouped(attention, tn(attention, 'Setup, {title}. {count} thing needs you. Choose a page', 'Setup, {title}. {count} things need you. Choose a page', { title })) : t('Setup, {title}. Choose a page', { title }));
    }
    const guide = $('page-guide');
    guide.hidden = !pageInfo?.doc;
    if (pageInfo?.doc) {
      const href = T3Routes.docUrl(pageInfo.doc, s?.image?.version);
      if (guide.getAttribute('href') !== href) guide.setAttribute('href', href);
      guide.setAttribute('aria-label', t('{title} guide', { title: pageInfo.title }));
    }
    if (s) renderShell(s, n);
    const route = state.route;
    const el = $('page-' + route);
    if (!el) return;
    if (!s) {
      // Still waiting for the first answer: keep the skeleton, unless the
      // answer was an error worth showing.
      if (state.statusError) patch(el, html`${pageHead(route)}${pageNotices(route)}${skeletonGroup(3)}`);
      return;
    }
    patch(el, PAGES[route](s, n));
  };

  // --------------------------------------------------------------- routes --
  const pageMenu = trigger => {
    const model = M.navModel(state.status, state.ports, ui, state.route);
    const info = T3Routes.page(state.route);
    const badgeMarkup = badge => {
      if (!badge) return '';
      const count = badge.kind === 'warn' || badge.kind === 'count';
      return html`<span class="${count ? 'tc-nav-badge tc-badge tc-badge--' + (badge.kind === 'warn' ? 'warn' : 'info') + ' tc-badge--count' : 'tc-nav-badge tc-nav-mark tc-nav-mark--' + badge.kind}" aria-label="${badge.label}">${count ? displayNumber(badge.count) : ''}</span>`;
    };
    const rect = trigger.getBoundingClientRect();
    Kit.menu(trigger, {
      label: t('Setup pages'), className: 'tc-pagemenu', cancel: false, radioIcons: true, swipeDismiss: true,
      at: { x: rect.left, y: rect.bottom + 4 },
      header: html`<div class="tc-pagemenu-head" data-menu-drag><span class="tc-pagemenu-tile">${icon('server-cog')}</span><div><strong>${t('Setup')}</strong><span>${location.host}</span></div></div>`,
      groups: model.groups.map(group => ({ label: group.label, items: group.pages.map(page => ({
        label: page.title, icon: page.icon, radio: true, checked: page.route === model.current, current: page.route === model.current,
        trailing: badgeMarkup(page.badge), run: () => go(page.route),
      })) })),
      footer: html`<div class="tc-pagemenu-status">${dot(model.status.ok ? 'ok' : 'danger')}<span>${state.status ? model.status.text : tc('status', 'Connecting')}${model.status.version ? ' · ' + model.status.version : ''}</span></div><a href="${BASE + '/' + location.hash}" target="_blank" rel="noopener">${t('Open in a new tab')} ${icon('external-link')}</a>${info?.doc ? html`<a href="${T3Routes.docUrl(info.doc, state.status?.image?.version)}" target="_blank" rel="noopener" aria-label="${t('{title} guide', { title: info.title })}">${t('Guide')} ${icon('info')}</a>` : ''}`,
    });
  };
  // #agents, or an address a page had before it moved (#devices once it is
  // Access), which is rewritten in place so the address bar says where it is.
  const routeFromHash = () => {
    const [name, sub] = location.hash.replace(/^#\/?/, '').split('?')[0].split('/');
    if (name === 'instructions' && sub === 'mcp') { history.replaceState(null, '', '#mcp'); return 'mcp'; }
    const route = TAB && name === 'more' ? 'overview' : T3Routes.resolve(name);
    if (route && route !== name) history.replaceState(null, '', '#' + route + (sub ? '/' + sub : ''));
    if (route === 'instructions') { state.contextTab = ['skills', 'plugins'].includes(sub) ? sub : 'instructions'; if (sub === 'skills') skillsUI.show(location.hash.split('/')[2] === 'updates' ? 'updates' : 'all'); }
    return route && PAGES[route] ? route : 'overview';
  };
  const go = (route) => {
    if (location.hash === '#' + route) void navigateFromHash(true);
    else location.hash = route;
  };
  let first = true;
  let shownHash = location.hash, navigationTask = null, navigationVersion = 0;
  const beforeLeave = async () => {
    if (contextEditor.layer && !await contextEditor.requestClose()) return false;
    if (!await skillsUI.beforeNavigate()) return false;
    if (!await pluginsUI.beforeNavigate()) return false;
    if (!await mcpUI.beforeNavigate()) return false;
    if (!await credentialsUI.beforeNavigate()) return false;
    if (!await gatewaysUI.beforeNavigate()) return false;
    if (!await servicesUI.beforeNavigate()) return false;
    return filesUI.beforeNavigate();
  };
  let hostLeaving = false;
  const leaveHost = async (type, detail) => {
    if (hostLeaving) return;
    hostLeaving = true;
    try { if (!TAB || await beforeLeave()) toHost(type, detail); }
    finally { hostLeaving = false; }
  };
  const show = (route, focus) => {
    const changed = route !== state.route || first;
    state.route = route;
    Kit.closeAll('route');
    for (const page of document.querySelectorAll('.tc-page[data-route]')) page.hidden = page.getAttribute('data-route') !== route;
    for (const link of document.querySelectorAll('[data-nav]')) {
      const here = link.getAttribute('data-nav') === route
        || (link.closest('.tc-tabbar') && link.getAttribute('data-nav') === T3Routes.tabOf(route));
      if (here) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    render();
    if (changed && !first) {
      window.scrollTo(0, 0);
      Kit.announce(titleOf(route));
      if (focus) $('main').focus({ preventScroll: true });
    }
    first = false; shownHash = location.hash;
    if (route === 'ports' && !state.ports) loadPorts();
    if (route === 'instructions' && state.contextTab === 'skills' && state.status) skillsUI.activate(true);
    if (route === 'instructions' && state.contextTab === 'plugins' && state.status) pluginsUI.activate();
    if (route === 'instructions' && state.contextTab === 'instructions' && state.status) void loadInstructionsPreview(true);
    if (route === 'mcp' && state.status) mcpUI.activate(true);
    if (route === 'vault' && state.status) credentialsUI.activate(true);
    if (route === 'gateways' && state.status) gatewaysUI.activate(true);
    if (route === 'files' && state.status) filesUI.activate();
    if (['services', 'access', 'toolchains'].includes(route)) servicesUI.activate(true);
  };
  const navigateFromHash = async focus => {
    const version = ++navigationVersion;
    // Back/forward can arrive while a discard confirmation is open. Share the
    // decision, then apply only the latest destination; cancelled navigation
    // keeps the old route, tab and draft together.
    if (!navigationTask) navigationTask = beforeLeave();
    const allowed = await navigationTask;
    if (version !== navigationVersion) return;
    navigationTask = null;
    if (!allowed) { history.replaceState(null, '', shownHash || location.pathname + location.search); tellNav(true); return; }
    show(routeFromHash(), focus);
    tellNav(true);
  };
  window.addEventListener('hashchange', () => { void navigateFromHash(keyboardNav); });
  let keyboardNav = false;

  // ---------------------------------------------------------------- theme --
  const THEME_KEY = 't3-console-theme';
  const themeMode = () => {
    // Inside T3 Code the theme is T3's (BOOT read it from the address).
    if (EMBED) return document.documentElement.getAttribute('data-theme-mode') || 'system';
    try { return localStorage.getItem(THEME_KEY) || 'system'; } catch { return 'system'; }
  };
  const SYSTEM_DARK = window.matchMedia('(prefers-color-scheme: dark)');
  const applyTheme = (mode) => {
    const resolved = mode === 'system' ? (SYSTEM_DARK.matches ? 'dark' : 'light') : mode;
    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.setAttribute('data-theme-mode', mode);
    const toggle = $('theme-toggle');
    if (toggle) {
      toggle.innerHTML = String(icon(mode === 'system' ? 'monitor' : mode === 'dark' ? 'moon' : 'sun'));
      toggle.setAttribute('aria-label', mode === 'system' ? t('Theme: following the system. Switch to light') : mode === 'light' ? t('Theme: light. Switch to dark') : t('Theme: dark. Switch to the system theme'));
      toggle.title = toggle.getAttribute('aria-label');
    }
  };
  const setTheme = (mode) => {
    if (!EMBED) {
      try { localStorage.setItem(THEME_KEY, mode); } catch { /* this session only */ }
    }
    applyTheme(mode);
    render();
  };
  SYSTEM_DARK.addEventListener('change', () => { if (themeMode() === 'system') applyTheme('system'); });

  // -------------------------------------------------------------- sign-in --
  // A sheet that follows each CLI's real flow as numbered steps. The server
  // runs the CLI; this page shows what it printed and polls until the
  // manager's probe says the agent is signed in.
  const signin = { layer: null, agent: null, session: null, phase: 'idle', error: null, cancelled: false, startedAt: 0, poll: null, tick: null };

  // Pieces of a sheet that walks through numbered steps: the agent sign-ins
  // and T3 Connect's both.
  const sheetQr = (st) => st.qr ? html`<div class="tc-qr tc-qr--sm tc-desk-only" role="img" aria-label="${t('QR code for the sign-in page')}" data-keep>${qrSvg(st.qr)}</div>` : '';
  const sheetWaiting = (text, extra) => html`<div class="tc-op tc-op--quiet"><span class="tc-op-line">${raw('<span class="tc-spinner tc-info" aria-hidden="true"></span>')}<span>${text}</span></span><span class="tc-op-pct">${extra || ''}</span></div>`;
  const sheetStep = (n, title, stateName, body) => html`<div class="tc-sheet-step"${stateName ? raw(' data-state="' + stateName + '"') : ''}><span class="tc-step-mark">${stateName === 'done' ? icon('check') : displayNumber(n)}</span><div class="tc-sheet-step-body"><span class="${cx('tc-sheet-step-title', !stateName && 'tc-muted')}">${title}</span>${body || ''}</div></div>`;
  /** A device-code sign-in's first two steps: the page to open, and the code to enter there. */
  const deviceSteps = (st) => {
    const left = st.expiresAt ? M.countdown(st.expiresAt - now()) : null;
    return html`
      ${sheetStep(1, t('Open the device page'), 'done', html`<div class="tc-signin-split"><div class="tc-stack tc-signin-fields">${copyField(st.url, { actions: copyButton(st.url, t('Copy device page link'), { iconOnly: true }) })}<a class="tc-btn tc-btn--sm tc-self-start" href="${st.url}" target="_blank" rel="noopener">${icon('external-link')}${t('Open device page')}</a>${st.qr ? html`<span class="tc-hint tc-desk-only">${t('Or scan to approve on your phone.')}</span>` : ''}</div>${sheetQr(st)}</div>`)}
      ${sheetStep(2, t('Enter this code there'), 'active', st.code
        ? html`${copyField(st.code, { code: true })}${sheetWaiting(t('Waiting for you to approve…'), left ? t('expires in {time}', { time: left }) : '')}`
        : sheetWaiting(t('Waiting for the code…')))}`;
  };

  /** What signs in through this sheet: an agent, or az's device code. */
  const signinMeta = (id) => M.AGENTS[id] || M.SOURCE_CONTROL[id] || {};
  const signinSheet = () => {
    const meta = signinMeta(signin.agent);
    const st = signin.session || {};
    const host = M.hostOf(st.url);
    const qr = sheetQr(st);
    const waiting = sheetWaiting;
    const step = sheetStep;
    const openPage = (label) => html`<div class="tc-signin-open"><a class="tc-btn" href="${st.url}" target="_blank" rel="noopener">${icon('external-link')}${label}</a>${copyButton(st.url, t('Copy the sign-in link'), { iconOnly: true, size: '' })}</div>`;
    let body;
    if (signin.phase === 'failed') {
      body = html`${notice('danger', 'circle-alert', t('Sign-in did not finish'), signin.error || t('The CLI stopped before it reported a session.'))}
        ${st.tail ? html`<pre class="tc-log-tail">${st.tail}</pre>` : ''}`;
    } else if (!st.url) {
      body = step(1, meta.name ? t('Starting {name}', { name: meta.name }) : t('Starting the CLI'), 'active', waiting(meta.name ? t('Waiting for {name} to print a sign-in link…', { name: meta.name }) : t('Waiting for it to print a sign-in link…')));
    } else if (meta.flow === 'device') {
      body = html`
        ${deviceSteps(st)}
        ${step(3, tc('status', 'Signed in'), '', html`<span class="tc-hint">${t('This sheet closes on its own when {name} reports a session.', { name: meta.name })}</span>`)}`;
    } else if (meta.flow === 'code') {
      const submitted = st.state === 'submitted' || signin.phase === 'submitting';
      body = html`
        ${step(1, t('Approve on {host}', { host: host.replace(/^www\./, '') || t('the sign-in page') }), 'done', html`<div class="tc-signin-split"><div class="tc-stack tc-signin-fields">${openPage(t('Open sign-in page'))}<span class="tc-hint">${t('Opens in a new tab. Come back here for the code.')}</span></div>${qr}</div>`)}
        ${step(2, t('Paste the code it shows you'), submitted ? 'done' : 'active', html`
          <form class="tc-signin-code" data-sheet-form="code" novalidate>
            <label class="tc-sr" for="signin-code">${t('Code from the sign-in page')}</label>
            <input id="signin-code" name="code" class="tc-input tc-input--mono" placeholder="${t('Paste the code')}" autocomplete="one-time-code" autocapitalize="off" spellcheck="false"${submitted ? raw(' disabled') : ''}>
            <button class="tc-btn tc-btn--primary" type="submit"${submitted ? raw(' disabled') : ''}>${submitted ? html`<span class="tc-spinner" aria-hidden="true"></span>${tc('status', 'Checking')}` : tc('button', 'Submit')}</button>
          </form>`)}
        ${submitted ? step(3, tc('status', 'Signed in'), 'active', waiting(t('Waiting for {name} to accept the code…', { name: meta.name }))) : step(3, tc('status', 'Signed in'), '', '')}`;
    } else if (meta.flow === 'redirect') {
      const submitted = st.state === 'submitted' || signin.phase === 'submitting';
      const left = st.expiresAt ? M.countdown(st.expiresAt - now()) : null;
      const googleCode = st.googleAuthorizationCode;
      const prompt = googleCode ? t('Paste the authorization code') : t('Paste the address {google} sends you to', { google: 'Google' });
      const hint = googleCode
        ? html`<span class="tc-hint">${t('After you approve, copy the authorization code from the {antigravity} page and paste it here.', { antigravity: 'Antigravity' })}</span>`
        : html`<span class="tc-hint">${th('After you approve, the tab goes to an address starting with {code} that does not load. That is expected: copy the whole address from the address bar and paste it here.', { code: html`<code>http://127.0.0.1</code>` })}</span>`;
      body = html`
        ${step(1, t('Sign in with {google}', { google: 'Google' }), 'done', html`<div class="tc-stack tc-signin-fields">${openPage(t('Open {google} sign-in', { google: 'Google' }))}<span class="tc-hint">${t('Opens in a new tab. Choose the {google} account {name} should use.', { name: meta.name, google: 'Google' })}</span></div>`)}
        ${step(2, prompt, submitted ? 'done' : 'active', html`
          ${hint}
          <form class="tc-signin-code" data-sheet-form="code" novalidate>
            <label class="tc-sr" for="signin-code">${googleCode ? t('{google} authorization code', { google: 'Google' }) : t('The address {google} sent you to', { google: 'Google' })}</label>
            <input id="signin-code" name="code" type="${googleCode ? 'password' : 'url'}" class="tc-input tc-input--mono" placeholder="${googleCode ? t('Paste the code') : 'http://127.0.0.1:…/?code=…'}" maxlength="${googleCode ? 4096 : 16384}" autocomplete="off" autocapitalize="off" spellcheck="false"${submitted ? raw(' disabled') : ''}>
            <button class="tc-btn tc-btn--primary" type="submit"${submitted ? raw(' disabled') : ''}>${submitted ? html`<span class="tc-spinner" aria-hidden="true"></span>${tc('status', 'Checking')}` : tc('button', 'Submit')}</button>
          </form>
          ${signin.pasteError && !submitted ? html`<span class="tc-hint tc-hint--err" role="alert">${signin.pasteError}</span>` : ''}
          ${left && !submitted ? html`<span class="tc-hint">${t('This sign-in link works for {time} more.', { time: left })}</span>` : ''}`)}
        ${submitted ? step(3, tc('status', 'Signed in'), 'active', waiting(t('Waiting for {product} to check it…', { product: 'T3 Code' }))) : step(3, tc('status', 'Signed in'), '', '')}`;
    } else {
      body = html`
        ${step(1, t('Open the sign-in page'), 'done', html`<div class="tc-signin-split"><div class="tc-stack tc-signin-fields">${openPage(t('Open sign-in page'))}<span class="tc-hint">${t('Sign in there with the account {name} should use.', { name: meta.name })}</span></div>${qr}</div>`)}
        ${step(2, t('Approve, then come back'), 'active', waiting(t('Waiting for {name} to report a session…', { name: meta.name })))}`;
    }
    return html`
      <div class="tc-sheet-head">${tile(meta, 'lg')}<div class="tc-sheet-head-text"><h2 class="tc-sheet-title" id="signin-title">${t('Sign in to {provider}', { provider: meta.provider || meta.name })}</h2>${meta.command ? html`<span class="tc-small tc-muted">${th('Runs {code} for you', { code: html`<code>${meta.command}</code>` })}</span>` : meta.flow === 'redirect' ? html`<span class="tc-small tc-muted">${t('{product}’s own {google} sign-in', { product: 'T3 Code', google: 'Google' })}</span>` : ''}</div><span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-sheet="cancel" aria-label="${t('Close and cancel sign-in')}">${icon('x')}</button></div>
      <div class="tc-sheet-body" aria-live="polite">${body}</div>
      <div class="tc-sheet-foot">${signin.phase === 'failed'
        ? html`<button class="tc-btn tc-btn--ghost" type="button" data-sheet="close">${tc('button', 'Close')}</button><button class="tc-btn tc-btn--primary" type="button" data-sheet="retry">${icon('refresh-cw')}${t('Try again')}</button>`
        : html`<span class="tc-sheet-foot-note tc-desk-only">${th('{key} cancels', { key: html`<span class="tc-kbd">Esc</span>` })}</span><button class="tc-btn tc-btn--ghost" type="button" data-sheet="cancel">${t('Cancel sign-in')}</button>`}</div>`;
  };

  const endSignin = () => {
    clearTimeout(signin.poll);
    clearInterval(signin.tick);
    signin.poll = null;
    signin.tick = null;
    ui.signingIn = null;
    render();
  };

  const cancelSignin = () => {
    signin.cancelled = true;
    const id = signin.session && signin.session.id;
    if (id && signin.phase !== 'failed') api('/auth/cancel', { body: { id } });
    if (signin.layer) signin.layer.close('cancel');
  };

  const pollSignin = async () => {
    if (!signin.layer || signin.cancelled || !signin.session) return;
    const attempt = signin.attempt;
    const res = await api('/auth/session?id=' + encodeURIComponent(signin.session.id));
    if (!signin.layer || signin.cancelled || signin.attempt !== attempt) return;
    if (!res.ok) {
      signin.phase = 'failed';
      signin.error = res.status === 404 ? t('The setup service no longer knows this sign-in (it may have restarted).') : res.error;
      signin.layer.render();
      return;
    }
    const st = res.data;
    signin.session = Object.assign({}, signin.session, st, { expiresAt: st.expiresAt || signin.session.expiresAt });
    if (st.state === 'done') {
      const meta = signinMeta(signin.agent);
      signin.layer.close('done');
      // A source control CLI names its host (GitHub), an agent itself. What
      // came after the sign-in and did not work (gh as git's credential
      // helper) is said, without undoing it.
      Kit.toast(t('Signed in to {name}', { name: meta.provider || meta.name || signin.agent }), st.warning ? { tone: 'warn', detail: st.warning } : undefined);
      loadStatus();
      return;
    }
    if (st.state === 'failed' || st.state === 'cancelled') {
      signin.phase = 'failed';
      signin.error = st.error || (st.state === 'cancelled' ? t('Sign-in was cancelled.') : null);
      signin.layer.render();
      return;
    }
    if (signin.phase === 'submitting' && st.state !== 'submitted') signin.phase = 'awaiting';
    signin.layer.render();
    signin.poll = setTimeout(pollSignin, 1500);
  };

  const beginSignin = async () => {
    // Each start is an attempt; an answer for an older one (the sheet closed,
    // or Try again was pressed, while the CLI was starting) only cleans up.
    const attempt = signin.attempt = (signin.attempt || 0) + 1;
    signin.phase = 'starting';
    signin.session = null;
    signin.error = null;
    signin.layer.render();
    const res = await api('/auth/signin', { body: { agent: signin.agent } });
    if (!signin.layer || signin.cancelled || signin.attempt !== attempt) {
      if (res.ok && res.data.id) api('/auth/cancel', { body: { id: res.data.id } });
      return;
    }
    if (!res.ok) {
      signin.phase = 'failed';
      signin.error = res.error;
      signin.layer.render();
      return;
    }
    signin.session = Object.assign({}, res.data, { expiresAt: res.data.expiresAt || now() + 15 * 60 * 1000 });
    signin.phase = 'awaiting';
    signin.layer.render();
    signin.poll = setTimeout(pollSignin, 1200);
  };

  const openSignin = (id, trigger) => {
    if (signin.layer) return;
    Object.assign(signin, { agent: id, session: null, phase: 'starting', error: null, pasteError: null, cancelled: false, startedAt: now() });
    ui.signingIn = id;
    render();
    signin.layer = Kit.open({
      kind: 'sheet',
      panel: { tag: 'aside', class: 'tc-sheet ' + (Kit.isPhone() ? 'tc-sheet--bottom' : 'tc-sheet--inset'), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'signin-title' },
      returnTo: trigger,
      backdrop: 'ignore',
      render: signinSheet,
      onEscape: cancelSignin,
      onClose: (reason) => {
        // Closed by anything but success or an explicit cancel (a route
        // change, the back button): the CLI is still waiting, so stop it.
        const id = signin.session && signin.session.id;
        if (reason !== 'done' && !signin.cancelled && signin.phase !== 'failed' && id) api('/auth/cancel', { body: { id } });
        signin.cancelled = reason !== 'done';
        signin.layer = null;
        endSignin();
      },
    });
    const panel = signin.layer.panel;
    panel.addEventListener('click', (e) => {
      const action = e.target.closest('[data-sheet]');
      if (!action) return;
      const what = action.getAttribute('data-sheet');
      if (what === 'cancel') cancelSignin();
      else if (what === 'close') signin.layer.close('close');
      else if (what === 'retry') { signin.cancelled = false; beginSignin(); }
    });
    panel.addEventListener('submit', async (e) => {
      const form = e.target.closest('[data-sheet-form="code"]');
      if (!form) return;
      e.preventDefault();
      const code = form.querySelector('input').value.trim();
      if (!code || !signin.session) { form.querySelector('input').focus(); return; }
      signin.phase = 'submitting';
      signin.pasteError = null;
      signin.layer.render();
      const res = await api('/auth/code', { body: { id: signin.session.id, code } });
      if (!res.ok && signinMeta(signin.agent).flow === 'redirect') {
        // Allow another paste when T3 rejects the sign-in response.
        signin.phase = 'awaiting';
        signin.pasteError = res.error;
      } else if (!res.ok) {
        signin.phase = 'failed';
        signin.error = res.error;
      } else {
        signin.session = Object.assign({}, signin.session, res.data);
      }
      if (signin.layer) signin.layer.render();
    });
    // The device code's countdown.
    signin.tick = setInterval(() => {
      if (signin.layer && signin.session && (signin.session.code || signinMeta(signin.agent).flow === 'redirect')) signin.layer.render();
    }, 1000);
    beginSignin();
  };

  // ------------------------------------------------ source control sign-in --
  // gh, glab, fj and tea sign in with a token for one host, made on that host
  // with the scopes T3 Code needs. The setup service hands it to the CLI on
  // stdin and asks the host whether it took it; az uses the device-code sheet
  // above.
  const scmSheet = { layer: null, id: null, host: '', reveal: false, saving: false, error: null };
  const scmHostOf = () => {
    const field = scmSheet.layer && scmSheet.layer.panel.querySelector('#scm-host');
    return ((field ? field.value : scmSheet.host) || '').trim().replace(/^https:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  };
  const scmSheetBody = () => {
    const meta = M.SOURCE_CONTROL[scmSheet.id] || {};
    const host = scmHostOf() || meta.host;
    const page = meta.tokenPage ? meta.tokenPage(host) : null;
    return html`
      <div class="tc-sheet-head">${tile(Object.assign({}, meta, { hue: '--id-toolchain' }), 'lg')}<div class="tc-sheet-head-text"><h2 class="tc-sheet-title" id="scm-title">${t('Sign in to {provider}', { provider: meta.provider })}</h2><span class="tc-small tc-muted">${th('Runs {code} for you, with the token {handover}', { code: html`<code>${meta.tokenCommand}</code>`, handover: meta.handover })}</span></div><span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-sheet="close" aria-label="${tc('button', 'Close')}">${icon('x')}</button></div>
      <div class="tc-sheet-body">
        <div class="tc-sheet-step" data-state="done"><span class="tc-step-mark">${displayNumber(1)}</span><div class="tc-sheet-step-body"><label class="tc-sheet-step-title" for="scm-host">${t('Server')}</label>
          <input id="scm-host" name="host" class="tc-input tc-input--mono" value="${scmSheet.host}" placeholder="${meta.host}" autocomplete="off" spellcheck="false" autocapitalize="off" inputmode="url">
          <span class="tc-hint">${t('{host} unless yours runs somewhere else.', { host: meta.host })}</span></div></div>
        <div class="tc-sheet-step" data-state="active"><span class="tc-step-mark">${displayNumber(2)}</span><div class="tc-sheet-step-body"><span class="tc-sheet-step-title">${t('Make a token there')}</span>
          ${page ? html`<a class="tc-btn tc-btn--sm tc-self-start" href="${page}" target="_blank" rel="noopener" data-key="scm-page">${icon('external-link')}${t('Open {host}’s token page', { host })}</a>` : ''}
          <span class="tc-hint">${t('With these scopes: {scopes}.', { scopes: meta.scopes })}</span></div></div>
        <div class="tc-sheet-step"><span class="tc-step-mark">${displayNumber(3)}</span><div class="tc-sheet-step-body"><label class="tc-sheet-step-title" for="scm-token">${t('Paste it here')}</label>
          <div class="tc-inputwrap"><input id="scm-token" name="token" class="tc-input tc-input--mono" type="${scmSheet.reveal ? 'text' : 'password'}" placeholder="${t('Token')}" autocomplete="off" spellcheck="false" autocapitalize="off"><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--xs" type="button" data-sheet="reveal" aria-label="${scmSheet.reveal ? t('Hide token') : t('Show token')}" aria-pressed="${String(scmSheet.reveal)}">${icon(scmSheet.reveal ? 'eye-off' : 'eye')}</button></div>
          ${scmSheet.error ? html`<p class="tc-hint tc-hint--err" role="alert">${scmSheet.error}</p>` : html`<span class="tc-hint">${t('Kept by {name} on the state volume, and checked with {host} before it counts.', { name: meta.name, host: host || meta.host })}</span>`}</div></div>
      </div>
      <div class="tc-sheet-foot"><button class="tc-btn tc-btn--ghost" type="button" data-sheet="close">${tc('button', 'Cancel')}</button><button class="tc-btn tc-btn--primary" type="submit" data-key="scm-save" disabled>${scmSheet.saving ? html`<span class="tc-spinner" aria-hidden="true"></span>${tc('status', 'Checking')}` : tc('button', 'Sign in')}</button></div>`;
  };
  const syncScmSave = () => {
    const panel = scmSheet.layer && scmSheet.layer.panel;
    if (!panel) return;
    const token = panel.querySelector('#scm-token');
    const save = panel.querySelector('[data-key="scm-save"]');
    if (save) save.disabled = scmSheet.saving || !(token && token.value.trim());
  };
  const renderScmSheet = () => { if (scmSheet.layer) { scmSheet.layer.render(); syncScmSave(); } };
  const openScmSheet = (id, trigger) => {
    if (scmSheet.layer) return;
    const facts = toolchain(id) || {};
    // Another host is a fresh field; signing in again keeps the host it had.
    const signedIn = facts.auth && facts.auth.status === 'authenticated';
    Object.assign(scmSheet, { id, host: signedIn ? '' : (facts.auth && facts.auth.host) || '', reveal: false, saving: false, error: null });
    scmSheet.layer = Kit.open({
      kind: 'sheet',
      panel: { tag: 'form', class: 'tc-sheet ' + (Kit.isPhone() ? 'tc-sheet--bottom' : 'tc-sheet--inset'), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'scm-title', novalidate: true },
      returnTo: trigger,
      backdrop: 'ignore',
      render: scmSheetBody,
      focus: '#scm-token',
      onClose: () => { scmSheet.layer = null; },
    });
    syncScmSave();
    const panel = scmSheet.layer.panel;
    panel.addEventListener('input', (e) => {
      if (e.target.id === 'scm-host') {
        // The token page follows the server typed.
        scmSheet.host = e.target.value;
        const link = panel.querySelector('[data-key="scm-page"]');
        const meta = M.SOURCE_CONTROL[scmSheet.id] || {};
        const host = scmHostOf() || meta.host;
        if (link && meta.tokenPage) {
          link.setAttribute('href', meta.tokenPage(host));
          link.lastChild.textContent = t('Open {host}’s token page', { host });
        }
      }
      if (scmSheet.error && e.target.id === 'scm-token') { scmSheet.error = null; renderScmSheet(); }
      syncScmSave();
    });
    panel.addEventListener('click', (e) => {
      const action = e.target.closest('[data-sheet]');
      if (!action) return;
      const what = action.getAttribute('data-sheet');
      if (what === 'close') scmSheet.layer.close('cancel');
      else if (what === 'reveal') { scmSheet.reveal = !scmSheet.reveal; renderScmSheet(); }
    });
    panel.addEventListener('submit', async (e) => {
      e.preventDefault();
      const token = panel.querySelector('#scm-token').value.trim();
      if (!token || scmSheet.saving) return;
      const meta = M.SOURCE_CONTROL[scmSheet.id] || {};
      scmSheet.saving = true;
      scmSheet.error = null;
      renderScmSheet();
      const res = await api('/source-control/signin', { body: { id: scmSheet.id, host: scmHostOf() || meta.host, token } });
      scmSheet.saving = false;
      if (!res.ok) {
        // Leave a refused token on screen, to fix or replace; with the sheet
        // closed while it was checked, say so instead.
        if (scmSheet.layer) { scmSheet.error = res.error; renderScmSheet(); } else Kit.toast(t('Could not sign in to {provider}', { provider: meta.provider }), { tone: 'danger', detail: res.error });
        return;
      }
      // The account the row reads is the CLI's current one, which is only this
      // host's when the host is the one it reads.
      const auth = res.data.sourceControl && res.data.sourceControl.auth;
      const account = auth && auth.account && auth.host === res.data.host ? auth.account : null;
      if (scmSheet.layer) scmSheet.layer.close('saved');
      Kit.toast(account ? t('Signed in to {provider} as {account}', { provider: res.data.host || meta.provider, account }) : t('Signed in to {provider}', { provider: res.data.host || meta.provider }),
        res.data.warning ? { detail: res.data.warning } : undefined);
      loadStatus();
    });
  };

  // T3 Code's own ChatGPT connection ignores the sign-in on this row. Only ever
  // on request, since that connection may be what someone chose.
  const useCliSignIn = async (id) => {
    const name = (M.AGENTS[id] || {}).name || id;
    const ok = await Kit.confirm({
      title: t('Use this sign-in in {product}?', { product: 'T3 Code' }),
      body: t('{product} will run {name} with the account signed in here, instead of its own {chatGPT} connection. It applies without a restart. The saved connection isn’t deleted.', { name, product: 'T3 Code', chatGPT: 'ChatGPT' }),
      confirm: t('Use this sign-in'),
      tone: 'primary',
    });
    if (!ok) return;
    ui.switchingSignIn = id;
    render();
    const res = await api('/auth/use-cli', { body: { agent: id } });
    // A refusal is news too: the sign-in the row showed has gone.
    await loadStatus();
    ui.switchingSignIn = null;
    render();
    // The button that opened this is gone from the row now.
    const row = M.agentRows(state.status, ui, now()).find((entry) => entry.id === id);
    if (document.activeElement === document.body && row) document.querySelector('[data-key="menu-' + row.key + '"]')?.focus({ preventScroll: true });
    if (res.ok) Kit.toast(t('{product} now uses this {name} sign-in', { name, product: 'T3 Code' }), res.warning ? { tone: 'warn', detail: res.warning } : undefined);
    else Kit.toast(t('Couldn’t switch {product} to this sign-in', { product: 'T3 Code' }), { tone: 'danger', detail: res.error || t('Try again.') });
  };

  const confirmScmSignOut = async (id) => {
    const meta = M.SOURCE_CONTROL[id] || {};
    const auth = (toolchain(id) || {}).auth || {};
    const host = meta.tokenCommand ? auth.host || meta.host : null;
    const ok = await Kit.confirm({
      title: host ? t('Sign {name} out of {host}?', { name: meta.name, host }) : t('Sign {name} out?', { name: meta.name }),
      // gh and tea are git's credential helper for the hosts they sign in to.
      body: id === 'gh' || id === 'tea'
        ? t('{product} stops opening {provider} pull requests on {host} until it is signed in again. {command} over HTTPS to it stops working too.', { provider: meta.provider, host, product: 'T3 Code', command: 'git push' })
        : host ? t('{product} stops opening {provider} pull requests on {host} until it is signed in again.', { provider: meta.provider, host, product: 'T3 Code' })
          : t('{product} stops opening {provider} pull requests until it is signed in again.', { provider: meta.provider, product: 'T3 Code' }),
      confirm: tc('button', 'Sign out'),
    });
    if (!ok) return;
    ui.signingOut = id;
    render();
    // gh will not guess which of two accounts on a host to sign out.
    const res = await api('/source-control/signout', { body: { id, host, account: auth.account || null } });
    ui.signingOut = null;
    if (!res.ok) Kit.toast(t('Could not sign {name} out', { name: meta.name }), { tone: 'danger', detail: res.error });
    else Kit.toast(host ? t('Signed {name} out of {host}', { name: meta.name, host }) : t('Signed {name} out', { name: meta.name }));
    loadStatus();
  };

  // ------------------------------------------------------------- API keys --
  const keySheet = { layer: null, agent: null, query: '', provider: null, other: false, reveal: false, saving: false, removing: null, error: null, active: 0 };
  // OpenCode and Pi take a key per provider, from their own catalogues; the
  // other agents take one key on stdin.
  const perProvider = (agent) => agent === 'opencode' || agent === 'pi';
  const keyCatalog = () => (keySheet.agent === 'pi' ? state.piProviders : state.providers) || {};
  const keyProviderName = (id) => ((keyCatalog().providers || []).find((p) => p.id === id) || {}).name || (keyCatalog().names || {})[id] || id;
  const piSavedType = (id) => ((keyCatalog().credentials?.saved || []).find((entry) => entry.provider === id) || {}).type || null;
  const HUES = ['--id-claude', '--id-codex', '--id-opencode', '--id-grok', '--id-cursor'];
  const hueOf = (id) => HUES[[...String(id)].reduce((a, c) => (a + c.charCodeAt(0)) % HUES.length, 0)];
  const initials = (name) => {
    const words = String(name).replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/).filter(Boolean);
    return (words.length > 1 ? words[0][0] + words[1][0] : String(name).slice(0, 1)).toUpperCase();
  };
  const providerMatches = () => {
    const list = keyCatalog().providers || [];
    const q = keySheet.query.trim().toLowerCase();
    if (!q) return list.slice(0, 40).map((p) => ({ p, at: -1 }));
    const scored = [];
    for (const p of list) {
      const name = p.name.toLowerCase();
      const at = name.indexOf(q);
      const idAt = p.id.indexOf(q);
      if (at === -1 && idAt === -1) continue;
      scored.push({ p, at, score: at === 0 || idAt === 0 ? 0 : at > 0 ? 1 : 2 });
    }
    scored.sort((a, b) => a.score - b.score || a.p.name.localeCompare(b.p.name));
    return scored.slice(0, 40);
  };

  const keySheetBody = () => {
    const meta = M.AGENTS[keySheet.agent] || {};
    const isOpenCode = keySheet.agent === 'opencode', isPi = keySheet.agent === 'pi';
    const providers = keyCatalog();
    const configured = new Set(providers.configured || []);
    const names = new Map((providers.providers || []).map((p) => [p.id, p.name]));
    const chosen = keySheet.provider;
    const loaded = isPi ? state.piProviders : state.providers;
    const credentials = providers.credentials || (loaded ? {} : { available: false, refreshing: true });
    const addsAccount = isOpenCode && /^v?2\./.test(harness('opencode')?.version || '');
    const chosenType = isPi && chosen ? piSavedType(chosen) : null;
    const keyHint = addsAccount ? t('Adds and selects a new saved account. Other accounts are kept.')
      : chosenType === 'oauth' ? t('Replaces your {name} subscription sign-in.', { name: keyProviderName(chosen) })
        : chosenType ? t('Replaces the saved {name} key.', { name: keyProviderName(chosen) })
          : isPi ? t('Saved for {agent} only. New {agent} sessions use it.', { agent: 'Pi' }) : t('Stored on the state volume, never in the image.');
    const disabled = keySheet.saving ? raw(' disabled') : '';
    const keyStep = (n, active) => html`<div class="tc-sheet-step"${active ? raw(' data-state="active"') : ''}><span class="tc-step-mark">${displayNumber(n)}</span><div class="tc-sheet-step-body"><label class="tc-sheet-step-title" for="apikey">${t('API key')}</label>
      <div class="tc-inputwrap"><input id="apikey" name="key" class="tc-input tc-input--mono"${disabled} type="${keySheet.reveal ? 'text' : 'password'}" placeholder="sk-…" autocomplete="off" spellcheck="false" autocapitalize="off"><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--xs" type="button" data-sheet="reveal"${disabled} aria-label="${keySheet.reveal ? t('Hide API key') : t('Show API key')}" aria-pressed="${String(keySheet.reveal)}">${icon(keySheet.reveal ? 'eye-off' : 'eye')}</button></div>
      ${keySheet.error ? html`<p class="tc-hint tc-hint--err" role="alert" id="key-error" tabindex="-1">${keySheet.error}</p>` : html`<span class="tc-hint">${keyHint}</span>`}</div></div>`;
    let steps;
    if (isOpenCode || isPi) {
      const matches = providerMatches();
      const cache = providers.cache || {};
      // The original catalog and picker summaries always use the plural in English.
      const providerCount = (providers.providers || []).length;
      const freshness = isPi ? ungrouped(providerCount, tn(providerCount, '{count} providers that take a key. Choose Other for one {agent} added later.', '{count} providers that take a key. Choose Other for one {agent} added later.', { agent: 'Pi' }))
        : cache.source === 'fallback' || !cache.at
        ? t('A built-in list; the full catalog loads once {site} is reachable', { site: 'models.dev' })
        : ungrouped(providerCount, tn(providerCount, '{count} providers from {site} · catalog cached {time}', '{count} providers from {site} · catalog cached {time}', { site: 'models.dev', time: M.relTime(cache.at, now()) }));
      const options = matches.map(({ p, at }, i) => {
        const label = at >= 0 && keySheet.query.trim() ? raw(Kit.esc(p.name.slice(0, at)) + '<mark>' + Kit.esc(p.name.slice(at, at + keySheet.query.trim().length)) + '</mark>' + Kit.esc(p.name.slice(at + keySheet.query.trim().length))) : p.name;
        return html`<li class="tc-option" role="option" id="prov-opt-${i}" data-provider="${p.id}" data-index="${i}" aria-selected="${String(keySheet.active === i)}"><span class="tc-tile tc-tile--sm" style="--_tile: var(${hueOf(p.id)})" aria-hidden="true">${initials(p.name)}</span><span class="tc-truncate">${label}</span><span class="tc-option-meta tc-mono">${configured.has(p.id) ? html`${icon('check', 'tc-icon--xs')} ` : ''}${p.id}</span></li>`;
      });
      options.push(html`<li class="tc-option" role="option" id="prov-opt-${matches.length}" data-provider="__other" data-index="${matches.length}" aria-selected="${String(keySheet.active === matches.length)}">${icon('plus')}<span>${t('Other — type an id')}</span></li>`);
      const providerStep = keySheet.other
        ? html`<div class="tc-field"><input id="prov-other" class="tc-input tc-input--mono"${disabled} placeholder="${t('Provider id, e.g. {deepseek}', { deepseek: 'deepseek' })}" autocomplete="off" spellcheck="false" autocapitalize="off"><button class="tc-btn tc-btn--ghost tc-btn--xs tc-self-start" type="button" data-sheet="list"${disabled}>${t('Back to the list')}</button></div>`
        : html`<div class="tc-combobox">
            <div class="tc-palette-input">${icon('search', 'tc-muted')}<input id="prov" role="combobox"${disabled} aria-expanded="true" aria-controls="provl" aria-autocomplete="list" aria-activedescendant="prov-opt-${keySheet.active}" placeholder="${t('Search providers')}" autocomplete="off" spellcheck="false" autocapitalize="off"></div>
            <ul class="tc-listbox" id="provl" role="listbox" aria-label="${t('Providers')}">${options}</ul>
          </div><span class="tc-hint">${chosen ? html`${th('Selected: {name} {id}', { name: html`<strong>${names.get(chosen) || chosen}</strong>`, id: html`<span class="tc-mono">${chosen}</span>` })}` : freshness}</span>`;
      const savedRow = (id, meta, action) => html`
            <div class="tc-row tc-row--compact tc-row--key" data-key="saved-${id}"><span class="tc-tile tc-tile--sm" style="--_tile: var(${hueOf(id)})" aria-hidden="true">${initials(keyProviderName(id))}</span><div class="tc-row-main"><span class="tc-row-name">${keyProviderName(id)}</span>${meta ? html`<span class="tc-small tc-muted">${meta}</span>` : ''}</div>${action || ''}</div>`;
      const removeButton = (id) => html`<button class="tc-btn tc-btn--ghost tc-btn--ghost-muted tc-btn--xs" type="button" data-sheet="remove" data-provider="${id}" aria-label="${t('Remove the {name} sign-in', { name: keyProviderName(id) })}"${keySheet.saving || credentials.error || credentials.available === false ? raw(' disabled') : ''}>${keySheet.removing === id ? t('Removing…') : tc('button', 'Remove')}</button>`;
      // Pi: what auth.json holds, then keys Pi reads from the environment
      // for providers without one. Neither ever includes the secret.
      const piSaved = () => {
        const saved = credentials.saved || [], savedIds = new Set(saved.map((entry) => entry.provider));
        const fromEnv = (credentials.env || []).filter((entry) => !savedIds.has(entry.provider));
        return html`<div class="tc-stack tc-saved-keys-wrap"><span class="tc-small tc-muted">${t('Signed in to')}</span>
          ${credentials.refreshing ? html`<span class="tc-hint tc-saved-read" role="status"><span class="tc-spinner" aria-hidden="true"></span>${t('Reading {agent}’s sign-ins…', { agent: 'Pi' })}</span>` : ''}
          ${credentials.error ? html`<div class="tc-hint" role="status">${credentials.error} <button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-sheet="retry-providers"${disabled}>${t('Try again')}</button></div>` : ''}
          ${saved.length || fromEnv.length ? html`<div class="tc-group"><div class="tc-list">${saved.map((entry) => savedRow(entry.provider, entry.type === 'oauth' ? t('Subscription') : t('API key'), removeButton(entry.provider)))}${fromEnv.map((entry) => savedRow(entry.provider, html`${th('From {code}', { code: html`<code>${entry.variable}</code>` })}`))}</div></div>`
            : credentials.available !== false && !credentials.refreshing && !credentials.error ? html`<span class="tc-hint">${t('No sign-ins yet.')}</span>` : ''}
        </div>`;
      };
      // Subscriptions sign in inside Pi's own terminal app; Pi has no
      // command for it that Setup could run.
      const piSubscription = () => html`<div class="tc-stack tc-saved-keys-wrap" id="pi-subscription"><span class="tc-small tc-muted">${t('Or sign in with a subscription')}</span>
          <span class="tc-hint">${th('{claudePro} or {max}, {chatGPT} {plus} or {pro}, {gitHubCopilot} and other subscriptions sign in inside {agent}. In a terminal on this server, such as {product}’s, run this command, then type {code} and choose your subscription.', { code: html`<code>/login</code>`, claudePro: 'Claude Pro', max: 'Max', chatGPT: 'ChatGPT', plus: 'Plus', pro: 'Pro', gitHubCopilot: 'GitHub Copilot', agent: 'Pi', product: 'T3 Code' })}</span>
          ${copyField(meta.command || 't3-login pi', { actions: copyButton(meta.command || 't3-login pi', t('Copy command'), { iconOnly: true }) })}
        </div>`;
      steps = html`
        <div class="tc-sheet-step" data-state="${chosen ? 'done' : 'active'}"><span class="tc-step-mark">${chosen ? icon('check') : displayNumber(1)}</span><div class="tc-sheet-step-body"><label class="tc-sheet-step-title" for="${keySheet.other ? 'prov-other' : 'prov'}">${t('Provider')}</label>${providerStep}</div></div>
        ${keyStep(2, Boolean(chosen))}
        ${isPi ? html`${piSubscription()}${piSaved()}` : html`<div class="tc-stack tc-saved-keys-wrap"><span class="tc-small tc-muted">${t('Saved sign-ins')}</span>
          ${credentials.refreshing ? html`<span class="tc-hint tc-saved-read" role="status"><span class="tc-spinner" aria-hidden="true"></span>${t('Checking saved sign-ins…')}</span>` : ''}
          ${credentials.error ? html`<div class="tc-hint" role="status">${t('Could not check saved sign-ins.')} ${credentials.available ? t('The last checked providers are shown.') : ''}<button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-sheet="retry-providers"${disabled}>${t('Try again')}</button></div>` : ''}
          ${configured.size ? html`<div class="tc-group"><div class="tc-list">${[...configured].map((id) => html`
            <div class="tc-row tc-row--compact tc-row--key" data-key="saved-${id}"><span class="tc-tile tc-tile--sm" style="--_tile: var(${hueOf(id)})" aria-hidden="true">${initials(names.get(id) || id)}</span><div class="tc-row-main"><span class="tc-row-name">${names.get(id) || id}</span>${credentials.counts?.[id] ? html`<span class="tc-small tc-muted">${ungrouped(credentials.counts[id], tn(credentials.counts[id], '{count} saved account', '{count} saved accounts'))}</span>` : ''}</div><button class="tc-btn tc-btn--ghost tc-btn--ghost-muted tc-btn--xs" type="button" data-sheet="remove" data-provider="${id}" aria-label="${t('Remove saved sign-ins for {provider}', { provider: names.get(id) || id })}"${keySheet.saving || credentials.error || credentials.available === false ? raw(' disabled') : ''}>${keySheet.removing === id ? t('Removing…') : tc('button', 'Remove')}</button></div>`)}</div></div>` : credentials.available !== false && !credentials.refreshing && !credentials.error ? html`<span class="tc-hint">${t('No saved sign-ins yet.')}</span>` : ''}
          <span class="tc-hint">${t('Remove clears every saved account for that provider.')}</span>
        </div>`}`;

    } else {
      steps = keyStep(1, true);
    }
    return html`
      <div class="tc-sheet-head">${tile(meta, 'lg')}<div class="tc-sheet-head-text"><h2 class="tc-sheet-title" id="key-title" tabindex="-1">${isOpenCode ? t('Add a provider key') : isPi ? t('Sign in to {agent}', { agent: 'Pi' }) : t('Use an API key')}</h2><span class="tc-small tc-muted">${isOpenCode ? html`${t('Stored with {agent} on the volume', { agent: 'OpenCode' })}` : isPi ? html`${th('Keys are saved in {agent}’s {code}', { code: html`<code>auth.json</code>`, agent: 'Pi' })}` : html`${th('Runs {code}; the key goes in on stdin', { code: html`<code>${meta.keyCommand}</code>` })}`}</span></div><span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-sheet="close" aria-label="${tc('button', 'Close')}"${disabled}>${icon('x')}</button></div>
      <div class="tc-sheet-body" aria-busy="${String(keySheet.saving)}">${steps}</div>
      <div class="tc-sheet-foot"><button class="tc-btn tc-btn--ghost" type="button" data-sheet="close"${disabled}>${tc('button', 'Cancel')}</button><button class="tc-btn tc-btn--primary" type="submit" data-key="key-save" disabled>${keySheet.saving ? html`<span class="tc-spinner" aria-hidden="true"></span>${keySheet.removing ? t('Removing…') : t('Saving…')}` : t('Save key')}</button></div>`;
  };

  /** Save stays disabled until every step is filled; this reads the live fields. */
  const syncKeySave = () => {
    const panel = keySheet.layer && keySheet.layer.panel;
    if (!panel) return;
    const key = panel.querySelector('#apikey');
    const other = panel.querySelector('#prov-other');
    const provider = !perProvider(keySheet.agent) || (keySheet.other ? other && other.value.trim() : keySheet.provider);
    const save = panel.querySelector('[data-key="key-save"]');
    if (save) save.disabled = keySheet.saving || !(key && key.value.trim() && provider);
  };

  const renderKeySheet = () => {
    const layer = keySheet.layer;
    if (!layer || layer.closed) return;
    layer.render(); syncKeySave();
    if (!layer.panel.contains(document.activeElement) || document.activeElement.matches(':disabled')) layer.panel.querySelector('#key-title').focus({ preventScroll: true });
  };

  const chooseProvider = (id) => {
    if (keySheet.saving) return;
    if (id === '__other') {
      keySheet.other = true;
      keySheet.provider = null;
      renderKeySheet();
      const other = keySheet.layer.panel.querySelector('#prov-other');
      if (other) other.focus();
      return;
    }
    keySheet.provider = id;
    const p = (keyCatalog().providers || []).find((x) => x.id === id);
    const input = keySheet.layer.panel.querySelector('#prov');
    if (input && p) input.value = p.name;
    keySheet.query = p ? p.name : '';
    keySheet.active = 0;
    renderKeySheet();
    const key = keySheet.layer.panel.querySelector('#apikey');
    if (key) key.focus();
  };

  const openKeySheet = async (id, trigger, { subscription = false } = {}) => {
    if (keySheet.layer) return;
    Object.assign(keySheet, { agent: id, query: '', provider: null, other: false, reveal: false, saving: false, removing: null, error: null, active: 0 });
    keySheet.layer = Kit.open({
      kind: 'sheet',
      panel: { tag: 'form', class: 'tc-sheet ' + (Kit.isPhone() ? 'tc-sheet--bottom' : 'tc-sheet--inset'), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'key-title', novalidate: true },
      returnTo: trigger,
      backdrop: 'ignore',
      render: keySheetBody,
      focus: perProvider(id) ? '#prov' : '#apikey',
      onEscape: () => { if (!keySheet.saving) keySheet.layer?.close('cancel'); },
      onClose: () => { keySheet.layer = null; },
    });
    syncKeySave();
    const layer = keySheet.layer, panel = layer.panel;
    if (id === 'opencode') void loadProviders().then(() => { if (keySheet.layer === layer) renderKeySheet(); });
    // "Sign in with a subscription" opens on its terminal steps, and stays
    // there when the sign-ins arrive and the sheet renders again.
    const showSubscription = () => {
      const part = subscription && panel.querySelector('#pi-subscription');
      if (!part) return;
      part.querySelector('[data-cmd="copy"]')?.focus({ preventScroll: true });
      part.scrollIntoView({ block: 'nearest' });
    };
    if (id === 'pi') void loadPiProviders().then(() => { if (keySheet.layer === layer) { renderKeySheet(); showSubscription(); } });
    showSubscription();
    panel.addEventListener('pointerdown', () => { subscription = false; }, { once: true });
    panel.addEventListener('input', (e) => {
      if (e.target.id === 'prov') {
        keySheet.query = e.target.value;
        keySheet.provider = null;
        keySheet.active = 0;
        renderKeySheet();
        const list = panel.querySelector('#provl');
        if (list) list.scrollTop = 0;
      } else {
        if (keySheet.error && e.target.id === 'apikey') { keySheet.error = null; renderKeySheet(); }
        syncKeySave();
      }
    });
    panel.addEventListener('keydown', (e) => {
      if (e.target.id !== 'prov') return;
      const count = panel.querySelectorAll('#provl .tc-option').length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        keySheet.active = (keySheet.active + (e.key === 'ArrowDown' ? 1 : -1) + count) % count;
        renderKeySheet();
        const opt = panel.querySelector('#prov-opt-' + keySheet.active);
        if (opt) opt.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const opt = panel.querySelector('#prov-opt-' + keySheet.active);
        if (opt) chooseProvider(opt.getAttribute('data-provider'));
      }
    });
    panel.addEventListener('click', async (e) => {
      if (keySheet.saving || keySheet.layer !== layer) return;
      const option = e.target.closest('.tc-option[data-provider]');
      if (option) { chooseProvider(option.getAttribute('data-provider')); return; }
      const action = e.target.closest('[data-sheet]');
      if (!action) return;
      const what = action.getAttribute('data-sheet');
      if (what === 'close') keySheet.layer.close('cancel');
      else if (what === 'reveal') { keySheet.reveal = !keySheet.reveal; renderKeySheet(); }
      else if (what === 'list') { keySheet.other = false; renderKeySheet(); }
      else if (what === 'retry-providers') { await (keySheet.agent === 'pi' ? loadPiProviders({ fresh: true }) : loadProviders(true)); if (keySheet.layer === layer) renderKeySheet(); }
      else if (what === 'remove') {
        const provider = action.getAttribute('data-provider');
        const label = keyProviderName(provider);
        const agent = keySheet.agent;
        const ok = await Kit.confirm(agent === 'pi' ? {
          title: t('Remove the {label} sign-in?', { label }),
          body: piSavedType(provider) === 'oauth'
            ? t('Signs {agent} out of your {label} subscription on this server. Other providers and keys in the environment stay in place.', { label, agent: 'Pi' })
            : t('Deletes the saved {label} key from {agent}. Other providers and keys in the environment stay in place.', { label, agent: 'Pi' }),
          confirm: t('Remove sign-in'),
        } : {
          title: t('Remove {label} sign-ins?', { label }),
          body: t('Removes all saved {agent} accounts for {label}, including API keys and browser sign-ins. Other providers and environment credentials stay in place.', { label, agent: 'OpenCode' }),
          confirm: t('Remove sign-ins'),
        });
        if (!ok || keySheet.layer !== layer) return;
        keySheet.saving = true; keySheet.removing = provider; renderKeySheet();
        const res = await api('/auth/apikey/remove', { body: { agent, provider } });
        if (!res.ok) Kit.toast(agent === 'pi' ? t('Could not remove the sign-in') : t('Could not remove saved sign-ins'), { tone: 'danger', detail: res.error });
        else Kit.toast(agent === 'pi' ? t('Removed the {label} sign-in from {agent}', { label, agent: 'Pi' }) : t('Removed saved {label} sign-ins', { label }));
        await (agent === 'pi' ? loadPiProviders({ fresh: true }) : loadProviders(true)); loadStatus();
        if (keySheet.layer !== layer) return;
        keySheet.saving = false; keySheet.removing = null; renderKeySheet();
      }
    });
    panel.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (keySheet.saving || keySheet.layer !== layer) return;
      const agent = keySheet.agent;
      const key = panel.querySelector('#apikey').value.trim();
      const other = panel.querySelector('#prov-other');
      const provider = perProvider(agent) ? (keySheet.other ? other && other.value.trim() : keySheet.provider) : undefined;
      if (!key || (perProvider(agent) && !provider)) return;
      // Pi keeps one sign-in per provider: a key replaces a subscription.
      const confirmReplace = () => Kit.confirm({
        title: t('Replace the {name} subscription?', { name: keyProviderName(provider) }),
        body: t('{agent} keeps one sign-in per provider. Saving this key signs {agent} out of your {name} subscription on this server.', { name: keyProviderName(provider), agent: 'Pi' }),
        confirm: t('Replace with key'),
      });
      let replace = false;
      if (agent === 'pi' && piSavedType(provider) === 'oauth') {
        if (!(await confirmReplace()) || keySheet.layer !== layer) return;
        replace = true;
      }
      keySheet.saving = true;
      keySheet.error = null;
      renderKeySheet();
      let res = await api('/auth/apikey', { body: { agent, key, provider, ...(replace ? { replace } : {}) } });
      // A /login elsewhere since the sheet opened: ask now, then save.
      if (!res.ok && res.data?.code === 'subscription-exists' && keySheet.layer === layer) {
        await loadPiProviders({ fresh: true });
        if (await confirmReplace() && keySheet.layer === layer) res = await api('/auth/apikey', { body: { agent, key, provider, replace: true } });
        else res = { ok: false, error: t('The key was not saved. Your subscription sign-in is unchanged.') };
      }
      if (agent === 'opencode') await loadProviders(true);
      if (agent === 'pi') await loadPiProviders({ fresh: true });
      loadStatus();
      if (keySheet.layer !== layer) return;
      keySheet.saving = false;
      if (!res.ok) {
        // Leave a failed attempt on screen with the key still in it.
        keySheet.error = res.error;
        renderKeySheet();
        panel.querySelector('#key-error')?.focus({ preventScroll: true });
        return;
      }
      const label = provider ? keyProviderName(provider) : null;
      keySheet.layer.close('saved');
      Kit.toast(label ? t('Saved the {label} key', { label }) : t('API key saved'));

    });
  };

  // ------------------------------------------------------------ add a tool --
  // Finds any tool in mise's registry (or takes a backend spec such as
  // npm:prettier), says where it comes from, what it provides and how its
  // downloads are verified, and installs it pinned to an exact release: the
  // newest, or one picked from what its backend offers. The same sheet picks a
  // release for a tool already added ("Install a specific version…").
  const registryLoad = { pending: null, error: null };
  const loadRegistry = () => {
    if (ui.registry) return Promise.resolve(ui.registry);
    registryLoad.pending ??= api('/packages/registry').then((res) => {
      registryLoad.pending = null;
      if (res.ok && Array.isArray(res.data.tools)) {
        ui.registry = res.data.tools;
        registryLoad.error = null;
      } else {
        registryLoad.error = res.error || t('{mise}’s registry could not be read', { mise: 'mise' });
      }
      return ui.registry;
    });
    return registryLoad.pending;
  };

  const SECURITY = {
    checksum: t('checksums'), github_attestations: t('{gitHub} attestations', { gitHub: 'GitHub' }), slsa: t('{slsa} provenance', { slsa: 'SLSA' }),
    cosign: t('{cosign} signatures', { cosign: 'Cosign' }), minisign: t('{minisign} signatures', { minisign: 'Minisign' }), gpg: t('{gpg} signatures', { gpg: 'GPG' }),
  };
  const describeSecurity = (types) => (types && types.length
    ? t('Verified with {list}', { list: listOf(types.map((type) => SECURITY[type] || type.replace(/_/g, ' '))) })
    : t('{mise} checks no checksum or signature for this source', { mise: 'mise' }));

  // ------------------------------------------------------------ public url --
  /**
   * The buttons that set a missing public URL: one tap for this page's own
   * address when it is T3 Code's, and a sheet for any other.
   */
  // What the check from inside the container found, said as a toast's detail.
  const reachDetail = (check) => !check ? null
    : check.reaches === 'this' ? t('Checked: it reaches this server.')
      : t('Couldn’t confirm it from inside the container: {reason}. That’s normal for LAN and tailnet addresses; only your devices need to reach it.', { reason: check.why });

  /**
   * Take the server's answer about the public URL at once, rather than leave
   * the old offer on screen until the next status read lands (a second or
   * more, long enough to click it again). The read that follows confirms it.
   */
  const applyUrl = (data) => {
    if (state.status) Object.assign(state.status, { publicUrl: data.publicUrl, publicUrlSource: data.publicUrlSource });
    render();
    loadStatus();
  };

  /**
   * Save an address, from the one-tap offer or the sheet. Resolves to the API
   * answer. `seen` is for this page's own address: the browser has just reached
   * T3 Code there, so the server need not ask it again.
   */
  let urlSaving = false;
  const saveUrl = async (url, { seen } = {}) => {
    if (urlSaving) return { ok: false, error: null };
    urlSaving = true;
    const res = await api('/public-url', { body: seen ? { url, check: false } : { url } });
    urlSaving = false;
    if (!res.ok) return res;
    Kit.toast(t('Pairing links now point at {host}', { host: M.hostOf(res.data.publicUrl) }), seen ? {} : { detail: reachDetail(res.data.check), ...(res.data.check && res.data.check.reaches !== 'this' ? { tone: 'info' } : {}) });
    applyUrl(res.data);
    return res;
  };

  const urlSheet = { layer: null, saving: false, error: null, http: false };

  const urlSheetBody = () => {
    const s = state.status || {};
    const here = M.hereOffer(s, ui);
    const platform = s.publicUrlPlatform;
    const back = s.publicUrlSource === 'saved'
      ? html`<button class="tc-btn tc-btn--ghost" type="button" data-sheet="clear">${platform ? t('Use {platform}’s address', { platform: platform.platform }) : tc('button', 'Clear')}</button>`
      : '';
    const hint = urlSheet.error ? html`<p class="tc-hint tc-hint--err" role="alert">${urlSheet.error}</p>`
      : urlSheet.http ? html`<span class="tc-hint tc-hint--warn">${t('Over {url}, a pairing link’s token travels unencrypted. Fine on your own network; use {url2} anywhere else.', { url: 'http://', url2: 'https://' })}</span>`
        : html`<span class="tc-hint">${t('A domain, a tunnel’s host name, or a LAN address such as {url}.', { url: 'http://192.168.1.20:3773' })}</span>`;
    return html`
      <div class="tc-sheet-head"><span class="tc-tile tc-tile--icon tc-tile--lg" aria-hidden="true">${icon('globe')}</span><div class="tc-sheet-head-text"><h2 class="tc-sheet-title" id="url-title">${t('Public URL')}</h2><span class="tc-small tc-muted">${t('Where your devices reach this server. Pairing links point here.')}</span></div><span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-sheet="close" aria-label="${tc('button', 'Close')}">${icon('x')}</button></div>
      <div class="tc-sheet-body">
        <div class="tc-field"><label class="tc-label" for="url-input">${t('Address')}</label>
          <input id="url-input" name="url" class="tc-input tc-input--mono" type="text" inputmode="url" placeholder="https://t3.example.com" value="${s.publicUrlSource === 'env' ? '' : s.publicUrl || ''}" autocomplete="off" spellcheck="false" autocapitalize="off" aria-describedby="url-hint">
          <div id="url-hint">${hint}</div></div>
        ${here ? html`<div class="tc-group"><div class="tc-list"><div class="tc-row tc-row--compact" data-key="url-here"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon(here.local ? 'laptop' : 'globe')}</span><div class="tc-row-main"><span class="tc-row-name">${t('This page’s address')}</span><span class="tc-status tc-mono">${here.url}</span>${here.local ? html`<span class="tc-status">${t('Only this computer can open it.')}</span>` : ''}</div><button class="tc-btn tc-btn--sm" type="button" data-sheet="here">${tc('button', 'Use')}</button></div></div></div>` : ''}
        ${platform && s.publicUrlSource === 'platform' ? html`<p class="tc-small tc-muted">${th('{platform} gives this service {host}. Set an address here only to use another, such as your own domain.', { platform: platform.platform, host: html`<span class="tc-mono">${M.hostOf(platform.url)}</span>` })}</p>` : ''}
      </div>
      <div class="tc-sheet-foot">${back}<span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost" type="button" data-sheet="close">${tc('button', 'Cancel')}</button><button class="tc-btn tc-btn--primary" type="submit" data-key="url-save">${urlSheet.saving ? html`<span class="tc-spinner" aria-hidden="true"></span>${tc('status', 'Checking')}` : tc('button', 'Save')}</button></div>`;
  };

  const syncUrlSheet = () => {
    const panel = urlSheet.layer && urlSheet.layer.panel;
    if (!panel) return;
    const input = panel.querySelector('#url-input');
    const value = input ? input.value.trim() : '';
    const http = /^http:\/\//i.test(value);
    if (http !== urlSheet.http) { urlSheet.http = http; urlSheet.layer.render(); }
    const save = panel.querySelector('[data-key="url-save"]');
    if (save) save.disabled = urlSheet.saving || !value;
  };

  const openUrlSheet = (trigger) => {
    if (urlSheet.layer || (state.status && state.status.publicUrlSource === 'env')) return;
    Object.assign(urlSheet, { saving: false, error: null, http: /^http:\/\//i.test((state.status && state.status.publicUrl) || '') });
    urlSheet.layer = Kit.open({
      kind: 'sheet',
      panel: { tag: 'form', class: 'tc-sheet ' + (Kit.isPhone() ? 'tc-sheet--bottom' : 'tc-sheet--inset'), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'url-title', novalidate: true },
      returnTo: trigger,
      backdrop: 'ignore',
      render: urlSheetBody,
      focus: '#url-input',
      onClose: () => { urlSheet.layer = null; },
    });
    const panel = urlSheet.layer.panel;
    const input = panel.querySelector('#url-input');
    if (input) input.select();
    syncUrlSheet();
    panel.addEventListener('input', () => {
      if (urlSheet.error) { urlSheet.error = null; urlSheet.layer.render(); }
      syncUrlSheet();
    });
    panel.addEventListener('click', async (e) => {
      const action = e.target.closest('[data-sheet]');
      if (!action) return;
      const what = action.getAttribute('data-sheet');
      if (what === 'close') urlSheet.layer.close('cancel');
      else if (what === 'here') {
        const here = M.hereOffer(state.status, ui);
        const field = panel.querySelector('#url-input');
        if (here && field) { field.value = here.url; field.focus(); }
        urlSheet.error = null;
        syncUrlSheet();
        urlSheet.layer.render();
      } else if (what === 'clear') {
        const res = await api('/public-url/clear', { body: {} });
        if (!res.ok) { urlSheet.error = res.error; urlSheet.layer.render(); return; }
        urlSheet.layer.close('saved');
        Kit.toast(res.data.publicUrl ? t('Pairing links point at {host} again', { host: M.hostOf(res.data.publicUrl) }) : t('Public URL cleared'));
        applyUrl(res.data);
      }
    });
    panel.addEventListener('submit', async (e) => {
      e.preventDefault();
      const value = panel.querySelector('#url-input').value.trim();
      if (!value || urlSheet.saving) return;
      urlSheet.saving = true;
      urlSheet.error = null;
      urlSheet.layer.render();
      syncUrlSheet();
      const here = M.hereOffer(state.status, ui);
      const res = await saveUrl(value, { seen: Boolean(here && here.url === value) });
      urlSheet.saving = false;
      if (!urlSheet.layer) return;
      if (!res.ok) {
        // Left on screen with the address still in it.
        urlSheet.error = res.error;
        urlSheet.layer.render();
        syncUrlSheet();
        return;
      }
      urlSheet.layer.close('saved');
    });
  };

  // ------------------------------------------------------------ T3 Connect --
  // One sheet for the whole way: sign in to T3 with a device code (T3 Code's
  // own `t3 connect link --headless`, which the setup service runs), restart
  // T3 Code so it makes the link, and wait for it to come on. Opened again
  // later, it starts wherever the server says things are.
  const conn = { layer: null, phase: 'idle', mode: 'managed', session: null, error: null, identity: null, attempt: 0, poll: null, oldPid: null, since: 0 };

  const connectSheetBody = () => {
    const st = conn.session || {};
    const s = state.status || {};
    const restartable = Boolean(s.t3 && s.t3.pid);
    const signedIn = sheetStep(1, conn.identity ? t('Sign in to {brand} as {identity}', { identity: conn.identity, brand: 'T3' }) : t('Sign in to {brand}', { brand: 'T3' }), 'done', '');
    let body;
    if (conn.phase === 'choose') {
      body = html`<div class="tc-form"><p class="tc-hint">${t('Choose how this server uses your {brand} account. Both options need a sign-in and a {product} restart.', { brand: 'T3', product: 'T3 Code' })}</p><div class="tc-opts" role="group" aria-label="${t('{connect} setup', { connect: 'T3 Connect' })}">
        ${[
          ['managed', t('{connect} tunnel', { connect: 'T3 Connect' }), t('Reach this server through {brand}’s relay without a public address of your own. Activity publishing can be turned on afterwards.', { brand: 'T3' })],
          ['publish_only', t('Notifications only'), t('Publish agent activity for mobile notifications and Live Activities. Keep connecting through your own address, such as {tailscale} or a reverse proxy.', { tailscale: 'Tailscale' })],
        ].map(([mode, label, help]) => html`<label class="tc-opt"><input class="tc-radio" type="radio" name="connect-mode" value="${mode}"${conn.mode === mode ? raw(' checked') : ''}><span><strong>${label}</strong><small>${help}</small></span></label>`)}
        </div></div>`;
    } else if (conn.phase === 'failed') {
      body = html`${notice('danger', 'circle-alert', t('{connect} did not finish', { connect: 'T3 Connect' }), conn.error || t('The sign-in stopped before it finished.'))}${st.tail ? html`<pre class="tc-log-tail">${st.tail}</pre>` : ''}`;
    } else if (conn.phase === 'signin') {
      body = st.url
        ? html`${deviceSteps(st)}${sheetStep(3, tc('button', 'Turn it on'), '', '')}`
        : sheetStep(1, t('Starting the sign-in'), 'active', sheetWaiting(t('Waiting for {product} to print a sign-in link…', { product: 'T3 Code' })));
    } else if (conn.phase === 'authorized') {
      body = html`${signedIn}${sheetStep(2, tc('button', 'Turn it on'), 'active', restartable
        ? html`<span class="tc-hint">${t('{product} makes the link when it starts. A restart takes a few seconds: open apps reconnect by themselves, and any agent turn in progress stops.', { product: 'T3 Code' })}</span>`
        : notice('warn', 'triangle-alert', t('Restart the container'), t('{product} makes the link when it starts, and here this page cannot restart it on its own.', { product: 'T3 Code' })))}`;
    } else if (conn.phase === 'restarting') {
      body = html`${signedIn}${sheetStep(2, tc('button', 'Turn it on'), 'active', sheetWaiting(t('Restarting {product}…', { product: 'T3 Code' })))}`;
    } else if (conn.phase === 'linking') {
      body = html`${signedIn}${sheetStep(2, tc('button', 'Turn it on'), 'active', html`${sheetWaiting(t('{product} is making the link…', { product: 'T3 Code' }))}${now() - conn.since > 120_000 ? html`<span class="tc-hint">${t('This is taking longer than usual. You can close this: Access shows when it is on.')}</span>` : ''}`)}`;
    } else if (conn.phase === 'on') {
      body = notice('ok', 'circle-check', t('{connect} is on', { connect: 'T3 Connect' }), M.connectView(s).text);
    }
    const close = (label, variant) => html`<button class="${cx('tc-btn', variant || 'tc-btn--ghost')}" type="button" data-sheet="close">${label}</button>`;
    const foot = conn.phase === 'choose'
      ? html`${close(tc('button', 'Cancel'))}<button class="tc-btn tc-btn--primary" type="button" data-sheet="continue">${tc('button', 'Continue')}</button>`
      : conn.phase === 'failed'
      ? html`${close(tc('button', 'Close'))}<button class="tc-btn tc-btn--primary" type="button" data-sheet="retry">${icon('refresh-cw')}${t('Try again')}</button>`
      : conn.phase === 'authorized'
        ? html`${close(tc('button', 'Later'))}${restartable ? html`<button class="tc-btn tc-btn--primary" type="button" data-sheet="restart">${icon('refresh-cw')}${t('Restart {product}', { product: 'T3 Code' })}</button>` : ''}`
        : conn.phase === 'on' ? close(tc('button', 'Done'), 'tc-btn--primary')
          : conn.phase === 'signin' ? html`<span class="tc-sheet-foot-note tc-desk-only">${th('{key} cancels', { key: html`<span class="tc-kbd">Esc</span>` })}</span>${close(tc('button', 'Cancel'))}`
            : close(tc('button', 'Close'));
    return html`
      <div class="tc-sheet-head"><span class="tc-tile tc-tile--icon tc-tile--lg" aria-hidden="true">${icon('globe')}</span><div class="tc-sheet-head-text"><h2 class="tc-sheet-title" id="connect-title">T3 Connect</h2><span class="tc-small tc-muted">${conn.phase === 'choose' ? t('Link this server to your {brand} account', { brand: 'T3' }) : conn.mode === 'publish_only' ? t('Notifications through your own server address') : t('Reach this server through {brand}’s relay', { brand: 'T3' })}</span></div><span class="tc-spacer"></span><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-sheet="close" aria-label="${tc('button', 'Close')}">${icon('x')}</button></div>
      <div class="tc-sheet-body" aria-live="polite">${body}</div>
      <div class="tc-sheet-foot">${foot}</div>`;
  };

  const connRender = () => { if (conn.layer) conn.layer.render(); };
  // Each phase change is an attempt; an answer for an older one is dropped.
  const connNext = () => { clearTimeout(conn.poll); conn.poll = null; return ++conn.attempt; };
  const connFail = (error) => { conn.phase = 'failed'; conn.error = error; connRender(); };

  const connPollSignin = async (attempt) => {
    if (!conn.layer || conn.attempt !== attempt || !conn.session) return;
    const res = await api('/auth/session?id=' + encodeURIComponent(conn.session.id));
    if (!conn.layer || conn.attempt !== attempt) return;
    if (!res.ok) return connFail(res.status === 404 ? t('The setup service no longer knows this sign-in (it may have restarted).') : res.error);
    conn.session = Object.assign({}, conn.session, res.data);
    if (res.data.state === 'done') {
      conn.identity = res.data.identity || null;
      conn.phase = 'authorized';
      connRender();
      loadStatus();
      return;
    }
    if (res.data.state === 'failed' || res.data.state === 'cancelled') return connFail(res.data.error);
    connRender();
    conn.poll = setTimeout(() => connPollSignin(attempt), 1500);
  };

  const connBeginSignin = async () => {
    if (conn.phase === 'signin') return;
    const attempt = connNext();
    Object.assign(conn, { phase: 'signin', session: null, error: null });
    connRender();
    const res = await api('/auth/signin', { body: { agent: 'connect', mode: conn.mode } });
    if (!conn.layer || conn.attempt !== attempt) {
      if (res.ok && res.data.id) api('/auth/cancel', { body: { id: res.data.id } });
      return;
    }
    if (!res.ok) return connFail(res.error);
    conn.session = res.data;
    connRender();
    conn.poll = setTimeout(() => connPollSignin(attempt), 1200);
  };

  // After a restart: T3 Code back (answering, under a new pid), then the link.
  const connWatch = async (attempt) => {
    if (!conn.layer || conn.attempt !== attempt) return;
    await loadStatus();
    if (!conn.layer || conn.attempt !== attempt) return;
    const s = state.status || {};
    if (conn.phase === 'restarting' && s.server && s.server.ok && s.t3 && s.t3.pid && s.t3.pid !== conn.oldPid) {
      conn.phase = 'linking';
      conn.since = now();
    }
    if (conn.phase === 'linking' && s.connect && s.connect.state === 'on') {
      conn.phase = 'on';
      connRender();
      Kit.announce(t('{connect} is on.', { connect: 'T3 Connect' }));
      return;
    }
    connRender();
    conn.poll = setTimeout(() => connWatch(attempt), conn.phase === 'restarting' ? 1500 : 3000);
  };

  const connRestart = async () => {
    const attempt = connNext();
    conn.oldPid = state.status && state.status.t3 && state.status.t3.pid;
    conn.phase = 'restarting';
    connRender();
    const res = await api('/t3/restart', { body: { why: 'connect' } });
    if (!conn.layer || conn.attempt !== attempt) return;
    if (!res.ok) return connFail(res.error);
    conn.poll = setTimeout(() => connWatch(attempt), 1500);
  };

  const openConnect = (trigger, { restart } = {}) => {
    if (conn.layer) return;
    const view = M.connectView(state.status);
    const phase = { on: 'on', linking: 'linking', restart: 'authorized' }[view.state] || 'choose';
    Object.assign(conn, { phase, mode: state.status?.connect?.linkMode || 'managed', session: null, error: null, identity: null, since: now() });
    conn.layer = Kit.open({
      kind: 'sheet',
      panel: { tag: 'aside', class: 'tc-sheet ' + (Kit.isPhone() ? 'tc-sheet--bottom' : 'tc-sheet--inset'), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'connect-title' },
      returnTo: trigger,
      backdrop: 'ignore',
      render: connectSheetBody,
      onClose: () => {
        // A sign-in still waiting for approval has nobody left to finish it.
        if (conn.phase === 'signin' && conn.session && conn.session.id) api('/auth/cancel', { body: { id: conn.session.id } });
        connNext();
        conn.layer = null;
        render();
      },
    });
    conn.layer.panel.addEventListener('click', (e) => {
      const action = e.target.closest('[data-sheet]');
      if (!action) return;
      const what = action.getAttribute('data-sheet');
      if (what === 'close') conn.layer.close('close');
      else if (what === 'retry' || what === 'continue') connBeginSignin();
      else if (what === 'restart') connRestart();
    });
    conn.layer.panel.addEventListener('change', (e) => {
      if (e.target.name === 'connect-mode' && conn.phase === 'choose') conn.mode = e.target.value;
    });
    if (phase === 'linking') { const attempt = connNext(); conn.poll = setTimeout(() => connWatch(attempt), 1500); }
    else if (phase === 'authorized' && restart) connRestart();
  };

  /** Restart T3 Code from Environment or the palette, and say when it is back. */
  let runtimePending = null;
  const settleRuntime = (s) => {
    if (!runtimePending) return;
    const op = s.t3?.runtime?.operation;
    if (op?.id !== runtimePending) return;
    if (op.phase === 'succeeded' && s.server?.ok && s.server.version === op.version) {
      Kit.toast(t('{product} updated', { product: 'T3 Code' }), { detail: t('{version} · {channel}', { version: op.version, channel: op.channel === 'nightly' ? tc('status', 'Nightly') : tc('status', 'Stable') }) });
      runtimePending = null;
    } else if (['failed', 'rolled-back', 'interrupted'].includes(op.phase)) {
      Kit.toast(t('{product} update did not finish', { product: 'T3 Code' }), { tone: 'danger', detail: op.error });
      runtimePending = null;
    }
  };
  const checkRuntime = async ({ quiet = false, channel } = {}) => {
    if (ui.runtimeChecking) return null;
    const trigger = document.activeElement;
    ui.runtimeChecking = true;
    render();
    try {
      const response = await api('/t3/updates/check', { body: { channel } });
      await loadStatus();
      if (!response.ok && !quiet) Kit.toast(t('Could not check {product} updates', { product: 'T3 Code' }), { tone: 'danger', detail: response.error });
      return response.ok ? response.data : null;
    } finally {
      ui.runtimeChecking = false;
      render();
      if (trigger instanceof HTMLElement && trigger.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
    }
  };
  const updateRuntime = async (channel = state.status?.t3?.runtime?.channel) => {
    if (M.runtimeView(state.status)?.busy || ui.runtimeChecking || ui.runtimeSubmitting) return;
    const checked = await checkRuntime({ channel });
    if (checked?.errors?.[channel]) {
      Kit.toast(t('Could not check {channel} releases', { channel: channel === 'nightly' ? tc('status', 'Nightly') : tc('status', 'Stable') }), { tone: 'danger', detail: checked.errors[channel] });
      return;
    }
    const target = checked?.channels?.[channel]?.version;
    if (!target) return;
    const current = state.status?.t3?.runtime;
    const switching = current?.channel !== channel;
    const integrationUpdate = !switching && target === current?.version && checked.channels[channel].patchRevision === current?.expectedPatchRevision && checked.channels[channel].patchRevision !== current?.patchRevision;
    if (!switching && target === current?.version && !integrationUpdate) return;
    const name = channel === 'nightly' ? tc('status', 'Nightly') : tc('status', 'Stable');
    const ok = await Kit.confirm({
      title: switching ? t('Switch to {name}?', { name }) : integrationUpdate ? t('Install {brand} integration update?', { brand: 'T3' }) : t('Update {product}?', { product: 'T3 Code' }),
      body: integrationUpdate ? html`${th('Apply the container integration and restart {product}. Your version stays {version} on {name}.', { version: html`<span class="tc-runtime-target tc-mono tc-mono--body">${target}</span>`, name, product: 'T3 Code' })}` : html`${th('Install {version} and restart {product}. The container keeps running.', { version: html`<span class="tc-runtime-target tc-mono tc-mono--body">${target}</span>`, product: 'T3 Code' })}`,
      consequences: [
        ...(channel === 'nightly' && switching ? [{ icon: 'moon', text: t('Nightly gives you new features earlier and can be less reliable.') }] : []),
        { icon: 'circle-stop', text: t('Active agent turns and {product} terminals stop. Open apps reconnect.', { product: 'T3 Code' }) },
        ...(switching ? [{ icon: 'history', text: t('Newer releases can use a different thread store. Switching back may show earlier history; both stores are kept.') }] : []),
        ...(switching ? [{ icon: 'globe', text: t('Devices may need pairing again when releases use different credential permissions.') }] : []),
        { icon: 'shield-check', text: t('A failed startup restores the previous version and database.') },
      ],
      confirm: switching ? t('Switch and restart') : t('Update and restart'), tone: 'primary',
    });
    if (!ok) return;
    ui.runtimeSubmitting = true;
    render();
    try {
      const response = await api('/t3/update', { body: { channel, version: target } });
      if (!response.ok) { Kit.toast(t('Could not update {product}', { product: 'T3 Code' }), { tone: 'danger', detail: response.error }); return; }
      if (response.data.current) Kit.toast(t('{product} is already up to date', { product: 'T3 Code' }));
      else { runtimePending = response.data.operation.id; Kit.toast(t('{product} update started', { product: 'T3 Code' }), { tone: 'info', detail: t('The current version keeps running while the download is verified.') }); }
      await loadStatus();
    } finally { ui.runtimeSubmitting = false; render(); }
  };

  const restartT3 = async () => {
    const ok = await Kit.confirm({
      title: t('Restart {product}?', { product: 'T3 Code' }),
      body: t('It stops and starts again inside this container, which keeps running. It takes a few seconds.'),
      consequences: [
        { icon: 'refresh-cw', text: t('Open apps and browsers reconnect by themselves.') },
        { icon: 'circle-stop', text: t('Any agent turn in progress stops.') },
      ],
      confirm: tc('button', 'Restart'),
      tone: 'primary',
    });
    if (!ok) return;
    const before = state.status && state.status.t3 && state.status.t3.pid;
    const res = await api('/t3/restart', { body: {} });
    if (!res.ok) { Kit.toast(t('Could not restart {product}', { product: 'T3 Code' }), { tone: 'danger', detail: res.error }); return; }
    Kit.toast(t('Restarting {product}', { product: 'T3 Code' }), { tone: 'info' });
    const deadline = now() + 90_000;
    const watch = async () => {
      await loadStatus();
      const s = state.status || {};
      if (s.server && s.server.ok && s.t3 && s.t3.pid && s.t3.pid !== before) { Kit.toast(t('{product} is back', { product: 'T3 Code' })); return; }
      if (now() < deadline) setTimeout(watch, 1500);
      else Kit.toast(t('{product} has not come back yet', { product: 'T3 Code' }), { tone: 'danger', detail: t('Its log, in the container’s, says why.') });
    };
    setTimeout(watch, 1500);
  };

  const toolSheet = { layer: null };
  const spinnerNote = (text) => html`<div class="tc-combobox-note"><span class="tc-spinner tc-info" aria-hidden="true"></span>${text}</div>`;
  // A backend spec wraps after its colon and slashes, not mid-name.
  const pathBreaks = (text) => raw(Kit.esc(text).replace(/[:/]/g, '$&<wbr>'));
  const marked = (text, match) => match
    ? raw(Kit.esc(text.slice(0, match[0])) + '<mark>' + Kit.esc(text.slice(match[0], match[1])) + '</mark>' + Kit.esc(text.slice(match[1])))
    : text;

  /** The picker's options: registry matches, and the query itself when it is a usable backend spec. */
  const toolOptions = () => {
    const q = toolSheet.query.trim();
    const installed = new Map(((state.status && state.status.packages) || []).map((p) => [p.id, p]));
    const options = M.searchRegistry(ui.registry || [], q, 30).map(({ entry, match }) => ({
      kind: 'entry', entry, match, managed: M.managedOn(entry.name), installed: installed.get(entry.name) || null,
    }));
    const known = (ui.registry || []).some((e) => e.name === q || (e.aliases || []).includes(q));
    if (q && M.isToolSpec(q) && !known && !M.managedOn(q)) {
      // A spec reads as one ("npm:prettier"): offer it first. A bare word may
      // be a typo of a registry name: offer it after the matches.
      options[q.includes(':') ? 'unshift' : 'push']({ kind: 'spec', id: q });
    }
    return options;
  };

  const toolOption = (o, i) => {
    const selected = String(i === toolSheet.active);
    if (o.kind === 'spec') {
      return html`<li class="tc-option tc-option--rich" role="option" id="tool-opt-${i}" data-index="${i}" aria-selected="${selected}">
        <span class="tc-tile tc-tile--sm tc-tile--icon" aria-hidden="true">${icon('plus')}</span>
        <span class="tc-option-text"><span class="tc-option-name">${th('Use {code}', { code: html`<code>${o.id}</code>` })}</span><span class="tc-option-desc">${t('As a {mise} tool spec, installed from its backend', { mise: 'mise' })}</span></span></li>`;
    }
    const e = o.entry;
    const bins = (e.bins || []).filter((b) => b !== e.name);
    const meta = o.managed ? html`<span class="tc-option-meta"><span>${t('On {managed}', { managed: o.managed })}</span></span>`
      : o.installed ? html`<span class="tc-option-meta">${icon('check', 'tc-icon--xs')}<span>${o.installed.version || tc('status', 'Added')}</span></span>`
        : bins.length ? html`<span class="tc-option-meta tc-mono">${bins.slice(0, 2).map((b) => html`<span>${b}</span>`)}</span>` : '';
    return html`<li class="tc-option tc-option--rich" role="option" id="tool-opt-${i}" data-index="${i}" aria-selected="${selected}"${o.managed ? raw(' aria-disabled="true"') : ''}>
      <span class="tc-tile tc-tile--sm" style="--_tile: var(--id-toolchain)" aria-hidden="true">${M.monogram(e.name)}</span>
      <span class="tc-option-text"><span class="tc-option-name">${marked(e.name, o.match)}</span>${e.description ? html`<span class="tc-option-desc">${e.description}</span>` : ''}</span>${meta}</li>`;
  };

  // A backend spec to try, as a button that fills the search with it.
  const specExample = (spec) => html`<button class="tc-chip-btn" type="button" data-sheet="spec" data-spec="${spec}">${spec}</button>`;
  /** What to say when the search lists nothing: how to finish a half-typed spec, or that a spec works. */
  const noToolMatch = (q) => {
    const prefix = M.specPrefix(q);
    if (prefix) {
      return html`<div class="tc-combobox-note tc-combobox-note--stack" role="status"><span>${prefix.noun
        ? html`${th('Name the {type} after {code}, for example', { type: prefix.noun, code: html`<code>${prefix.backend}:</code>` })}`
        : html`${th('Name the tool after {code}.', { code: html`<code>${prefix.backend}:</code>` })}`}</span>${prefix.example ? html`<span class="tc-chips">${specExample(prefix.example)}</span>` : ''}</div>`;
    }
    return html`<div class="tc-combobox-note tc-combobox-note--stack" role="status"><span>${t('Nothing in {mise}’s registry matches. A backend spec works too, such as', { mise: 'mise' })}</span><span class="tc-chips">${M.SPEC_SAMPLES.map(specExample)}</span></div>`;
  };

  const toolPicker = () => {
    const options = toolOptions();
    const q = toolSheet.query.trim();
    const loading = !ui.registry && !registryLoad.error;
    return html`
      <div class="tc-combobox">
        <div class="tc-palette-input">${icon('search', 'tc-muted')}<input id="tool-q" role="combobox" aria-expanded="true" aria-controls="tool-list" aria-autocomplete="list" aria-activedescendant="${options.length ? 'tool-opt-' + toolSheet.active : ''}" placeholder="kubectl, terraform, json, npm:prettier…" autocomplete="off" spellcheck="false" autocapitalize="off"></div>
        ${loading ? spinnerNote(t('Loading {mise}’s registry…', { mise: 'mise' }))
          : options.length ? html`<ul class="tc-listbox tc-listbox--rich" id="tool-list" role="listbox" aria-label="${q ? t('Matching tools') : t('Suggested tools')}">${options.map(toolOption)}</ul>`
            : noToolMatch(q)}
      </div>
      <span class="tc-hint">${registryLoad.error ? t('{error}. A backend spec still works.', { error: registryLoad.error })
        : ui.registry ? (q ? tn(ui.registry.length, 'Search {count} tools by name, command or what they do.', 'Search {count} tools by name, command or what they do.') : tn(ui.registry.length, 'A few to start with. Search {count} tools by name, command or what they do.', 'A few to start with. Search {count} tools by name, command or what they do.')) : ''}</span>`;
  };

  // The sheet serves two things: adding a tool (or picking another release of
  // one already added), and picking a release of an agent. `target` says which
  // ('package' or 'harness'); everything below reads it rather than guessing.
  const sheetFacts = () => {
    const tool = toolSheet.tool;
    if (!tool) return null;
    return toolSheet.target === 'harness' ? harness(tool.id) : addedTool(tool.id);
  };
  const sheetCurrent = () => {
    const facts = sheetFacts();
    return facts ? facts.installedVersion || facts.version || null : null;
  };

  const toolDetails = (tool) => {
    if (toolSheet.target === 'harness') {
      // An agent needs no provenance: the catalogue pins where it comes from.
      // Say what the switch does instead.
      const current = sheetCurrent();
      const kept = ((sheetFacts() || {}).managedVersions || []).filter((v) => v !== current);
      return html`<span class="tc-hint">${current
        ? html`${th('On {version}. {product} switches to the release you pick once it is installed and runs; {current} keeps working until then.', { version: html`<span class="tc-mono">${current}</span>`, current, product: 'T3 Code' })}`
        : html`${t('{product} is pointed at the release you pick once it is installed and runs.', { product: 'T3 Code' })}`}${kept.length ? html` ${th('Also on the volume: {versions}.', { versions: html`<span class="tc-mono">${T3I18n.list(kept, { type: 'unit' })}</span>` })}` : ''}</span>
        ${tool.id === 'opencode' ? html`<span class="tc-hint">${t('Stable and Nightly support {openCode2} ({product} {version}+). Switching from v1 migrates {agent}’s database. Regular updates stay on the selected major version.', { openCode2: 'OpenCode 2', product: 'T3 Code', version: '0.1.2', agent: 'OpenCode' })}</span>` : ''}`;
    }
    const info = toolSheet.info;
    const bins = (info && info.bins && info.bins.length ? info.bins : tool.bins) || [];
    const rows = [
      [t('Source'), info ? html`<code>${pathBreaks(info.backend || tool.id)}</code>` : toolSheet.infoError ? html`<span class="tc-muted">${toolSheet.infoError}</span>` : html`<span class="tc-muted"><span class="tc-spinner tc-info" aria-hidden="true"></span> ${t('Asking {mise}…', { mise: 'mise' })}</span>`],
    ];
    if (info) rows.push([t('Downloads'), describeSecurity(info.security)]);
    if (bins.length) rows.push([t('Provides'), html`${bins.slice(0, 6).map((b, i) => html`${i ? ' ' : ''}<code>${b}</code>`)}${bins.length > 6 ? ungrouped(bins.length - 6, tn(bins.length - 6, ' and {count} more', ' and {count} more')) : ''}`]);
    const installed = addedTool(tool.id);
    const shadows = (info && info.shadows) || [];
    return html`
      <dl class="tc-kv tc-kv--sheet">${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>
      ${installed && installed.version && toolSheet.mode !== 'version' ? html`<span class="tc-hint">${t('{name} {version} is already added. Installing switches it to the release below.', { name: tool.name, version: installed.version })}</span>` : ''}
      ${shadows.length ? html`<span class="tc-hint">${t('The image already has {list}. Once added, this one comes first in terminals and for agents.', { list: listOf(shadows) })}</span>` : ''}`;
  };

  const releaseOf = (version) => (toolSheet.releases || []).find((r) => r.version === version) || null;
  const releaseAgeText = () => {
    const ms = state.status && state.status.releaseAgeMs;
    return Number.isFinite(ms) && ms > 0 ? M.duration(ms / 1000) : t('a day');
  };

  /** The labels beside one release in the list: newest, installed, on the volume, how new. */
  const releaseMeta = (r) => {
    const facts = sheetFacts() || {};
    const current = sheetCurrent();
    const tags = [];
    if (r.supported === false) tags.push(t('too old for {brand}', { brand: 'T3' }));
    else if (r.waiting) tags.push(r.releasedAt ? t('out {time}', { time: M.relTime(r.releasedAt, now()) }) : tc('status', 'new'));
    else if (r.prerelease) tags.push(tc('status', 'preview'));
    if (r.requiresNightly) tags.push(t('requires Nightly'));
    if (r.minimumT3Version) tags.push('T3 Code ' + r.minimumT3Version + '+');
    if (r.version === toolSheet.offered) tags.push(tc('status', 'newest'));
    if (r.version === current) tags.push(tc('status', 'installed'));
    else if ((facts.managedVersions || []).includes(r.version)) tags.push(t('on the volume'));
    return tags.length ? html`<span class="tc-option-meta">${tags.map((tag) => html`<span>${tag}</span>`)}</span>` : '';
  };

  const versionPicker = () => {
    const list = toolSheet.releases;
    const q = toolSheet.versionQuery.trim();
    const filtered = M.matchReleases(list, q).slice(0, 80);
    const exact = q ? M.resolveRelease(list, q) : null;
    const picked = exact ? releaseOf(exact) : null;
    const typedPrefix = q && exact && exact !== q;
    const hint = q && !M.isVersionSpec(q) ? { err: true, text: t('That is not a version {mise} can install.', { mise: 'mise' }) }
      : noSuchRelease(q) ? { err: true, text: toolSheet.offered ? t('None of its releases starts with {prefix}. The newest is {version}.', { prefix: q, version: toolSheet.offered }) : t('None of its releases starts with {prefix}.', { prefix: q }) }
        : picked && picked.supported === false ? { err: true, text: t('{version} is older than {product} supports.', { version: picked.version, product: 'T3 Code' }) }
          : picked && picked.waiting ? { text: t('{version} came out {time}. {mise} offers a release as the newest once it has been out {age}, in case it is pulled; naming it installs it now.', { version: picked.version, time: picked.releasedAt ? M.relTime(picked.releasedAt, now()) : t('recently'), age: releaseAgeText(), mise: 'mise' }) }
            : typedPrefix ? { text: t('Installs {version}, the newest {prefix} release {mise} offers, recorded exactly.', { version: exact, prefix: q, mise: 'mise' }) }
              : { text: list ? tn(list.length, '{count} releases. Pick one, or type a prefix to take the newest under it.', '{count} releases. Pick one, or type a prefix to take the newest under it.') : t('Pick one, or type a prefix to take the newest under it.') };
    return html`
      <div class="tc-combobox">
        <div class="tc-palette-input">${icon('history', 'tc-muted')}<input id="ver-q" class="tc-mono" role="combobox" aria-expanded="true" aria-controls="ver-list" aria-autocomplete="list" aria-activedescendant="${filtered.length ? 'ver-opt-' + toolSheet.versionActive : ''}" aria-label="${t('Version')}" placeholder="${toolSheet.offered ? t('{version}, or a prefix', { version: toolSheet.offered }) : t('{version}, or a prefix like {version2}', { version: '1.8.2', version2: '3.12' })}" autocomplete="off" spellcheck="false" autocapitalize="off"></div>
        ${!list && !toolSheet.versionsError ? spinnerNote(t('Asking {mise} for releases…', { mise: 'mise' }))
          : toolSheet.versionsError ? html`<div class="tc-combobox-note">${t('{versionsError}. Type a version instead.', { versionsError: toolSheet.versionsError })}</div>`
            : filtered.length ? html`<ul class="tc-listbox tc-listbox--releases" id="ver-list" role="listbox" aria-label="${t('Releases')}">${filtered.map((r, i) => html`
              <li class="tc-option" role="option" id="ver-opt-${i}" data-version="${r.version}" aria-selected="${String(i === toolSheet.versionActive)}"${r.supported === false ? raw(' aria-disabled="true"') : ''}><span class="tc-mono">${r.version}</span>${releaseMeta(r)}</li>`)}</ul>`
              : ''}
      </div>
      <span class="${cx('tc-hint', hint.err && 'tc-hint--err')}">${hint.text}</span>
      ${toolSheet.versionsWarning ? html`<span class="tc-hint tc-hint--err">${toolSheet.versionsWarning}</span>` : ''}`;
  };

  /**
   * The release to highlight: the one a typed version installs, or with
   * nothing typed, the newest mise offers - never one it is still holding back.
   */
  const activeRelease = (query) => {
    const q = String(query || '').trim();
    if (q) return M.releaseIndex(M.matchReleases(toolSheet.releases, q), q);
    return Math.max(0, (toolSheet.releases || []).findIndex((r) => r.version === toolSheet.offered));
  };

  /** A typed release or prefix that none of the listed releases starts with. */
  const noSuchRelease = (version) => Boolean(toolSheet.releases && version && !M.resolveRelease(toolSheet.releases, version));

  /** The release the sheet would install now: '' for the newest, or what was picked or typed. */
  const chosenVersion = () => (toolSheet.versionMode === 'pick' ? (toolSheet.version || toolSheet.versionQuery).trim() : '');

  /** Exactly what Install installs: a typed prefix resolved, or what was typed when the list could not load. */
  const exactChoice = () => {
    const version = chosenVersion();
    if (toolSheet.versionMode !== 'pick') return toolSheet.offered || '';
    return M.resolveRelease(toolSheet.releases, version) || version;
  };

  const toolSheetBody = () => {
    const tool = toolSheet.tool;
    const agent = toolSheet.target === 'harness';
    const editing = toolSheet.mode === 'version';
    const mode = toolSheet.versionMode;
    const newest = toolSheet.offered;
    const version = chosenVersion();
    const exact = exactChoice();
    const unsupported = mode === 'pick' && releaseOf(exact) && releaseOf(exact).supported === false;
    const canInstall = Boolean(tool) && !toolSheet.saving && !unsupported
      && (mode === 'latest' || (M.isVersionSpec(version) && !noSuchRelease(version)));
    // The button names the exact release: a typed prefix shows what it resolves to.
    const label = !tool ? tc('button', 'Install') : exact ? t('Install {name} {version}', { name: tool.name, version: exact }) : t('Install {name}', { name: tool.name });
    const headTile = agent && tool ? tile(Object.assign({ mono: tool.id.slice(0, 2).toUpperCase(), hue: '--id-toolchain' }, M.AGENTS[tool.id]), 'lg')
      : tool ? html`<span class="tc-tile tc-tile--lg" style="--_tile: var(--id-toolchain)" aria-hidden="true">${M.monogram(tool.name)}</span>`
        : html`<span class="tc-tile tc-tile--lg tc-tile--icon" aria-hidden="true">${icon('plus')}</span>`;
    return html`
      <div class="tc-sheet-head">
        ${headTile}
        <div class="tc-sheet-head-text"><h2 class="tc-sheet-title" id="tool-title">${editing && tool ? t('Install a specific version of {name}', { name: tool.name }) : tc('button', 'Add a tool')}</h2>
          <span class="tc-small tc-muted">${agent ? t('Pinned to the exact release you pick, from {mise}', { mise: 'mise' }) : editing ? t('Pinned to the exact release you pick') : t('From {mise}’s registry, pinned to an exact release', { mise: 'mise' })}</span></div>
        <span class="tc-spacer"></span>
        <button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-sheet="close" aria-label="${tc('button', 'Close')}">${icon('x')}</button>
      </div>
      <div class="tc-sheet-body">
        ${editing ? '' : html`<div class="tc-sheet-step" data-state="${tool ? 'done' : 'active'}"><span class="tc-step-mark">${tool ? icon('check') : displayNumber(1)}</span><div class="tc-sheet-step-body">
          ${tool ? html`<span class="tc-sheet-step-title">${t('Tool')}</span>
            <div class="tc-tool-picked"><div class="tc-tool-picked-text"><span class="tc-row-name">${tool.name}</span>${tool.description ? html`<span class="tc-small tc-muted">${tool.description}</span>` : ''}</div>
              <button class="tc-btn tc-btn--ghost tc-btn--xs" type="button" data-sheet="change">${tc('button', 'Change')}</button></div>
            ${toolDetails(tool)}`
          : html`<label class="tc-sheet-step-title" for="tool-q">${t('Tool')}</label>${toolPicker()}`}
        </div></div>`}
        ${editing && tool ? toolDetails(tool) : ''}
        ${tool ? html`<div class="tc-sheet-step" data-state="active"><span class="tc-step-mark">${displayNumber(editing ? 1 : 2)}</span><div class="tc-sheet-step-body">
          <span class="tc-sheet-step-title" id="ver-label">${t('Version')}</span>
          ${editing ? '' : html`<div class="tc-seg tc-seg--fill" role="group" aria-labelledby="ver-label">
            <button type="button" aria-pressed="${String(mode === 'latest')}" data-sheet="ver-latest">${t('Newest')}${newest ? html` <span class="tc-mono">${newest}</span>` : ''}</button>
            <button type="button" aria-pressed="${String(mode === 'pick')}" data-sheet="ver-pick">${t('Choose a version')}</button></div>`}
          ${mode === 'pick' ? versionPicker()
            : html`<span class="tc-hint">${newest ? t('{mise}’s newest release, recorded exactly; Update moves it on later.', { mise: 'mise' })
              : toolSheet.versionsError ? t('{mise} resolves its newest release when it installs.', { mise: 'mise' }) : t('Looking up the newest release…')}</span>`}
        </div></div>` : ''}
        ${toolSheet.error ? html`<p class="tc-hint tc-hint--err" role="alert">${toolSheet.error}</p>` : ''}
      </div>
      <div class="tc-sheet-foot">
        <button class="tc-btn tc-btn--ghost" type="button" data-sheet="close">${tc('button', 'Cancel')}</button>
        <button class="tc-btn tc-btn--primary" type="submit" data-key="tool-install"${canInstall ? '' : raw(' disabled')}>${toolSheet.saving ? html`<span class="tc-spinner" aria-hidden="true"></span>${tc('status', 'Starting')}` : html`${icon('download')}${label}`}</button>
      </div>`;
  };

  const renderToolSheet = () => { if (toolSheet.layer) toolSheet.layer.render(); };
  const focusIn = (selector) => {
    const el = toolSheet.layer && toolSheet.layer.panel.querySelector(selector);
    if (el) el.focus({ preventScroll: true });
  };

  /** Take a tool: look up where it comes from and what releases it has, in parallel. */
  const selectTool = (tool) => {
    const draft = toolSheet.target === 'harness' ? versionDrafts.get(tool.id) || '' : '';
    Object.assign(toolSheet, {
      tool, info: null, infoError: null, releases: null, offered: null, versionsError: null, versionsWarning: null,
      versionMode: toolSheet.mode === 'version' ? 'pick' : 'latest', versionQuery: draft, version: '', versionActive: 0, error: null,
    });
    renderToolSheet();
    const id = tool.id;
    const agent = toolSheet.target === 'harness';
    if (!agent) {
      api('/packages/info?id=' + encodeURIComponent(id)).then((res) => {
        if (!toolSheet.tool || toolSheet.tool.id !== id) return;
        if (res.ok) toolSheet.info = res.data;
        else toolSheet.infoError = res.error;
        renderToolSheet();
      });
    }
    api((agent ? '/harnesses/versions?id=' : '/packages/versions?id=') + encodeURIComponent(id)).then((res) => {
      if (!toolSheet.tool || toolSheet.tool.id !== id) return;
      if (res.ok) {
        toolSheet.releases = res.data.releases || [];
        toolSheet.offered = res.data.latest || null;
        if (agent && tool.id === 'opencode' && res.data.degraded?.length) {
          toolSheet.versionsWarning = t('{list} releases could not be loaded. Try reopening this picker.', { list: listOf(res.data.degraded.map((item) => item.tool === 'npm:@opencode/cli' ? 'OpenCode 2' : 'OpenCode 1')) });
        }
        toolSheet.versionActive = activeRelease(toolSheet.versionQuery);
      } else {
        toolSheet.versionsError = res.error || t('{mise} could not list its releases', { mise: 'mise' });
      }
      renderToolSheet();
    });
    focusIn(toolSheet.mode === 'version' ? '#ver-q' : '[data-key="tool-install"]');
    const input = toolSheet.layer && toolSheet.layer.panel.querySelector('#ver-q');
    if (input && draft) input.value = draft;
  };

  const toolFromEntry = (entry) => ({ id: entry.name, name: entry.name, description: entry.description || '', bins: entry.bins || [] });
  const chooseOption = (index) => {
    const option = toolOptions()[index];
    if (!option || option.managed) return;
    selectTool(option.kind === 'spec'
      ? { id: option.id, name: M.toolName(option.id), description: '', bins: [] }
      : toolFromEntry(option.entry));
  };

  const submitTool = async () => {
    const tool = toolSheet.tool;
    if (!tool || toolSheet.saving) return;
    const agent = toolSheet.target === 'harness';
    const version = chosenVersion();
    if (toolSheet.versionMode === 'pick' && (!M.isVersionSpec(version) || noSuchRelease(version))) {
      toolSheet.error = t('Pick a release, or type one such as {version} or a prefix such as {version2}.', { version: '1.8.2', version2: '3.12' });
      renderToolSheet();
      focusIn('#ver-q');
      return;
    }
    if (agent && tool.id === 'opencode') {
      const current = sheetCurrent() || '';
      const target = exactChoice();
      const toV2 = /^2\./.test(target) && !/^2\./.test(current);
      const toV1 = /^1\./.test(target) && /^2\./.test(current);
      if (toV2 || toV1) {
        const confirmed = await Kit.confirm({
          title: toV2 ? t('Install {openCode2}?', { openCode2: 'OpenCode 2' }) : t('Switch back to {openCode1}?', { openCode1: 'OpenCode 1' }),
          body: toV2
            ? t('Requires {product} {version} or newer. Stop running {agent} sessions before switching. {openCode2} converts its shared database on first use.', { product: 'T3 Code', version: '0.1.2', agent: 'OpenCode', openCode2: 'OpenCode 2' })
            : t('Stop running {agent} sessions before switching. Installing {openCode1} does not restore a database or configuration converted by {openCode2}.', { agent: 'OpenCode', openCode1: 'OpenCode 1', openCode2: 'OpenCode 2' }),
          consequences: [
            { icon: 'shield-check', text: t('Keep a backup of your {agent} data before switching', { agent: 'OpenCode' }) },
            { icon: 'info', text: t('{openCode1} and 2 must not run together against the same data', { openCode1: 'OpenCode 1' }) },
          ],
          confirm: toV2 ? t('Install {openCode2}', { openCode2: 'OpenCode 2' }) : t('Install {openCode1}', { openCode1: 'OpenCode 1' }),
        });
        if (!confirmed) return;
      }
    }
    toolSheet.saving = true;
    toolSheet.error = null;
    renderToolSheet();
    // An agent is installed at an exact release, so a typed prefix goes as
    // the release it resolves to; an added tool's resolves on the server.
    const facts = sheetFacts();
    const res = agent
      ? await callLifecycle('harness', facts && facts.installed ? 'update' : 'install', tool.id, exactChoice() || undefined)
      : await callLifecycle('package', 'install', tool.id, version || undefined);
    toolSheet.saving = false;
    if (res.ok || res.status === 202) {
      if (toolSheet.layer) toolSheet.layer.close('saved');
      if (!agent && state.route === 'services') {
        const pending = pendingOps.get('package:' + tool.id);
        if (pending) pending.fromPlugins = true;
        else if (addedTool(tool.id)?.installed) servicesUI.toolInstalled(tool.id);
      } else if (!agent && state.route !== 'toolchains') go('toolchains');
      return;
    }
    // Refused before it started (a name managed elsewhere, a version mise
    // does not have): say so here, where it can be fixed.
    notices.delete((agent ? 'harness:' : 'package:') + tool.id);
    toolSheet.error = res.error || t('Could not install {name}', { name: tool.name });
    renderToolSheet();
  };

  /**
   * Open the sheet: empty, on a tool (`id`, from a suggestion or the palette),
   * on an added tool to pick another release (`mode: 'version'`), or on an
   * agent to pick one of its releases (`target: 'harness'`).
   */
  const openToolSheet = ({ id, mode, trigger, target = 'package' } = {}) => {
    if (toolSheet.layer) return;
    const agent = target === 'harness';
    Object.assign(toolSheet, { target, mode: agent ? 'version' : mode || 'add', query: '', active: 0, tool: null, saving: false, error: null, versionMode: 'latest' });
    const plugin = !agent && state.route === 'services';
    toolSheet.layer = Kit.open({
      kind: plugin ? 'center' : 'sheet',
      panel: { tag: 'form', class: plugin ? 'tc-dialog tc-service-editor' : 'tc-sheet ' + (Kit.isPhone() ? 'tc-sheet--bottom' : 'tc-sheet--inset'), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'tool-title', novalidate: true },
      returnTo: trigger,
      backdrop: 'ignore',
      render: toolSheetBody,
      focus: agent ? '#ver-q' : '#tool-q',
      onClose: () => { toolSheet.layer = null; },
    });
    const panel = toolSheet.layer.panel;
    if (agent) {
      selectTool({ id, name: nameOf('harness', id), description: '', bins: [] });
    } else {
      // A tool already added needs nothing from the registry to be picked; a
      // name from a suggestion or the palette is looked up there first.
      const existing = id ? addedTool(id) : null;
      if (existing) selectTool({ id, name: existing.name, description: existing.description || '', bins: existing.bins || [] });
      loadRegistry().then(() => {
        if (!toolSheet.layer) return;
        if (id && !toolSheet.tool) {
          const entry = (ui.registry || []).find((e) => e.name === id || (e.aliases || []).includes(id));
          selectTool(entry ? toolFromEntry(entry) : { id, name: M.toolName(id), description: '', bins: [] });
        } else {
          renderToolSheet();
        }
      });
    }

    const moveActive = (field, count, delta) => {
      if (!count) return;
      toolSheet[field] = (toolSheet[field] + delta + count) % count;
      renderToolSheet();
      const id = field === 'active' ? '#tool-opt-' + toolSheet.active : '#ver-opt-' + toolSheet.versionActive;
      const el = panel.querySelector(id);
      if (el) el.scrollIntoView({ block: 'nearest' });
    };
    const takeRelease = (value) => {
      if (releaseOf(value) && releaseOf(value).supported === false) return false;
      toolSheet.version = value;
      toolSheet.versionQuery = value;
      if (toolSheet.target === 'harness') versionDrafts.set(toolSheet.tool.id, value);
      const input = panel.querySelector('#ver-q');
      if (input) input.value = value;
      toolSheet.error = null;
      renderToolSheet();
      return true;
    };
    panel.addEventListener('input', (e) => {
      if (e.target.id === 'tool-q') {
        toolSheet.query = e.target.value;
        toolSheet.active = 0;
        renderToolSheet();
        const list = panel.querySelector('#tool-list');
        if (list) list.scrollTop = 0;
      } else if (e.target.id === 'ver-q') {
        toolSheet.versionQuery = e.target.value;
        toolSheet.version = '';
        // A typed draft for an agent survives closing the sheet and polls.
        if (toolSheet.target === 'harness') versionDrafts.set(toolSheet.tool.id, e.target.value);
        // Highlight the release this would install, wherever it sits.
        toolSheet.versionActive = activeRelease(e.target.value);
        toolSheet.error = null;
        renderToolSheet();
        const el = panel.querySelector('#ver-opt-' + toolSheet.versionActive);
        if (el) el.scrollIntoView({ block: 'nearest' });
      }
    });
    panel.addEventListener('keydown', (e) => {
      if (e.target.id === 'tool-q') {
        const count = panel.querySelectorAll('#tool-list .tc-option').length;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); moveActive('active', count, e.key === 'ArrowDown' ? 1 : -1); }
        else if (e.key === 'Enter') { e.preventDefault(); chooseOption(toolSheet.active); }
      } else if (e.target.id === 'ver-q') {
        const options = [...panel.querySelectorAll('#ver-list .tc-option')];
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); moveActive('versionActive', options.length, e.key === 'ArrowDown' ? 1 : -1); }
        else if (e.key === 'Enter') {
          e.preventDefault();
          // Enter takes the highlighted release, then a second Enter installs
          // it; one already typed out in full installs at once.
          const pick = options[toolSheet.versionActive];
          const value = pick ? pick.getAttribute('data-version') : '';
          if (pick && toolSheet.version !== value && toolSheet.versionQuery.trim() !== value) takeRelease(value);
          else submitTool();
        }
      }
    });
    panel.addEventListener('click', (e) => {
      const option = e.target.closest('#tool-list .tc-option');
      if (option) { chooseOption(Number(option.getAttribute('data-index'))); return; }
      const release = e.target.closest('#ver-list .tc-option');
      if (release) {
        if (takeRelease(release.getAttribute('data-version'))) focusIn('[data-key="tool-install"]');
        return;
      }
      const action = e.target.closest('[data-sheet]');
      if (!action) return;
      const what = action.getAttribute('data-sheet');
      if (what === 'spec') {
        // An example spec: into the search, offered at the top, ready for Enter.
        toolSheet.query = action.getAttribute('data-spec');
        toolSheet.active = 0;
        renderToolSheet();
        const input = panel.querySelector('#tool-q');
        if (input) {
          input.value = toolSheet.query;
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
        }
        return;
      }
      if (what === 'close') toolSheet.layer.close('cancel');
      else if (what === 'change') {
        Object.assign(toolSheet, { tool: null, info: null, releases: null, offered: null, error: null });
        renderToolSheet();
        const input = panel.querySelector('#tool-q');
        if (input) { input.value = toolSheet.query; input.focus(); }
      } else if (what === 'ver-latest') {
        toolSheet.versionMode = 'latest';
        toolSheet.error = null;
        renderToolSheet();
      } else if (what === 'ver-pick') {
        toolSheet.versionMode = 'pick';
        renderToolSheet();
        focusIn('#ver-q');
      }
    });
    panel.addEventListener('submit', (e) => {
      e.preventDefault();
      submitTool();
    });
  };

  // ------------------------------------------------------------- commands --
  const rowFor = (target, id) => (target === 'harness' ? M.agentRows(state.status, ui, now())
    : target === 'package' ? M.packageRows(state.status, ui, now())
    : target === 'context-agentsmd' ? [M.contextAgentsMdRow(state.status)]
      : [...M.toolchainRows(state.status, ui, now()), ...M.sourceControlRows(state.status, ui, now())]).find((r) => r.id === id);

  const deviceRename = { layer: null, device: null, label: '', initial: '', saving: false, error: null, invalid: false };
  const deviceRenameChanged = () => deviceRename.label.trim() !== deviceRename.initial.trim();
  const deviceRenameBody = () => html`
    <div class="tc-dialog-body tc-device-rename-body">
      <div class="tc-device-rename-head"><div><h2 class="tc-dialog-title" id="device-title">${t('Rename device')}</h2><p class="tc-dialog-desc" id="device-desc">${t('Choose a name you can recognise.')}</p></div><button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-device-close aria-label="${tc('button', 'Close')}"${deviceRename.saving ? raw(' disabled') : ''}>${icon('x')}</button></div>
      <div class="tc-device-rename-context" id="device-current"><span class="tc-tile tc-tile--icon" aria-hidden="true">${icon(deviceRename.device.icon)}</span><div class="tc-row-main"><span class="tc-device-rename-name" title="${deviceRename.device.name}">${deviceRename.device.name}</span><span class="tc-status">${deviceRename.device.kind}</span></div></div>
      <div class="tc-field">
        <div class="tc-device-rename-label"><label class="tc-label" for="device-label">${t('Device label')}</label><span class="tc-hint" id="device-count" aria-label="${t('{count} of {limit} characters', { count: displayNumber(deviceRename.label.length), limit: displayNumber(64) })}">${displayNumber(deviceRename.label.length)} / ${displayNumber(64)}</span></div>
        <input id="device-label" name="label" class="tc-input" value="${deviceRename.label}" maxlength="64" placeholder="${t('e.g. Work phone')}" autocomplete="off" spellcheck="false" aria-invalid="${String(deviceRename.invalid)}" aria-describedby="device-hint device-count${deviceRename.error ? ' device-error' : ''}"${deviceRename.saving ? raw(' disabled') : ''}>
        <span class="tc-hint" id="device-hint">${t('Leave blank to use the original device name.')}</span>
        ${deviceRename.error ? html`<div class="tc-device-rename-error" id="device-error" role="alert">${icon('circle-alert')}<span>${deviceRename.error}</span></div>` : ''}
      </div>
    </div>
    <div class="tc-dialog-foot tc-device-rename-foot"><button class="tc-btn tc-btn--ghost" type="button" data-device-close${deviceRename.saving ? raw(' disabled') : ''}>${tc('button', 'Cancel')}</button><button class="tc-btn tc-btn--primary" type="submit" data-key="device-save"${deviceRename.saving || !deviceRenameChanged() ? raw(' disabled') : ''}>${deviceRename.saving ? html`<span class="tc-spinner" aria-hidden="true"></span>${tc('status', 'Saving')}` : t('Save changes')}</button></div>`;

  const openDeviceRename = (id, trigger) => {
    if (deviceRename.layer || access.pending('session', id)) return;
    closeAccessNotice();
    const device = M.deviceRows((state.status || {}).sessions, now()).find((row) => row.id === id);
    if (!device) { accessToast(t('This device is no longer paired.'), { tone: 'info' }); return; }
    Object.assign(deviceRename, { device, label: device.label, initial: device.label, saving: false, error: null, invalid: false });
    const layer = Kit.open({
      kind: 'center',
      panel: { tag: 'form', class: 'tc-dialog tc-device-rename', role: 'dialog', 'aria-modal': 'true', 'aria-busy': 'false', 'aria-labelledby': 'device-title', 'aria-describedby': 'device-desc device-current', novalidate: true },
      returnTo: trigger,
      backdrop: 'close',
      render: deviceRenameBody,
      focus: '#device-label',
      onEscape: () => { if (!deviceRename.saving) layer.close('escape'); },
      onClose: () => { deviceRename.layer = null; },
    });
    deviceRename.layer = layer;
    const panel = layer.panel;
    const renderForm = () => {
      layer.render();
      panel.setAttribute('aria-busy', String(deviceRename.saving));
      layer.el.querySelector('.tc-backdrop').inert = deviceRename.saving;
    };
    panel.querySelector('#device-label').select();
    panel.addEventListener('click', (event) => {
      if (!deviceRename.saving && event.target.closest('[data-device-close]')) layer.close('cancel');
    });
    panel.addEventListener('input', (event) => {
      if (event.target.id !== 'device-label' || deviceRename.saving) return;
      deviceRename.label = event.target.value;
      deviceRename.error = null;
      deviceRename.invalid = false;
      renderForm();
    });
    panel.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (deviceRename.saving || !deviceRenameChanged()) return;
      const operation = access.begin('session', id, t('Saving name…'));
      if (!operation) return;
      const label = panel.querySelector('#device-label').value.trim();
      deviceRename.saving = true;
      deviceRename.error = null;
      deviceRename.invalid = false;
      renderForm();
      render();
      Kit.announce(t('Saving device name.'));
      const res = await api('/devices/rename', { body: { id, label } });
      access.finish(operation, res.ok ? { session: res.data.session } : { error: res.error });
      if (res.ok) {
        if (state.status) state.status = access.reconcile(state.status, state.status);
        loadStatus();
        accessToast(res.data.label ? t('Device renamed') : t('Original device name restored'));
      }
      render();
      if (deviceRename.layer !== layer) {
        if (!res.ok) accessToast(res.error, { tone: 'danger' });
        return;
      }
      deviceRename.saving = false;
      if (!res.ok) { deviceRename.error = res.error; deviceRename.invalid = res.status === 400; renderForm(); panel.querySelector('#device-label').focus(); return; }
      layer.close('saved');
    });
  };

  const confirmRevoke = async (kind, id) => {
    closeAccessNotice();
    const operation = access.begin(kind, id, t('Awaiting confirmation…'));
    if (!operation) return;
    const s = state.status || {};
    let label = id;
    if (kind === 'session') {
      const c = (s.sessions || []).find((x) => x.sessionId === id);
      label = c ? M.deviceName(c) : t('this device');
    } else {
      const l = (s.pairings || []).find((x) => x.id === id);
      label = (l && l.label) || t('Unlabelled');
    }
    const ok = await Kit.confirm(kind === 'session'
      ? { title: t('Revoke {label}?', { label }), body: t('{label} loses access immediately and has to be paired again with a new link.', { label }), confirm: tc('button', 'Revoke') }
      : { title: t('Revoke this link?'), body: t('“{label}” has not been used yet. Revoking it means the link stops working.', { label }), confirm: t('Revoke link') });
    if (!ok) { access.finish(operation); render(); return; }
    operation.verb = kind === 'session' ? t('Revoking access…') : t('Revoking link…');
    render();
    Kit.announce(operation.verb);
    const res = await api('/revoke', { body: { kind, id } });
    access.finish(operation, res.ok ? { removed: true } : { error: res.error });
    if (res.ok) {
      if (state.status) state.status = access.reconcile(state.status, state.status);
      if (kind === 'pairing' && pair.minted?.id === id) pair.minted.outcome = 'revoked';
    }
    render();
    if (!res.ok) { accessToast(t('Could not revoke'), { tone: 'danger', detail: res.error }); return; }
    // Disabling then removing the trigger can leave keyboard focus on body.
    // Move it to another item (or the section heading), unless the user has
    // already moved on to another control while the request was in flight.
    if (document.activeElement === document.body) {
      const heading = $(kind === 'session' ? 'paired-title' : 'links-title') || $('pair-title');
      const next = heading?.closest('section')?.querySelector('button:not([disabled])') || heading;
      if (next) { if (next === heading) next.tabIndex = -1; next.focus({ preventScroll: true }); }
    }
    accessToast(kind === 'session' ? t('Revoked {label}', { label }) : t('Link revoked'));
    await loadStatus();
  };

  const COMMANDS = {
    'storage.clean': (a) => storageUI.clean(a.id),
    'storage.refresh': () => storageUI.refresh(),
    'storage.preferences': () => storageUI.preferences(),
    'storage.schedule': () => storageUI.artifacts(true),
    'storage.artifacts': () => storageUI.artifacts(),
    'storage.versions': () => storageUI.reviewVersions(),
    'storage.unreadable': () => storageUI.unreadable(),
    'storage.details': () => storageUI.toggle(),
    'plugins.refresh': () => pluginsUI.refresh(),
    'plugins.add': () => pluginsUI.add(),
    'plugins.open': a => pluginsUI.open(a.id),
    'plugins.locations': a => pluginsUI.locations(a.id, a.provider),
    'plugins.filter': (a, el) => pluginsUI.filter(el),
    'plugins.view-menu': (a, el) => pluginsUI.viewMenu(el),
    'plugins.show': a => pluginsUI.show(a.id),
    'plugins.agent': a => pluginsUI.agent(a.provider),
    'plugins.layout': a => pluginsUI.layout(a.id),
    'plugins.group': a => pluginsUI.group(a.id),
    'plugins.bundled': () => pluginsUI.toggleBundled(),
    'plugins.clear': () => pluginsUI.clear(),
    'plugins.update': a => pluginsUI.update(a.id),
    'plugins.state': a => pluginsUI.state(a.id),
    'plugins.copy': a => pluginsUI.copy(a.id, a.provider),
    'plugins.check-updates': () => pluginsUI.checkUpdates(),
    'skills.check-updates': () => skillsUI.checkUpdates(),
    'skills.refresh': () => skillsUI.refresh(),
    'skills.hooks': a => skillsUI.hooks(a.id),
    'skills.show': a => skillsUI.show(a.id),
    'skills.view-menu': (a, el) => skillsUI.viewMenu(el),
    'skills.all-agents': () => skillsUI.allAgents(),
    'skills.layout': a => skillsUI.layout(a.id),
    'skills.update': a => skillsUI.update(a.id),
    'skills.check-one': a => skillsUI.checkOne(a.id),
    'skills.review-updates': () => skillsUI.reviewUpdates(),
    'skills.bundled': () => skillsUI.toggleBundled(),
    'skills.unified': () => skillsUI.toggleUnified(),
    'skills.unified-off': () => skillsUI.unifiedOff(),
    'skills.view': (a) => skillsUI.view(a.id),
    'skills.add': () => skillsUI.add(),
    'skills.import': () => skillsUI.install(),
    'skills.edit': (a) => skillsUI.view(a.id, true),
    'skills.state': (a) => skillsUI.setState(a.id, a.provider),
    'skills.policy': (a, el) => skillsUI.policyMenu(a.id, a.provider, el),
    'skills.menu': (a, el) => skillsUI.menu(a.id, el),
    'skills.filter': (a, el) => skillsUI.filter(el),
    'skills.agent': (a) => skillsUI.select(a.provider || ''),
    'skills.attention': () => skillsUI.attention(),
    'skills.clear': () => skillsUI.clear(),
    'skills.columns': (a, el) => skillsUI.columns(el),
    'skills.group': (a) => skillsUI.group(a.id),
    'skills.copy': (a) => skillsUI.copy(a.id, a.provider),
    'skills.copy-group': (a) => skillsUI.copyGroup(a.id),
    'gateways.add': () => go('gateways/new'),
    'mcp.refresh': () => mcpUI.refresh(),
    'mcp.view': (a) => mcpUI.view(a.id, a.provider),
    'mcp.add': () => mcpUI.add(),
    'mcp.cell': (a, el) => mcpUI.cellMenu(a.id, a.provider, el),
    'mcp.agent': (a, el) => mcpUI.agentMenu(el),
    'mcp.filter': (a) => mcpUI.filterAgent(a.provider || ''),
    'mcp.attention': () => mcpUI.attention(),
    'mcp.columns': (a, el) => mcpUI.columnsMenu(el),
    'mcp.group': (a) => mcpUI.group(a.id),
    'mcp.share': (a) => mcpUI.share(a.id, a.provider),
    'mcp.link': (a) => mcpUI.toggle(a.provider, a.id),
    'mcp.apply': (a) => mcpUI.apply(a.provider, a.id),
    'storage.goto': () => go('storage'),
    refresh: () => { loadStatus(); loadPorts(); },
    goto: (a) => go(a.route),
    copy: (a, el) => Kit.copy(a.text, el, a.toast),
    theme: (a) => setTheme(a.mode),
    'theme.cycle': () => setTheme({ system: 'light', light: 'dark', dark: 'system' }[themeMode()]),
    palette: () => openPalette(),
    // Inside T3 Code, T3 Code is right behind the dialog.
    'open.t3': () => (EMBED ? toHost('close') : window.open(t3Url(), '_blank', 'noopener')),
    'embed.close': () => leaveHost('close'),
    'embed.back': () => leaveHost('back'),
    'embed.settings': (a) => { if (TAB && /^\/settings\/[a-z0-9-]+$/.test(a.path)) return leaveHost('settings', { path: a.path }); },
    'embed.pages': (_, el) => { if (TAB) pageMenu(el); },
    lock: async () => {
      await fetch(BASE + '/logout', { method: 'POST', credentials: 'same-origin', redirect: 'manual' }).catch(() => {});
      locked = true;
      // Keeps ?embed=t3, so inside T3 Code the key is asked for in the dialog.
      location.replace(BASE + '/' + location.search);
    },
    diagnostics: (a, el) => {
      const report = M.redactedDiagnostics(state.status, state.ports, { console: { base: BASE || '/', route: state.route, viewport: innerWidth + 'x' + innerHeight } });
      Kit.copy(JSON.stringify(report, null, 2), el && el.closest('[data-cmd]'), t('Diagnostics copied'));
    },
    // One check for everything: the agents and tools, and T3 Code's own release.
    'updates.check': (a, el) => {
      if (el && el.getAttribute('aria-disabled') === 'true') return;
      if (state.route !== 'updates') go('updates');
      requestUpdateCheck();
      checkRuntime({ quiet: true });
    },
    'updates.failures': (a, el) => openUpdateChecks(null, el),
    'updates.all': () => updateAll('all'),
    'row.error': (a, el) => {
      const row = rowFor(a.target, a.id);
      const error = row && M.rowError(row, a.source);
      if (!error) return;
      openErrorDetails({ ...error, description: t('{error}. Full diagnostic from the last operation:', { error: error.text }) }, el);
    },
    'setup.errors': (a, el) => {
      const failures = M.setupFailures(state.status);
      if (!failures.length) return;
      const detail = failures.map((item) => (item.name || item.id) + '\n' + (item.error || (item.state === 'pending' ? t('Not attempted before first start stopped.') : t('The installer returned no further details.')))).join('\n\n');
      openErrorDetails({ title: t('Setup failures'), description: t('Retry from a row to try again now. A restart retries these installs too.'), detail }, el);
    },
    // The palette's way in: the Updates page, at its switches.
    'auto.settings': () => {
      if (state.route !== 'updates') go('updates');
      requestAnimationFrame(() => {
        $('up-auto')?.scrollIntoView({ block: 'start', behavior: Kit.REDUCED.matches ? 'auto' : 'smooth' });
        document.querySelector('[data-key="auto-toggle-providers"]')?.focus({ preventScroll: true });
      });
    },
    'auto.toggle': (a) => toggleAuto(a.id),
    'auto.schedule': (a, el) => openSchedule(a.id, el),
    'volume.fix': (a, el) => openVolumeFix(a.id, el),
    'key.menu': (a, el) => Kit.menu(el, {
      label: t('Setup key actions'),
      head: { title: t('Setup key'), tile: html`<span class="tc-tile tc-tile--icon tc-tile--lg" aria-hidden="true">${icon('key-round')}</span>` },
      items: [{ label: t('Make a new key…'), icon: 'refresh-cw', run: () => run('key.replace', {}, el) }],
    }),
    'url.menu': (a, el) => Kit.menu(el, {
      label: t('Public URL actions'),
      head: { title: t('Public URL'), tile: html`<span class="tc-tile tc-tile--icon tc-tile--lg" aria-hidden="true">${icon('link')}</span>` },
      items: [{ label: t('Use another address…'), icon: 'globe', run: () => openUrlSheet(el) }],
    }),

    'row.menu': (a, el) => {
      const row = rowFor(a.target, a.id);
      if (!row || !row.menu.length) return;
      const status = Kit.isPhone() ? (T3I18n.locale === 'en' ? row.status.text.toLowerCase() : row.status.text).replace('{code}', row.status.code || '') : '';
      const sub = row.version && status ? t('{version} · {status}', { version: row.version, status }) : row.version || status;
      Kit.menu(el, {
        label: t('{name} actions', { name: row.name }),
        head: { title: row.name, sub, tile: tile(row, 'lg') },
        items: row.menu.map((m) => m.sep ? m : Object.assign({}, m, { run: () => run(m.cmd, Object.assign({ target: row.target, id: row.id }, m.args), el) })),
      });
    },
    'harness.install': (a) => callLifecycle('harness', 'install', a.id),
    'harness.enable': async (a) => {
      const res = await api('/harnesses/enable', { body: { id: a.id } });
      if (res.ok) Kit.toast(t('Turned {name} on in {product}', { name: nameOf('harness', a.id), product: 'T3 Code' }));
      else Kit.toast(t('Could not turn {name} on', { name: nameOf('harness', a.id) }), { tone: 'danger', detail: res.error });
      loadStatus();
    },
    // A release named in full installs even while mise still holds it back.
    'release.now': (a) => {
      if (a.target === 'harness') callLifecycle('harness', harness(a.id) && harness(a.id).installed ? 'update' : 'install', a.id, a.version);
      else callLifecycle('package', 'install', a.id, a.version);
    },
    'harness.update': (a) => callLifecycle('harness', 'update', a.id),
    'harness.upgrade': (a, el) => {
      if (a.id !== 'opencode' || !M.agentRows(state.status, ui, now()).find(row => row.id === a.id)?.menu.some(item => item.cmd === 'harness.upgrade')) return;
      versionDrafts.set(a.id, '2');
      openToolSheet({ id: a.id, target: 'harness', trigger: el });
    },
    'harness.uninstall': (a) => confirmUninstall('harness', a.id),
    'harness.version': (a, el) => openToolSheet({ id: a.id, target: 'harness', trigger: el }),
    'harness.signin': (a, el) => openSignin(a.id, el),
    'harness.apikey': (a, el) => openKeySheet(a.id, el),
    'harness.subscription': (a, el) => openKeySheet(a.id, el, { subscription: true }),
    'harness.useCli': (a) => useCliSignIn(a.id),
    'harness.updateAll': () => updateAll('harness'),
    'toolchain.install': (a) => callLifecycle('toolchain', 'install', a.id),
    'toolchain.update': (a) => callLifecycle('toolchain', 'update', a.id),
    'toolchain.uninstall': (a) => confirmUninstall('toolchain', a.id),
    'toolchain.updateAll': () => updateAll('tools'),
    'scm.signin': (a, el) => ((M.SOURCE_CONTROL[a.id] || {}).flow === 'device' ? openSignin(a.id, el) : openScmSheet(a.id, el)),
    'scm.token': (a, el) => openScmSheet(a.id, el),
    'scm.signout': (a) => confirmScmSignOut(a.id),
    'scm.updateAll': () => updateAll('scm'),
    'tools.updateAll': () => updateAll('tools'),
    'package.add': (a, el) => openToolSheet({ id: a.id, trigger: el }),
    'package.install': (a) => callLifecycle('package', 'install', a.id),
    'package.update': (a) => callLifecycle('package', 'update', a.id),
    'package.version': (a, el) => openToolSheet({ id: a.id, mode: 'version', trigger: el }),
    'package.uninstall': (a) => confirmUninstall('package', a.id),
    // A failed first install never reached the config: nothing to confirm.
    'package.dismiss': (a) => callLifecycle('package', 'uninstall', a.id),
    'op.cancel': (a) => cancelOperation(a.target, a.id),

    // The browser just reached T3 Code there, so there is nothing to check.
    'url.use': async () => {
      const here = ui.here;
      if (!here) return;
      const res = await saveUrl(here.url, { seen: true });
      if (!res.ok && res.error) Kit.toast(t('Could not set the public URL'), { tone: 'danger', detail: res.error });
    },
    'url.edit': (a, el) => openUrlSheet(el),

    'connect.setup': (a, el) => openConnect(el),
    'connect.preference': (a) => saveConnectPreference(a.id),
    'connect.restart': (a, el) => openConnect(el, { restart: true }),
    'connect.off': async () => {
      const ok = await Kit.confirm({
        title: t('Turn {connect} off?', { connect: 'T3 Connect' }),
        body: t('This server leaves {brand}’s relay. Devices that reach it through {connect} lose it until it is on again.', { brand: 'T3', connect: 'T3 Connect' }),
        consequences: [{ icon: 'check', text: t('Your {brand} sign-in is kept: turning it on again asks for no new code.', { brand: 'T3' }) }],
        confirm: tc('button', 'Turn off'),
      });
      if (!ok) return;
      const res = await api('/connect/unlink', { body: {} });
      if (!res.ok) { Kit.toast(t('Could not turn {connect} off', { connect: 'T3 Connect' }), { tone: 'danger', detail: res.error }); return; }
      Kit.toast(t('{connect} is off', { connect: 'T3 Connect' }));
      loadStatus();
    },
    't3.restart': () => restartT3(),
    't3.check': () => checkRuntime(),
    't3.update': (a) => updateRuntime(a.channel || undefined),
    't3.channel': (a) => { if (a.channel !== state.status?.t3?.runtime?.channel) updateRuntime(a.channel); },

    'key.show': async () => {
      if (state.route !== 'server') go('server');
      const res = await api('/setup-key/reveal', { body: {} });
      if (!res.ok) { Kit.toast(t('Could not read the setup key'), { tone: 'danger', detail: res.error }); return; }
      keyView.value = res.data.key;
      render();
    },
    'key.hide': () => { keyView.value = null; render(); },
    'key.replace': async () => {
      if (state.route !== 'server') go('server');
      const t3Session = viaT3(state.status);
      const ok = await Kit.confirm({
        title: t('Replace the setup key?'),
        body: t('A new key is generated and kept on the volume, and the current one stops working at once.'),
        consequences: [
          { icon: 'log-out', text: t('Browsers signed in with the current key are signed out, and need the new one.') },
          { icon: 'check', text: t3Session ? t('This browser stays in, through its {product} session.', { product: 'T3 Code' }) : t('This browser stays signed in.') },
          { icon: 'terminal', text: t('{t3expose} in the container picks the new key up by itself.', { t3expose: 't3-expose' }) },
        ],
        confirm: t('Replace key'),
      });
      if (!ok) return;
      const res = await api('/setup-key/replace', { body: {} });
      if (!res.ok) { Kit.toast(t('Could not replace the setup key'), { tone: 'danger', detail: res.error }); return; }
      // Shown at once: the old key must not stay on screen while status reloads.
      keyView.value = res.data.key;
      render();
      Kit.toast(t('Setup key replaced'), { detail: t('Copy the new one now: it is the key the setup page asks for from here on.') });
      await loadStatus();
    },

    'pair.start': () => {
      if (state.route !== 'access') go('access');
      mint();
    },
    'pair.again': () => {
      // Same label and lifetime as the link that lapsed.
      if (pair.minted) pair.ttl = pair.minted.ttl || pair.ttl;
      mint();
    },
    'pair.new': () => {
      if (pair.minting) return;
      if (state.route !== 'access') go('access');
      pair.showForm = true;
      pair.error = null;
      render();
      const input = $('pair-label');
      if (input) input.focus();
    },
    'pair.ttl': (a) => { if (!pair.minting) { pair.ttl = a.value; render(); } },
    'device.menu': (a, el) => {
      if (access.pending('session', a.id)) return;
      closeAccessNotice();
      const d = M.deviceRows((state.status || {}).sessions, now()).find((row) => row.id === a.id);
      if (!d) return;
      Kit.menu(el, {
        label: t('{name} actions', { name: d.name }),
        head: { title: d.name, sub: d.status, tile: html`<span class="tc-tile tc-tile--icon tc-tile--lg" aria-hidden="true">${icon(d.icon)}</span>` },
        items: [
          { label: t('Rename…'), icon: 'pencil', run: () => openDeviceRename(d.id, el) },
          { sep: true },
          { label: t('Revoke…'), icon: 'log-out', danger: true, run: () => confirmRevoke('session', d.id) },
        ],
      });
    },
    'link.menu': (a, el) => {
      if (access.pending('pairing', a.id)) return;
      closeAccessNotice();
      const l = M.linkRows((state.status || {}).pairings, null, now()).find((row) => row.id === a.id);
      if (!l) return;
      Kit.menu(el, {
        label: t('Link {name} actions', { name: l.name }),
        head: { title: l.name, sub: l.status, tile: html`<span class="tc-tile tc-tile--icon tc-tile--lg" aria-hidden="true">${icon('link')}</span>` },
        items: [{ label: t('Revoke link…'), icon: 'trash-2', danger: true, run: () => confirmRevoke('pairing', l.id) }],
      });
    },
    'connect.menu': (a, el) => {
      const view = M.connectView(state.status);
      if (!(view.menu || []).length) return;
      Kit.menu(el, {
        label: t('{connect} actions', { connect: 'T3 Connect' }),
        head: { title: 'T3 Connect', sub: view.badge ? view.badge.text : null, tile: html`<span class="tc-tile tc-tile--icon tc-tile--lg" aria-hidden="true">${icon('globe')}</span>` },
        items: view.menu.map((m) => m.sep ? m : Object.assign({}, m, { run: () => run(m.cmd, m.args || {}, el) })),
      });
    },
    'device.revoke': (a) => confirmRevoke('session', a.id),
    'device.rename': (a, el) => openDeviceRename(a.id, el),
    'link.revoke': (a) => confirmRevoke('pairing', a.id),

    'context.tab': (a) => {
      const hash = '#instructions' + (['skills', 'plugins'].includes(a.value) ? '/' + a.value : '');
      if (location.hash !== hash) location.hash = hash;
    },
    'context.preview.retry': () => loadInstructionsPreview(true),
    'context.edit': (a, el) => openContextEditor(el),
    'context.menu': (a, el) => Kit.menu(el, { label: t('Shared instructions actions'), items: [
      { label: t('Upload…'), icon: 'upload', run: async () => { await openContextEditor(el); if (!contextEditor.loading && !contextEditor.readError) contextEditor.layer?.panel.querySelector('#cx-file')?.click(); } },
      { label: tc('button', 'Download'), icon: 'download', run: async () => {
        const response = await api('/context/agents-md');
        if (response.ok) downloadMarkdown('AGENTS.md', response.data.content || '');
        else Kit.toast(t('Couldn’t download instructions'), { tone: 'danger', detail: response.error });
      } }, { sep: true }, { label: t('Delete…'), icon: 'trash-2', danger: true, run: () => run('context.delete') },
    ] }),
    'context.delete': async () => {
      const view = M.contextView(state.status);
      if (!view.present) return;
      const confirmed = await Kit.confirm({
        title: t('Delete the shared {file}?', { file: 'AGENTS.md' }),
        body: t('The shared file and its managed links are removed. Native fallback and project instructions can still apply. Backups are kept.'),
        confirm: tc('button', 'Delete'),
      });
      if (!confirmed) return;
      const current = await api('/context/agents-md');
      if (!current.ok) { Kit.toast(t('Could not delete instructions'), { tone: 'danger', detail: current.error }); return; }
      const result = await api('/context/agents-md', { body: { delete: true, revision: current.data.revision } });
      if (!result.ok) { Kit.toast(t('Could not delete instructions'), { tone: 'danger', detail: result.error }); return; }
      Kit.toast(t('Deleted the shared {file}', { file: 'AGENTS.md' }));
      await loadStatus();
    },
    'context.provider.edit': (a, el) => {
      const row = M.contextProviderRows(state.status).find((entry) => entry.id === a.id);
      if (row?.mode) openContextEditor(el, row.mode === 'shared' ? null : a.id);
    },
    'context.provider.mode': async (a, el) => {
      const row = M.contextProviderRows(state.status).find((entry) => entry.id === a.id);
      // A choice that does not happen leaves the menu showing what is in effect.
      const settle = () => {
        const current = M.contextProviderRows(state.status).find((entry) => entry.id === a.id);
        if (el && el.tagName === 'SELECT' && el.isConnected) el.value = (current && current.mode) || 'none';
      };
      if (!row || (row.mode || 'none') === a.mode || contextSwitching.has(a.id)) { settle(); return; }
      contextSwitching.add(a.id);
      render();
      try {
        if (a.mode === 'shared' && row.mode === 'separate') {
          const confirmed = await Kit.confirm({
            title: t('{name}: read the shared {file}?', { name: row.name, file: 'AGENTS.md' }),
            body: t('Its own {file} is backed up, and comes back if you choose it again. Its contents aren’t added to the shared file.', { file: row.ownFile }),
            confirm: t('Use shared'), tone: 'primary',
          });
          if (!confirmed) return;
        }
        if (a.mode === 'none') {
          const confirmed = await Kit.confirm({
            title: t('{name}: remove these global instructions?', { name: row.name }),
            body: row.mode === 'separate'
              ? row.fallbackPaths.length
                ? t('Its own {file} is backed up, and comes back if you choose it again. Its other global instruction files are also backed up so they cannot become active.', { file: row.ownFile })
                : t('Its own {file} is backed up, and comes back if you choose it again.', { file: row.ownFile })
              : row.fallbackPaths.length
                ? t('It stops reading the shared {file}. A file of its own backed up earlier is kept for later. Its other global instruction files are also backed up so they cannot become active.', { file: 'AGENTS.md' })
                : t('It stops reading the shared {file}. A file of its own backed up earlier is kept for later.', { file: 'AGENTS.md' }),
            consequences: row.fallbackPaths.map(file => ({ icon: 'file-text', text: file })),
            confirm: t('Disconnect instructions'),
          });
          if (!confirmed) return;
        }
        const result = await api('/context/agents-md', { body: { provider: a.id, mode: a.mode, sourceRevision: row.sourceRevision } });
        if (!result.ok) { Kit.toast(t('Couldn’t change what {name} reads', { name: row.name }), { tone: 'danger', detail: result.error }); return; }
        Kit.toast(a.mode === 'shared' ? t('{name} reads the shared {file}', { name: row.name, file: 'AGENTS.md' }) : a.mode === 'none' ? t('{name} has no managed global instructions', { name: row.name }) : t('{name} reads its own {file}', { name: row.name, file: row.ownFile }));
        await loadStatus();
        if (a.mode === 'separate') openContextEditor(el, a.id);
      } finally {
        contextSwitching.delete(a.id);
        render();
        settle();
      }
    },

    'port.menu': (a, el) => {
      const port = Number(a.id);
      const p = M.portRows(state.ports, ui, now()).find((row) => row.port === port);
      if (!p || p.state !== 'open') return;
      Kit.menu(el, {
        label: t('Port {port} actions', { port }),
        head: { title: t('Port {port}', { port }), sub: M.hostOf(p.url), tile: html`<span class="tc-tile tc-tile--icon tc-tile--lg tc-tile--port-state" data-live aria-hidden="true">${icon('globe')}</span>` },
        items: [
          ...(Kit.isPhone() ? [] : [{ label: p.expanded ? t('Hide the QR code') : t('Show a QR code'), icon: 'qr-code', run: () => run('port.qr', { id: String(port) }, el) }]),
          { label: t('Open the link'), icon: 'external-link', run: () => window.open(p.url, '_blank', 'noopener') },
          { sep: true },
          { label: t('Stop publishing'), icon: 'circle-stop', run: () => stopPort(port) },
        ],
      });
    },
    'port.publish': (a) => publishPort(Number(a.id)),
    'port.stop': (a) => stopPort(Number(a.id)),
    'port.qr': (a) => {
      const port = Number(a.id);
      if (expandedPorts.has(port)) expandedPorts.delete(port);
      else expandedPorts.add(port);
      if (state.route !== 'ports') go('ports');
      render();
    },
  };

  /** Run one command by name: buttons, menus, shortcuts and the palette all come through here. */
  const run = (name, args, el) => {
    const command = name.startsWith('files.') ? (a, target) => filesUI.command(name.slice(6), a, target) : COMMANDS[name];
    if (!command) return;
    try {
      const result = command(args || {}, el || null);
      if (result && typeof result.catch === 'function') {
        result.catch((error) => Kit.toast(t('Something went wrong'), { tone: 'danger', detail: String(error && error.message || error) }));
      }
    } catch (error) {
      Kit.toast(t('Something went wrong'), { tone: 'danger', detail: String(error && error.message || error) });
    }
  };

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-cmd]');
    if (!el || el.disabled || el.closest('[inert]')) return;
    e.preventDefault();
    const args = Object.assign({}, el.dataset);
    run(el.getAttribute('data-cmd'), args, el);
  });

  // The added-tools filter: typing narrows the list as it goes.
  document.addEventListener('input', (e) => {
    if (e.target.id === 'pair-label') { pair.label = e.target.value; return; }
    if (e.target.id === 'plugin-search') { pluginsUI.search(e.target.value); return; }
    if (e.target.id === 'skill-search') { skillsUI.search(e.target.value); return; }
    if (e.target.id !== 'tool-filter') return;
    state.toolFilter = e.target.value;
    render();
  });
  document.addEventListener('change', (e) => {
    if (e.target.hasAttribute('data-console-language')) {
      // Saved in T3's settings; T3 switches live and this page reloads in the new language.
      try { T3I18n.setLanguage(e.target.value); } catch { Kit.toast(t('This browser blocks saved settings, so the language can’t change here.'), { tone: 'warn' }); }
      return;
    }
    if (e.target.id === 'mcp-provider') mcpUI.select(e.target.value);
    if (e.target.hasAttribute('data-skill-policy')) skillsUI.setState(e.target.getAttribute('data-skill-policy'), e.target.getAttribute('data-skill-provider'), e.target.value);
  });

  // A tab list moves with the arrow keys, and the tab under focus opens.
  document.addEventListener('keydown', (e) => {
    const tab = e.target.closest && e.target.closest('[role="tab"]');
    if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const tabs = [...tab.closest('[role="tablist"]').querySelectorAll('[role="tab"]')];
    const at = tabs.indexOf(tab);
    const next = e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[tabs.length - 1]
      : tabs[(at + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    e.preventDefault();
    next.focus();
    next.click();
  });

  // Navigation links keep their hrefs (middle-click, copy link); keyboard
  // navigation from them moves focus to the page.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.closest && e.target.closest('[data-nav]')) keyboardNav = true;
  }, true);
  window.addEventListener('hashchange', () => { keyboardNav = false; });

  // -------------------------------------------------------------- palette --
  const openPalette = () => {
    const layer = Kit.palette({
      items: () => [...M.paletteItems(state.status || {}, state.ports, ui, now()), ...skillsUI.paletteItems().map(item => ({ ...item, group: t('Instructions & skills'), keywords: item.desc || '' })), ...gatewaysUI.paletteItems(), ...filesUI.paletteItems(), ...credentialsUI.paletteItems()],
      search: M.searchPalette,
      run: (item) => {
        const { cmd, ...args } = item.cmd;
        if (cmd === 'goto') keyboardNav = true;
        run(cmd, args, null);
      },
    });
    // The registry makes "install kubectl" reachable from here; it loads the
    // first time the palette opens and joins the results in place.
    if (layer && !ui.registry) loadRegistry().then(() => layer.refresh && layer.refresh());
  };

  // ------------------------------------------------------------ shortcuts --
  Kit.bind('mod+k', openPalette);
  Kit.bind('/', () => state.route === 'services' ? servicesUI.focusSearch() : state.route === 'files' ? filesUI.focusSearch() : state.route === 'mcp' ? mcpUI.focusSearch() : state.route === 'gateways' ? gatewaysUI.focusSearch() : state.route === 'vault' ? credentialsUI.focusSearch() : state.route === 'instructions' && state.contextTab === 'skills' ? skillsUI.focusSearch() : openPalette());
  for (const page of T3Routes.PAGES) {
    if (page.key) Kit.bind('g ' + page.key, () => { keyboardNav = true; go(page.route); });
  }
  Kit.bind('p', () => {
    if (pair.showForm || !pair.minted || pair.minted.outcome) run('pair.start');
    else run('pair.new');
  }, () => state.route === 'access');
  Kit.bind('n', () => run('package.add'), () => state.route === 'toolchains');

  // ------------------------------------------------------------------ boot --
  window.T3C.hydrateIcons(document);
  Kit.syncDensity();
  applyTheme(themeMode());
  // ⌘ on Apple keyboards, Ctrl elsewhere.
  if (!/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '')) {
    for (const k of document.querySelectorAll('[data-mod-key]')) k.textContent = 'Ctrl K';
  }
  // Re-render when the layout crosses the phone breakpoint (menus and sheets
  // pick their shape at open time; rows pick theirs on render).
  Kit.PHONE.addEventListener('change', render);
  if (EMBED) {
    // T3 Code's theme as it changes; a message from any other window is not T3's.
    window.addEventListener('message', (e) => {
      const m = e.data;
      if (e.source !== window.parent || e.origin !== location.origin || !m || m.source !== 't3-code') return;
      if (m.type === 'theme' && (m.theme === 'light' || m.theme === 'dark')) {
        if (m.theme !== themeMode()) setTheme(m.theme);
        if (!T3Appearance.apply(document.documentElement, m.appearance)) T3Appearance.clear(document.documentElement);
      }
      if (TAB && m.type === 'host' && (m.layout === 'wide' || m.layout === 'compact')) {
        const root = document.documentElement, focused = document.activeElement;
        if (root.dataset.hostLayout !== m.layout) {
          const headerFocus = focused?.closest('.tc-console-topbar, .tc-pagebar');
          const menu = Kit.top();
          if (menu?.returnTo === $('setup-pages')) menu.close('layout');
          root.dataset.hostLayout = m.layout;
          const params = new URLSearchParams(location.search); params.set('layout', m.layout);
          history.replaceState(null, '', location.pathname + '?' + params + location.hash);
          if (headerFocus) (m.layout === 'compact' ? $('setup-pages') : document.querySelector('.tc-console-topbar [data-cmd="embed.back"]')).focus({ preventScroll: true });
        }
      }
      if (TAB && m.type === 'navigate' && typeof m.route === 'string' && m.route.length <= 100) {
        const destination = T3Routes.destination(m.route);
        const route = destination && T3Routes.resolve(destination.split('/')[0]);
        if (route && route !== 'more' && PAGES[route]) go(m.route);
      }
    });
    // Escape closes the dialog once nothing on this page wants it: an open
    // menu, sheet or palette takes it first (Kit stops it there).
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) void leaveHost('close');
    });
  }
  show(routeFromHash());
  loadStatus();
  loadPorts();
  if (EMBED) {
    (TAB && document.documentElement.dataset.hostLayout === 'compact' ? document.querySelector('.tc-pagebar [data-cmd="embed.back"]') : $('main')).focus({ preventScroll: true });
    toHost('ready', { protocol: 2 });
  }
})();
