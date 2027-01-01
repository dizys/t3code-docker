// The console's view model: pure functions from what /status and /ports return
// to what the page shows - each row's state, its status line, its one visible
// verb and its menu; readiness; what needs the user; navigation badges; the
// command palette's items and ranking; and the formatting every one of those
// shares.
//
// Nothing here touches the DOM, fetches, or reads the clock except through a
// `now` argument, so tests/console-model.test.mjs runs it under Node exactly as
// the browser does, and app.js stays a thin layer of markup and wiring.
const T3Model = (() => {
  'use strict';

  // ----------------------------------------------------------- catalogue --
  // How each agent looks and signs in. The server says what is installed and
  // signed in; this says how to present it, so the strings live in one place.
  const AGENTS = {
    claude: { name: 'Claude Code', mark: 'claude', mono: 'CC', hue: '--id-claude', how: t('browser sign-in'), flow: 'code', command: 'claude auth login' },
    codex: { name: 'Codex', mark: 'codex', mono: 'CO', hue: '--id-codex', how: t('device code'), flow: 'device', command: 'codex login --device-auth', keyCommand: 'codex login --with-api-key' },
    opencode: { name: 'OpenCode', mark: 'opencode', mono: 'OC', hue: '--id-opencode', how: t('API key, per provider'), flow: 'key', command: null },
    grok: { name: 'Grok Build', mark: 'grok', mono: 'GB', hue: '--id-grok', how: t('device code'), flow: 'device', command: 'grok login --device-auth' },
    cursor: { name: 'Cursor', mark: 'cursor', mono: 'CU', hue: '--id-cursor', how: t('browser sign-in'), flow: 'browser', command: 'cursor-agent login' },
    muse: { name: 'Muse Code', mark: 'muse', mono: 'MC', hue: '--id-toolchain', how: t('device code'), flow: 'device', command: 'muse login', keyCommand: 'muse auth set --api-key-stdin', requiresNightly: true },
    // Keys per provider from Setup; subscriptions with /login inside Pi.
    pi: { name: 'Pi', mark: 'pi', mono: 'Pi', hue: '--id-toolchain', how: t('API key or subscription'), flow: 'key', subscription: true, command: 't3-login pi' },
    copilot: { name: 'GitHub Copilot', mark: 'copilot', mono: 'GH', hue: '--id-toolchain', how: t('device code'), flow: 'terminal', command: 't3-login copilot' },
    fx: { name: 'fx', mark: 'fx', pinned: true, mono: 'fx', hue: '--id-toolchain', how: t('device code'), flow: 'device', command: 'fx login vercel' },
    kiro: { name: 'Kiro', mark: 'kiro', pinned: true, mono: 'Ki', hue: '--id-toolchain', how: t('device code'), flow: 'device', command: 'kiro-cli login --license free --use-device-flow' },
    // Installed and signed in by T3 Code itself (managedBy: 't3').
    antigravity: { name: 'Antigravity', mark: 'antigravity', mono: 'AG', hue: '--id-toolchain', how: t('Google sign-in'), flow: 'redirect', command: null },
  };
  const AGENT_ORDER = ['claude', 'codex', 'opencode', 'grok', 'cursor', 'muse', 'pi', 'antigravity', 'copilot', 'fx', 'kiro'];

  const TOOLCHAINS = {
    go: { name: 'Go', mark: 'go', mono: 'Go' },
    rust: { name: 'Rust', mark: 'rust', mono: 'Ru', detail: t('With clippy and rustfmt') },
    bun: { name: 'Bun', mark: 'bun', mono: 'Bu' },
    deno: { name: 'Deno', mark: 'deno', mono: 'De' },
    uv: { name: 'uv', mark: 'uv', mono: 'uv' },
  };

  // The CLI T3 Code drives for each source control host (its Settings >
  // Source Control). gh is part of the image; the rest install like a
  // toolchain, when someone asks for them. Bitbucket has none: T3 talks to
  // its API with a token saved in T3 Code itself.
  //
  // How each signs in here: gh and az with a device code (`flow: 'device'`,
  // `command`), nothing to make or paste; gh, glab, fj and tea with a token
  // for one host (`tokenCommand`, handed over as `handover` says; `host` is
  // the one most people mean, and `tokenPage` makes a token there with
  // `scopes` ticked, where the host lets a link do that). `mark` is the
  // host's mark (design/ui.js), as T3 Code's Source Control settings draw it.
  const SOURCE_CONTROL = {
    gh: { name: 'GitHub CLI', mono: 'gh', mark: 'github', hue: '--id-toolchain', provider: 'GitHub', flow: 'device', command: 'gh auth login --web',
      host: 'github.com', tokenCommand: 'gh auth login --with-token', handover: t('on stdin'),
      tokenPage: (host) => 'https://' + host + '/settings/tokens/new?scopes=repo,read:org,workflow&description=T3+Code', scopes: 'repo, read:org, workflow' },
    glab: { name: 'GitLab CLI', mono: 'GL', mark: 'gitlab', hue: '--id-toolchain', provider: 'GitLab', flow: 'token', host: 'gitlab.com', tokenCommand: 'glab auth login', handover: t('on stdin'),
      tokenPage: (host) => 'https://' + host + '/-/user_settings/personal_access_tokens?name=T3+Code&scopes=api,write_repository', scopes: 'api, write_repository' },
    fj: { name: 'Forgejo CLI', mono: 'fj', mark: 'forgejo', hue: '--id-toolchain', provider: 'Forgejo', flow: 'token', host: 'codeberg.org', tokenCommand: 'fj auth add-token', handover: t('on stdin'),
      tokenPage: (host) => 'https://' + host + '/user/settings/applications', scopes: t('repository and issue: read and write; user: read') },
    tea: { name: 'Gitea CLI', mono: 'tea', mark: 'gitea', hue: '--id-toolchain', provider: 'Gitea', flow: 'token', host: 'gitea.com', tokenCommand: 'tea login add', handover: t('in its environment'),
      tokenPage: (host) => 'https://' + host + '/user/settings/applications', scopes: t('repository and issue: read and write; user: read') },
    az: { name: 'Azure CLI', mono: 'az', mark: 'azure-devops', hue: '--id-toolchain', provider: 'Azure DevOps', flow: 'device', command: 'az login --use-device-code' },
  };

  const DONE = { install: t('Installed'), update: t('Updated'), uninstall: t('Uninstalled') };
  const WORKING = { install: t('Installing'), update: t('Updating'), uninstall: t('Removing') };
  const FAILED = { install: t('Install failed'), update: t('Update failed'), uninstall: t('Uninstall failed') };
  /** "Install failed: reason": the operation, then what went wrong. */
  const failure = (operation, detail) => t('{operation}: {detail}', { operation, detail });
  /** Finished work, said as a sentence: "Installed Codex". */
  const finishedText = (kind, name) => kind === 'install' ? t('Installed {name}', { name }) : kind === 'update' ? t('Updated {name}', { name })
    : kind === 'uninstall' ? t('Uninstalled {name}', { name }) : t('Finished {name}', { name });
  /** Two pieces of one line, in the language's own separator: "Installed · up to date". */
  const dotted = (...parts) => {
    const list = parts.filter(Boolean);
    return list.length ? list.reduce((first, second) => t('{first} · {second}', { first, second })) : '';
  };
  // English reads mid-sentence in lower case ("Agents: not working"); other languages keep their own case.
  const lower = (text) => T3I18n.locale === 'en' ? String(text).toLowerCase() : String(text);

  // A port that looks like a database asks before it is published.
  const DATABASE_PORTS = new Set([5432, 3306, 6379, 27017, 9000]);
  const DATABASE_PROCESSES = /^(postgres|mysqld|mariadbd|redis-server|mongod|clickhouse)/;

  // ------------------------------------------------------------ versions --
  // Keep the ordering in docker/harness/version.mjs: previews precede their
  // stable release, and build metadata never creates an update.
  const parseVersion = (v) => {
    const text = String(v ?? '').trim().replace(/^v/i, '');
    const numeric = /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
    const revision = /^R(\d+)(?:\.(\d+))?$/.exec(numeric?.[2] ?? '');
    return numeric
      ? { numeric: true, core: numeric[1].split('.'), pre: revision ? null : numeric[2]?.split('.') ?? null,
        revision: revision ? [revision[1], revision[2] ?? '0'] : null }
      : { numeric: false, core: text.split(/[.+-]/).filter(Boolean), pre: null };
  };
  const compareParts = (left, right, prerelease) => {
    for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
      const x = left[i];
      const y = right[i];
      if (x === undefined) return -1;
      if (y === undefined) return 1;
      const xNumeric = /^\d+$/.test(x);
      const yNumeric = /^\d+$/.test(y);
      if (prerelease && xNumeric !== yNumeric) return xNumeric ? -1 : 1;
      if (xNumeric && yNumeric) {
        if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
      } else if (x !== y) {
        return x < y ? -1 : 1;
      }
    }
    return 0;
  };
  /** -1, 0 or 1 for numeric releases, prereleases and date versions. */
  const compareVersions = (a, b) => {
    const left = parseVersion(a);
    const right = parseVersion(b);
    const core = compareParts(left.core, right.core);
    if (core !== 0 || !left.numeric || !right.numeric) return core;
    if (left.revision && right.revision) return compareParts(left.revision, right.revision);
    if (left.pre === null) return right.pre === null ? 0 : 1;
    if (right.pre === null) return -1;
    return compareParts(left.pre, right.pre, true);
  };
  /** Whether `latest` is a newer release than `installed`. Unknown is no. */
  const isNewer = (latest, installed) => Boolean(latest && installed && compareVersions(latest, installed) > 0);

  // OpenCode's distributions have separate update tracks. A persisted answer
  // from before a major switch must not become the next normal-update target.
  const agentReleaseMatches = (h, candidate) => {
    if (h.id !== 'opencode' || !candidate) return true;
    const current = parseVersion(h.installedVersion || h.version);
    const target = parseVersion(candidate);
    return !current.numeric || target.numeric && current.core[0] === target.core[0];
  };
  const agentLatest = (h) => {
    const candidates = [h.latestVersion, h.newestVersion].filter(v => v && agentReleaseMatches(h, v));
    return candidates.sort((a, b) => compareVersions(b, a))[0] || null;
  };

  const runtimeView = (s) => {
    const runtime = s?.t3?.runtime;
    if (!runtime) return null;
    const op = runtime.operation;
    const phases = { checking: t('Checking release'), downloading: t('Downloading'), verifying: t('Verifying download'), stopping: t('Restarting {product}', { product: 'T3 Code' }), snapshot: t('Saving a recovery snapshot'), starting: t('Starting new version'), restoring: t('Restoring previous version') };
    const busy = Boolean(op && phases[op.phase]);
    const target = runtime.releases?.[runtime.channel];
    const imagePatch = !runtime.expectedPatchRevision || target?.patchRevision === runtime.expectedPatchRevision;
    const compatible = imagePatch || target?.compatibleFeed;
    const release = compatible ? target?.version : null;
    const integrationMissing = Boolean(runtime.expectedPatchRevision && runtime.patchRevision !== runtime.expectedPatchRevision && !target?.compatibleFeed);
    const integrationUpdate = Boolean(imagePatch && release === runtime.version && target?.patchRevision && target.patchRevision !== runtime.patchRevision);
    const available = Boolean(release && (isNewer(release, runtime.version) || integrationUpdate));
    const targetVersion = busy ? op.version : available ? release : null;
    return { ...runtime, busy, phaseText: busy ? phases[op.phase] : null,
      available, versionTo: targetVersion === runtime.version ? null : targetVersion,
      integrationMissing, integrationUpdate,
      latest: release || null,
      verified: Boolean(release && runtime.checkedAt && !runtime.checkError && !runtime.checkWarning),
      error: op && ['failed', 'rolled-back', 'interrupted'].includes(op.phase) ? op.error : null };
  };

  // ------------------------------------------------------------- formats --
  const toMs = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const ms = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  };
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  /** "1 Nov", in the reader's own time zone. */
  const shortDate = (value) => {
    const ms = toMs(value);
    if (ms === null) return '—';
    const d = new Date(ms);
    // English keeps the day before the month; other languages use their own order.
    return T3I18n.locale === 'en' ? d.getDate() + ' ' + MONTHS[d.getMonth()] : T3I18n.dateTime(d, { day: 'numeric', month: 'short' });
  };
  /** "1 Oct 2026, 19:40" for title attributes: the absolute time behind a relative one. */
  const absTime = (value) => {
    const ms = toMs(value);
    if (ms === null) return '';
    const d = new Date(ms);
    if (T3I18n.locale !== 'en') return T3I18n.dateTime(d, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const pad = (n) => String(n).padStart(2, '0');
    return d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear() + ', ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  };
  /**
   * "just now", "6 min ago", "2 hours ago", "yesterday", "in 12 days". Past and
   * future both; anything beyond two months reads as a date.
   */
  const relTime = (value, now) => {
    const ms = toMs(value);
    if (ms === null) return '—';
    const diff = ms - now;
    const past = diff <= 0;
    const s = Math.abs(diff) / 1000;
    if (s < 45) return past ? t('just now') : t('in a moment');
    if (s < 3600) {
      const minutes = Math.max(1, Math.round(s / 60));
      return past ? tn(minutes, '{count} min ago', '{count} min ago') : tn(minutes, 'in {count} min', 'in {count} min');
    }
    if (s < 86400) {
      const hours = Math.round(s / 3600);
      return past ? tn(hours, '{count} hour ago', '{count} hours ago') : tn(hours, 'in {count} hour', 'in {count} hours');
    }
    const days = Math.round(s / 86400);
    if (days === 1) return past ? t('yesterday') : t('tomorrow');
    if (days <= 60) return past ? tn(days, '{count} day ago', '{count} days ago') : tn(days, 'in {count} day', 'in {count} days');
    return shortDate(ms);
  };
  /** "3 days", "5 hours", "12 min": how long something has been up. */
  const duration = (seconds) => {
    if (!Number.isFinite(seconds) || seconds < 0) return '—';
    if (seconds < 90) return tn(Math.round(seconds), '{count} second', '{count} seconds');
    if (seconds < 5400) return tn(Math.round(seconds / 60), '{count} min', '{count} min');
    if (seconds < 172800) return tn(Math.round(seconds / 3600), '{count} hour', '{count} hours');
    return tn(Math.round(seconds / 86400), '{count} day', '{count} days');
  };
  /** "14:32": minutes and seconds left. */
  const countdown = (ms) => {
    if (!Number.isFinite(ms) || ms <= 0) return '0:00';
    const total = Math.floor(ms / 1000);
    return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
  };
  /** Decimal units, as a download dialog shows them: "148 MB", "4.1 GB". */
  const formatBytes = (bytes) => {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    const plain = (value) => T3I18n.number(value, { useGrouping: false });
    if (bytes < 1000) return plain(bytes) + ' ' + tc('unit', 'B');
    const units = [tc('unit', 'kB'), tc('unit', 'MB'), tc('unit', 'GB'), tc('unit', 'TB')];
    let n = bytes / 1000;
    let i = 0;
    while (n >= 1000 && i < units.length - 1) { n /= 1000; i += 1; }
    return plain(n >= 100 || i < 1 ? Math.round(n) : Math.round(n * 10) / 10) + ' ' + units[i];
  };
  /**
   * The build a container runs, as the page names it: "v0.5.0 · browser". A
   * branch build is stamped ref@sha with the whole commit hash, which no
   * sidebar has room for, so the hash is cut to the seven characters git
   * itself shows; `full` keeps everything for a tooltip.
   */
  const imageLabel = (image) => {
    const i = image || {};
    if (!i.version) return { text: null, full: null };
    const variant = i.variant ? ' · ' + i.variant : '';
    const short = String(i.version).replace(/@([0-9a-f]{12,64})$/i, (_, sha) => '@' + sha.slice(0, 7));
    return { text: short + variant, version: short, full: i.version + variant };
  };

  /** "Grok Build and Cursor", "A, B and C": the language's own list. */
  const listOf = (names) => {
    if (names.length <= 1) return names[0] || '';
    // English has no comma before "and"; keep that.
    if (T3I18n.locale === 'en' && names.length > 2) return T3I18n.list([names.slice(0, -1).join(', '), names[names.length - 1]]);
    return T3I18n.list(names);
  };
  const hostOf = (url) => {
    try { return new URL(url).host; } catch { return ''; }
  };

  /** Keep opaque diagnostics out of a row; the full text stays available. */
  const rowError = (row, source = 'status') => {
    const detail = source === 'notice' ? row.notice?.tone === 'danger' ? row.notice.text : ''
      : row.status?.dot === 'danger' ? row.status.text : '';
    if (!detail || (detail.length <= 100 && !/https?:\/\/|\n|\S{48}/.test(detail))) return null;
    // The row's own wording leads with the operation that failed ("Install failed: …").
    const operation = [FAILED.install, FAILED.update, FAILED.uninstall, t('Not runnable')].find((label) => detail.startsWith(label + ':')) || t('Operation failed');
    const reason = /rate.?limit|too many requests|\b429\b/i.test(detail) ? t('Source rate limit reached')
      : /timed? ?out|ETIMEDOUT/i.test(detail) ? t('Connection timed out')
        : /ENOTFOUND|ECONNREFUSED|network unreachable|could not resolve/i.test(detail) ? t('Could not reach the source') : null;
    return { text: reason || operation, title: t('{name}: {operation}', { name: row.name, operation: lower(operation) }), detail };
  };

  /** The update check for `harness` sources, the others (`toolchain`), or every source (no scope). */
  const updateCheckView = (status, scope, requesting = false) => {
    const updates = status?.updates || {};
    const failures = Object.entries(updates.errors || {}).filter(([key]) => !scope ? true : scope === 'harness' ? key.startsWith('harness:') : !key.startsWith('harness:'));
    const checking = requesting || updates.refreshing;
    return { failures, checking, manual: requesting || updates.manual,
      label: checking ? t('Checking for updates') : failures.length ? t('Review update checks') : t('Check for updates') };
  };

  // ---------------------------------------------------------- operations --
  // What is happening to one agent or toolchain right now, from every source:
  // an operation this page started (operations), one the first-start install
  // is running (setup), or one t3-harness or a restart left in flight (the
  // manager's inProgress fact).
  const progressOf = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const phase = typeof raw.phase === 'string' && raw.phase ? raw.phase : null;
    const done = Number(raw.done);
    const total = Number(raw.total);
    const pct = Number.isFinite(done) && Number.isFinite(total) && total > 0
      ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : null;
    return { phase, pct, done: Number.isFinite(done) ? done : null, total: Number.isFinite(total) && total > 0 ? total : null };
  };
  const progressText = (p) => {
    if (!p) return '';
    if (p.pct === null) return '';
    const done = formatBytes(p.done);
    const total = formatBytes(p.total);
    // "148 of 238 MB" when both share a unit, "900 kB of 1.2 MB" when not.
    const unit = (text) => text.split(' ')[1];
    return t('{percent}% · {done} of {total}', { percent: p.pct, done: unit(done) === unit(total) ? done.split(' ')[0] : done, total });
  };

  const activityOf = (status, target, id, ui) => {
    const key = target + ':' + id;
    const op = status.operations && status.operations[key];
    const kind = (op && op.state === 'running' && op.kind) || null;
    const serverQueued = Boolean(op && op.state === 'queued');
    const setup = status.setup || {};
    // The first start's source control CLIs install as toolchains.
    const kinds = target === 'harness' ? ['agent'] : ['toolchain', 'source-control'];
    const item = (setup.items || []).find((i) => kinds.includes(i.kind) && i.id === id);
    const queued = Boolean(setup.state === 'running' && item && item.state === 'pending');
    const installingFromSetup = Boolean(setup.state === 'running' && item && item.state === 'installing');
    return {
      key,
      ownOp: kind ? op : null,
      pending: ui && ui.pending ? ui.pending.get(key) : null,
      // The kind of a request this page has in flight for the row, if any.
      busy: (ui && ui.busy && ui.busy.get(key)) || null,
      queued,
      serverQueued,
      fromSetup: installingFromSetup,
      progress: progressOf((op && op.state === 'running' && op.progress) || (installingFromSetup && item.progress) || null),
    };
  };

  /**
   * A row's own notice (an error from its last click), unless the status line
   * already says it: a failed install reads the same from /status as from the
   * operation that just ended, and saying it twice reads as two problems.
   */
  const distinctNotice = (notice, status) =>
    notice && !(status && status.text && String(status.text).includes(notice.text)) ? notice : undefined;

  // ---------------------------------------------------------------- agents --
  /** "Signed in", or how, when it is not the usual sign-in: an API key. */
  const signedInAs = (h) => (h.authMethod === 'env' ? t('Signed in with a key from the environment')
    : h.authMethod === 'apikey' ? t('Signed in with an API key') : t('Signed in'));

  /**
   * One agent row. `ui` carries the page's own bookkeeping (operations it is
   * waiting on, requests in flight, provider names for OpenCode).
   */
  const agentRow = (h, status, ui, now) => {
    const meta = AGENTS[h.id] || { name: h.name || h.id, mono: String(h.id || '?').slice(0, 2).toUpperCase(), hue: '--id-toolchain', how: '' };
    const act = activityOf(status, 'harness', h.id, ui);
    const version = h.installedVersion || h.version || null;
    // Older cache files can still carry an age-held release separately.
    // Explicit agent updates now take it, so promote it immediately.
    const latest = agentLatest(h);
    const updateAvailable = Boolean(h.installed && isNewer(latest, version));
    const nativeVersion = status?.server?.version || status?.t3?.runtime?.version;
    const upgradeAvailable = Boolean(h.id === 'opencode' && h.supported !== false && h.installed && /^v?1\./.test(version)
      && parseVersion(nativeVersion).numeric && compareVersions(nativeVersion, '0.1.2') >= 0);
    const runningKind = act.serverQueued ? null : (act.ownOp && act.ownOp.kind) || (act.pending && act.pending.kind)
      || (h.inProgress ? h.operation || 'install' : null) || (act.fromSetup ? 'install' : null) || act.busy;
    const isKey = meta.flow === 'key';

    const row = {
      id: h.id,
      key: act.key,
      target: 'harness',
      name: meta.name,
      mono: meta.mono,
      mark: meta.mark || null,
      hue: meta.hue,
      version,
      latest: updateAvailable ? latest : null,
      updateAvailable,
      upgradeAvailable,
      state: 'ok',
      status: { dot: null, text: '' },
      badge: null,
      action: null,
      menu: [],
      progress: null,
      cancellable: false,
      attention: false,
    };

    if (h.supported === false) {
      row.state = 'unsupported';
      row.status.text = t('No build for this architecture');
      return row;
    }

    if (runningKind) {
      row.state = 'running';
      row.kind = runningKind;
      row.badge = { tone: 'info', text: WORKING[runningKind] || t('Working'), spinner: true };
      row.progress = act.progress || progressOf(h.progress) || { phase: null, pct: null };
      row.cancellable = Boolean(act.ownOp);
      if (runningKind === 'update' && version && latest && latest !== version) row.versionTo = latest;
      row.status.text = runningKind === 'update' && version
        ? t('{version} keeps working until this finishes', { version })
        : runningKind === 'uninstall' ? t('Credentials stay on the volume')
          : act.fromSetup ? t('First start installs it in the background') : t('Runs in the background');
      if (row.cancellable) row.action = { cmd: 'op.cancel', label: t('Cancel'), variant: 'ghost' };
      return row;
    }

    if (act.queued || act.serverQueued) {
      row.state = 'queued';
      row.badge = { tone: null, text: t('Queued') };
      row.status.text = act.serverQueued ? t('Starts when the install ahead of it finishes') : t('First start installs it in the background');
      if (act.serverQueued) row.action = { cmd: 'op.cancel', label: t('Cancel'), variant: 'ghost' };
      return row;
    }

    if (ui && ui.signingIn === h.id) {
      row.state = 'signing';
      row.badge = { tone: 'info', text: t('Signing in'), spinner: true };
      row.status.text = meta.flow === 'device' ? t('Waiting for approval on another device')
        : meta.flow === 'code' ? t('Waiting for the code from the sign-in page')
          : meta.flow === 'redirect' ? t('Waiting for the Google sign-in') : t('Waiting for the browser sign-in');
      row.menu = [];
      return row;
    }

    if (ui && ui.switchingSignIn === h.id) {
      row.state = 'signing';
      row.badge = { tone: 'info', text: t('Switching'), spinner: true };
      row.status.text = t('Pointing {product} at this sign-in', { product: 'T3 Code' });
      row.menu = [];
      return row;
    }

    const notice = ui && ui.notices ? ui.notices.get(act.key) : null;
    if (h.managedBy === 't3') return t3AgentRow(row, h, meta, notice, updateAvailable, latest);

    if (!h.installed) {
      if (h.failed && h.failure) {
        // The install itself failed: that needs the user, and the verb is Retry.
        row.state = 'failed';
        row.attention = true;
        row.status = { dot: 'danger', text: failure(FAILED[h.operation] || t('Failed'), h.failure) };
        row.action = { cmd: 'harness.install', label: tc('button', 'Retry'), icon: 'refresh-cw', variant: 'warning' };
      } else {
        row.state = 'missing';
        row.status.text = meta.requiresNightly ? t('Not installed · requires {product} Nightly', { product: 'T3 Code' }) : t('Not installed');
        row.action = { cmd: 'harness.install', label: tc('button', 'Install'), icon: 'download' };
      }
      row.menu = meta.pinned ? [] : [{ cmd: 'harness.version', label: t('Install a specific version…'), icon: 'history' }];
      row.notice = distinctNotice(notice, row.status);
      return row;
    }

    // Installed: what the user should do next decides the one visible verb.
    const lastFailed = Boolean(h.failed && h.failure && h.operation && h.operation !== 'install');
    if (!h.runnable) {
      row.state = 'failed';
      row.attention = true;
      row.status = { dot: 'danger', text: h.failure ? failure(t('Not runnable'), h.failure) : t('Installed but not runnable') };
      row.action = { cmd: 'harness.install', label: tc('button', 'Reinstall'), icon: 'refresh-cw', variant: 'warning' };
    } else if (lastFailed) {
      row.state = 'failed';
      row.attention = true;
      row.status = { dot: 'danger', text: failure(FAILED[h.operation] || t('Failed'), h.failure) };
      row.action = { cmd: h.operation === 'uninstall' ? 'harness.uninstall' : 'harness.update', label: tc('button', 'Retry'), icon: 'refresh-cw', variant: 'warning' };
    } else if (meta.flow === 'terminal' && h.signedIn !== true) {
      row.state = 'unknown';
      row.status.text = tc('button', 'Sign in') + ' · ' + meta.command;
      row.action = updateAvailable
        ? { cmd: 'harness.update', label: tc('button', 'Update') }
        : { cmd: 'copy', text: meta.command, label: t('Copy command') };
    } else if (h.signedIn === false) {
      row.state = 'signin';
      row.attention = true;
      row.status = { dot: 'warn', text: isKey && !meta.subscription ? t('No provider key yet') : t('Not signed in') };
      // Pi's sheet takes a key or explains its subscription sign-in.
      row.action = isKey
        ? { cmd: 'harness.apikey', label: meta.subscription ? tc('button', 'Sign in') : t('Add key'), icon: meta.subscription ? 'log-in' : 'key-round', variant: 'primary' }
        : { cmd: 'harness.signin', label: tc('button', 'Sign in'), icon: 'log-in', variant: 'primary' };
    } else if (h.signedIn !== true) {
      row.state = 'unknown';
      row.status.text = h.id === 'muse' && h.credentialsPresent
        ? t('Credentials saved, checked when you first use it') : t('Couldn’t check its sign-in');
      if ((h.id === 'muse' || h.id === 'pi') && updateAvailable) row.action = { cmd: 'harness.update', label: tc('button', 'Update') };
    } else {
      row.state = updateAvailable ? 'update' : 'ok';
      // The version beside the name says when there is a newer one; the
      // status says only how it is signed in.
      const names = (ui && (h.id === 'pi' ? ui.piNames : ui.providerNames)) || [];
      row.status.text = !isKey || !names.length ? signedInAs(h)
        : meta.subscription ? t('Signed in to {names}', { names: listOf(names) })
          : tn(names.length, 'Key saved for {names}', 'Keys saved for {names}', { names: listOf(names) });
      // T3 Code's own ChatGPT connection doesn't read this sign-in. Someone may
      // have chosen it and it may work, so this is said and offered, not flagged.
      if (h.t3OwnSignIn) row.status.text = t('{status} · Not used by {product}', { status: row.status.text, product: 'T3 Code' });
      // Once a provider key is saved, the same sheet adds, lists and removes
      // keys, so the button says so. Pi's environment keys and models.json
      // providers are not saved keys: there is nothing to manage for them.
      const saved = h.id === 'pi' ? (ui && ui.piSaved) || 0 : names.length;
      if (updateAvailable) row.action = { cmd: 'harness.update', label: tc('button', 'Update') };
      else if (isKey) row.action = { cmd: 'harness.apikey', label: saved ? t('Manage keys') : t('Add key'), icon: 'key-round' };
      else if (h.t3OwnSignIn) row.action = { cmd: 'harness.useCli', label: t('Use in {product}', { product: 'T3 Code' }) };
    }
    row.notice = distinctNotice(notice, row.status);
    row.held = null;

    if (upgradeAvailable && h.runnable && !lastFailed && row.state !== 'signin') {
      row.action = { cmd: 'harness.upgrade', label: t('Upgrade to v2…'), icon: 'circle-arrow-up' };
    }

    // Everything else is one press away in the menu.
    if (updateAvailable) row.menu.push({ cmd: 'harness.update', label: h.id === 'opencode' ? t('Update v{major} to {version}', { major: parseVersion(version).core[0], version: latest }) : t('Update to {version}', { version: latest }), icon: 'circle-arrow-up' });
    if (updateAvailable && meta.flow === 'terminal' && h.signedIn !== true) row.menu.push({ cmd: 'copy', label: t('Copy {agent} sign-in command', { agent: meta.name }), icon: 'copy', args: { text: meta.command } });
    if (upgradeAvailable) row.menu.push({ cmd: 'harness.upgrade', label: t('Upgrade to v2…'), icon: 'circle-arrow-up' });
    if (!meta.pinned) row.menu.push({ cmd: 'harness.version', label: t('Install a specific version…'), icon: 'history' });
    if (h.canSetKey) row.menu.push({ cmd: 'harness.apikey', label: meta.subscription ? t('Sign-ins and keys…') : isKey ? t('Add a provider key…') : t('Use an API key…'), icon: 'key-round' });
    if (h.canSetKey && meta.subscription) row.menu.push({ cmd: 'harness.subscription', label: t('Sign in with a subscription…'), icon: 'log-in' });
    if (h.canSignIn && h.runnable && row.state !== 'signin') row.menu.push({ cmd: 'harness.signin', label: t('Sign in again'), icon: 'log-in' });
    if (h.t3OwnSignIn && h.signedIn === true) row.menu.push({ cmd: 'harness.useCli', label: t('Use this sign-in in {product}…', { product: 'T3 Code' }), icon: 'log-in' });
    row.menu.push({ sep: true });
    row.menu.push({ cmd: 'harness.uninstall', label: t('Uninstall…'), icon: 'trash-2', danger: true });
    return row;
  };

  /**
   * An agent T3 Code installs and signs in itself (Antigravity): T3's
   * installer and T3's Google sign-in, and no release to pick - T3 installs
   * the one it supports, and an update is T3 supporting a newer one.
   */
  const t3AgentRow = (row, h, meta, notice, updateAvailable, latest) => {
    if (h.reachable === false) {
      row.state = 'unreachable';
      row.status = { dot: 'warn', text: h.error ? t('{product} did not answer: {error}', { product: 'T3 Code', error: h.error }) : t('{product} did not answer', { product: 'T3 Code' }) };
      row.notice = distinctNotice(notice, row.status);
      return row;
    }
    if (!h.installed) {
      if (h.failed && h.failure) {
        row.state = 'failed';
        row.attention = true;
        row.status = { dot: 'danger', text: failure(FAILED.install, h.failure) };
        row.action = { cmd: 'harness.install', label: tc('button', 'Retry'), icon: 'refresh-cw', variant: 'warning' };
      } else {
        row.state = 'missing';
        row.status.text = h.downloadBytes ? t('Not installed · a {size} download, through {product}', { size: formatBytes(h.downloadBytes), product: 'T3 Code' }) : t('Not installed · {product} installs it', { product: 'T3 Code' });
        row.action = { cmd: 'harness.install', label: tc('button', 'Install'), icon: 'download' };
      }
      row.notice = distinctNotice(notice, row.status);
      return row;
    }
    const signIn = { cmd: 'harness.signin', label: tc('button', 'Sign in'), icon: 'log-in' };
    if (h.enabled === false) {
      row.state = 'off';
      row.status.text = t('Installed · turned off in {product}', { product: 'T3 Code' });
      row.action = { cmd: 'harness.enable', label: t('Turn on'), icon: 'circle-check' };
    } else if (h.t3Status === 'error') {
      row.state = 'failed';
      row.attention = true;
      row.status = { dot: 'danger', text: h.t3Message || t('{product} reports a problem with {name}', { product: 'T3 Code', name: meta.name }) };
      row.action = signIn;
    } else if (h.signedIn === false) {
      row.state = 'signin';
      row.attention = true;
      row.status = { dot: 'warn', text: t('Not signed in') };
      row.action = Object.assign({ variant: 'primary' }, signIn);
    } else if (updateAvailable) {
      row.state = 'update';
      row.status.text = h.signedIn ? (h.account ? t('Signed in as {account}', { account: h.account }) : t('Signed in')) : t('Installed');
      row.action = { cmd: 'harness.update', label: tc('button', 'Update') };
    } else if (h.signedIn === true) {
      row.state = 'ok';
      row.status.text = h.account ? t('Signed in as {account}', { account: h.account }) : t('Signed in');
    } else {
      // T3 checks the Google account when Antigravity is used, so "not
      // checked" is not "signed out": offer the sign-in, do not ask for it.
      row.state = 'unchecked';
      row.status.text = t('Installed · Google sign-in not checked yet');
      row.action = signIn;
    }
    row.notice = distinctNotice(notice, row.status);
    if (updateAvailable) row.menu.push({ cmd: 'harness.update', label: t('Update to {version}', { version: latest }), icon: 'circle-arrow-up' });
    if (h.canSignIn && !(row.action && row.action.cmd === 'harness.signin')) row.menu.push({ cmd: 'harness.signin', label: h.signedIn ? t('Sign in again') : tc('button', 'Sign in'), icon: 'log-in' });
    if (h.canRemove !== false) {
      row.menu.push({ sep: true });
      row.menu.push({ cmd: 'harness.uninstall', label: t('Uninstall…'), icon: 'trash-2', danger: true });
    }
    return row;
  };

  const agentRows = (status, ui, now) => {
    const list = (status && status.harnesses) || [];
    const byId = new Map(list.map((h) => [h.id, h]));
    const ids = [...AGENT_ORDER.filter((id) => byId.has(id)), ...list.map((h) => h.id).filter((id) => !AGENT_ORDER.includes(id))];
    return ids.map((id) => agentRow(byId.get(id), status, ui, now));
  };

  // ------------------------------------------------------------ toolchains --
  // The five toolchains the image installs and the tools added on top of them
  // (any other mise tool in the global config) share one row model: the same
  // states, verbs and menu, each under its own commands (toolchain.update,
  // package.update, ...).

  /** Two letters for a tile: "Jq", "Ri", "Ku". */
  const monogram = (name) => {
    const letters = String(name || '?').replace(/[^A-Za-z0-9]/g, '') || '?';
    return letters[0].toUpperCase() + (letters[1] || '').toLowerCase();
  };

  /** "Provides rg", "Provides node, npm and npx": said only when the commands are not just the name. */
  const providesText = (name, bins) => {
    const list = (bins || []).filter(Boolean);
    if (!list.length || (list.length === 1 && list[0] === name)) return null;
    const shown = list.length > 3 ? list.slice(0, 3).concat(tn(list.length - 3, '{count} more', '{count} more')) : list;
    return t('Provides {commands}', { commands: listOf(shown) });
  };

  const toolRow = (tool, target, status, ui, now) => {
    const isPackage = target === 'package';
    const meta = isPackage
      ? { name: tool.name || tool.id, mono: monogram(tool.name || tool.id), detail: providesText(tool.name || tool.id, tool.bins) }
      : TOOLCHAINS[tool.id] || SOURCE_CONTROL[tool.id] || { name: tool.name || tool.id, mono: String(tool.id || '?').slice(0, 2) };
    const cmd = (verb) => target + '.' + verb;
    const act = activityOf(status, target, tool.id, ui);
    const version = tool.version || null;
    // A stale server/cache may still name a Rust channel. It is not a release
    // number and must not become an update arrow or a newer-version offer.
    const latest = target === 'toolchain' && tool.id === 'rust' && !parseVersion(tool.latestVersion).numeric
      ? null : tool.latestVersion || null;
    const updateAvailable = Boolean(tool.installed && isNewer(latest, version));
    const held = tool.installed ? heldRelease(tool, version, status, now) : null;
    const runningKind = act.serverQueued ? null : (act.ownOp && act.ownOp.kind) || (act.pending && act.pending.kind)
      || (tool.inProgress ? tool.operation || 'install' : null) || (act.fromSetup ? 'install' : null) || act.busy;
    const planned = ((status.setup && status.setup.items) || []).some((i) => (i.kind === 'toolchain' || i.kind === 'source-control') && i.id === tool.id);
    // What the global config asks for when it is not an exact version
    // (`latest`, `3`): the row says so instead of implying a pin.
    const follows = isPackage && tool.requestedVersion && version && tool.requestedVersion !== version ? tool.requestedVersion : null;

    const row = {
      id: tool.id,
      key: act.key,
      target,
      name: meta.name,
      mono: meta.mono,
      mark: meta.mark || null,
      hue: '--id-toolchain',
      version,
      latest: updateAvailable ? latest : null,
      updateAvailable,
      state: 'ok',
      status: { dot: null, text: '' },
      badge: null,
      action: null,
      menu: [],
      progress: null,
      cancellable: false,
      attention: false,
      dim: false,
      description: isPackage ? tool.description || null : null,
      bins: isPackage ? tool.bins || [] : [],
      // An added tool has no mark of its own; one icon reads better than "No" or "Yt".
      icon: isPackage ? 'terminal' : null,
    };

    if (runningKind) {
      row.state = 'running';
      row.kind = runningKind;
      row.badge = { tone: 'info', text: WORKING[runningKind] || t('Working'), spinner: true };
      row.progress = act.progress || { phase: null, pct: null };
      row.cancellable = Boolean(act.ownOp);
      const parts = [];
      if (meta.detail) parts.push(meta.detail);
      if (runningKind === 'update' && version && latest && latest !== version) row.versionTo = latest;
      if (runningKind === 'update' && version) parts.push(t('{version} keeps working until this finishes', { version }));
      else if (act.fromSetup) parts.push(t('First start installs it in the background'));
      row.status.text = dotted(...parts);
      if (row.cancellable) row.action = { cmd: 'op.cancel', label: t('Cancel'), variant: 'ghost' };
      return row;
    }
    if (act.queued || act.serverQueued) {
      row.state = 'queued';
      row.badge = { tone: null, text: t('Queued') };
      row.status.text = act.serverQueued ? t('Starts when the install ahead of it finishes') : t('First start installs it in the background');
      if (act.serverQueued) row.action = { cmd: 'op.cancel', label: t('Cancel'), variant: 'ghost' };
      return row;
    }
    const notice = ui && ui.notices ? ui.notices.get(act.key) : null;

    if (!tool.installed) {
      row.dim = true;
      if (tool.failed && tool.failure) {
        row.state = 'failed';
        row.attention = true;
        row.status = { dot: 'danger', text: failure(FAILED[tool.operation] || t('Failed'), tool.failure) };
        row.action = { cmd: cmd('install'), label: tc('button', 'Retry'), icon: 'refresh-cw', variant: 'warning' };
        // A first install that never reached the config has nothing to
        // uninstall; it can only be retried, or taken off the list.
        if (isPackage && !tool.configured) row.menu.push({ cmd: 'package.dismiss', label: t('Remove from this list'), icon: 'x' });
      } else {
        row.state = 'missing';
        if (isPackage || planned || !status.setup || status.setup.state === 'off') row.status.text = t('Not installed');
        else row.status = { dot: null, text: t('Not installed · left out of {code}'), code: 'T3_PREINSTALL' };
        row.action = { cmd: cmd('install'), label: tc('button', 'Install'), icon: 'download' };
      }
      row.notice = distinctNotice(notice, row.status);
      return row;
    }
    if (tool.failed && tool.failure && tool.operation && tool.operation !== 'install') {
      row.state = 'failed';
      row.attention = true;
      row.status = { dot: 'danger', text: failure(FAILED[tool.operation] || t('Failed'), tool.failure) };
      row.action = { cmd: cmd(tool.operation === 'uninstall' ? 'uninstall' : 'update'), label: tc('button', 'Retry'), icon: 'refresh-cw', variant: 'warning' };
    } else if (updateAvailable) {
      row.state = 'update';
      row.status.text = meta.detail || t('Installed');
      row.action = { cmd: cmd('update'), label: tc('button', 'Update') };
    } else {
      const unchecked = Boolean(status.updates?.errors?.[target + ':' + tool.id]);
      const upToDate = !follows && !held && !unchecked && Boolean(latest);
      const plain = follows ? t('follows {version}', { version: follows }) : held ? held.text : unchecked ? t('couldn’t check for updates') : latest ? t('up to date') : null;
      row.status.text = meta.detail ? dotted(meta.detail, plain)
        : upToDate ? t('Up to date') : dotted(t('Installed'), plain);
    }
    row.notice = distinctNotice(notice, row.status);
    row.held = held;
    if (updateAvailable) row.menu.push({ cmd: cmd('update'), label: t('Update to {version}', { version: latest }), icon: 'circle-arrow-up' });
    else if (!latest) row.menu.push({ cmd: cmd('update'), label: t('Update to the latest'), icon: 'circle-arrow-up' });
    // Toolchains take only mise's newest; an added tool installs any release named.
    if (held && isPackage) row.menu.push({ cmd: 'release.now', label: t('Install {version} now', { version: held.version }), icon: 'download', args: { version: held.version } });
    if (isPackage) row.menu.push({ cmd: 'package.version', label: t('Install a specific version…'), icon: 'history' });
    row.menu.push({ sep: true });
    row.menu.push({ cmd: cmd('uninstall'), label: t('Uninstall…'), icon: 'trash-2', danger: true });
    return row;
  };

  const toolchainRow = (tool, status, ui, now) => toolRow(tool, 'toolchain', status, ui, now);
  const toolchainRows = (status, ui, now) => ((status && status.toolchains) || []).map((tool) => toolRow(tool, 'toolchain', status, ui, now));
  // ------------------------------------------------------- source control --
  /** "Signed in as ana on gitlab.com", with what the CLI says of itself. */
  const signedInText = (a) => a.account && a.host ? t('Signed in as {account} on {host}', { account: a.account, host: a.host })
    : a.account ? t('Signed in as {account}', { account: a.account })
      : a.host ? t('Signed in to {host}', { host: a.host }) : t('Signed in');
  /** "Sign-in could not be checked: gitlab.example.com does not resolve": a check that got no answer, and why, kept to a line. */
  const uncheckedText = (a) => {
    const why = a && a.detail ? String(a.detail).trim() : '';
    return why ? t('Sign-in could not be checked: {reason}', { reason: why.length > 90 ? why.slice(0, 89) + '…' : why }) : t('Sign-in could not be checked');
  };

  /**
   * One source control CLI. The ones mise installs are toolchain rows (same
   * verbs, queue and commands) that also say which host they are for and who
   * is signed in; one that is installed and signed out needs the user, since
   * T3 Code cannot use it. The image's gh has no verbs, and is never a
   * warning: plenty of servers never talk to GitHub. Nor has a CLI that an
   * added tool provides (`providedBy`): it is updated and removed there, and
   * only signed in to here.
   */
  const sourceControlRow = (c, status, ui, now) => {
    const meta = SOURCE_CONTROL[c.id] || { name: c.name || c.id, mono: String(c.id || '?').slice(0, 2), provider: c.provider || '' };
    const auth = c.auth || null;
    const signIn = { cmd: 'scm.signin', label: tc('button', 'Sign in'), icon: 'log-in' };
    const withToken = { cmd: 'scm.token', label: t('Sign in with a token…'), icon: 'key-round' };
    const added = !c.inImage && !c.installed && c.providedBy ? c.providedBy : null;
    const missing = (c.missingExtensions || []).filter(Boolean);
    let row;
    if (c.inImage || added) {
      const present = c.inImage ? c.installed : true;
      row = {
        id: c.id, key: 'toolchain:' + c.id, target: 'toolchain', name: meta.name, mono: meta.mono, mark: meta.mark || null, hue: '--id-toolchain',
        version: (added ? added.version : c.version) || null, latest: null, updateAvailable: false, state: present ? 'ok' : 'missing',
        status: { dot: null, text: '' }, badge: { tone: null, text: added ? t('Added tool') : t('In the image') }, action: null, menu: [],
        progress: null, cancellable: false, attention: false, dim: !present, description: null, bins: [],
      };
      // The image always has gh: one that is not there did not answer.
      row.status.text = !present ? t('Could not be run')
        : auth && auth.status === 'authenticated' ? signedInText(auth)
          : auth && auth.status === 'unauthenticated' ? (auth.host ? t('Not signed in to {host}', { host: auth.host }) : t('Not signed in'))
            : auth && auth.status === 'unknown' ? uncheckedText(auth)
              : added ? t('From {tool}, under Added tools', { tool: added.tool }) : t('Part of the image');
      if (added && missing.length) {
        // An added az without azure-devops cannot reach a repository. It is
        // the added tool's, so the fix is az's own command.
        row.state = 'failed';
        row.attention = true;
        row.status = { dot: 'warn', text: t('Missing the {extensions} extension:', { extensions: listOf(missing) }), code: 'az extension add --name ' + missing[0] };
      } else if (present && auth && auth.status === 'unauthenticated') {
        // gh's is offered, never pressed on anyone: a quiet button. One the
        // user added is one they mean to use, like a CLI installed here.
        row.action = added ? Object.assign({ variant: 'primary' }, signIn) : signIn;
        if (added) { row.state = 'signin'; row.attention = true; row.status.dot = 'warn'; }
        // A device code is the quick way in; a token is for another server
        // (GitHub Enterprise) or a token with narrower scopes.
        if (meta.flow === 'device' && meta.tokenCommand) row.menu = [withToken];
      }
    } else {
      row = toolRow(c, 'toolchain', status, ui, now);
      if (row.state === 'missing') row.status = { dot: null, text: t('Not installed') };
      const settled = row.state === 'ok' || row.state === 'update';
      if (settled && missing.length) {
        // az without azure-devops cannot reach a repository: installing it
        // again adds the extension.
        row.state = 'failed';
        row.attention = true;
        row.status = { dot: 'warn', text: t('Missing the {extensions} extension', { extensions: listOf(missing) }) };
        row.action = { cmd: 'toolchain.update', label: tc('button', 'Repair'), icon: 'wrench', variant: 'warning' };
        row.repair = true;
      } else if (settled && auth && auth.status === 'authenticated') {
        row.status = { dot: null, text: signedInText(auth) };
      } else if (settled && auth && auth.status === 'unauthenticated') {
        row.state = 'signin';
        row.attention = true;
        row.status = { dot: 'warn', text: auth.host ? t('Not signed in to {host}', { host: auth.host }) : t('Not signed in') };
        // Signed out wins the one visible verb; an update stays in the menu.
        row.action = Object.assign({ variant: 'primary' }, signIn);
      } else if (settled && auth && auth.status === 'unknown') {
        // What T3 Code cannot be sure of comes first; an update after it, as
        // for a signed-in row.
        row.status = { dot: null, text: uncheckedText(auth) };
      }
    }
    const usable = Boolean(c.installed || added) && !c.inProgress && row.state !== 'running' && row.state !== 'queued';
    if (ui && (ui.signingIn === c.id || ui.signingOut === c.id) && (c.installed || added)) {
      const out = ui.signingOut === c.id;
      row.state = 'signing';
      row.badge = { tone: 'info', text: out ? t('Signing out') : t('Signing in'), spinner: true };
      row.status = { dot: null, text: out ? (auth && auth.host && meta.tokenCommand ? t('Signing out of {host}', { host: auth.host }) : t('Signing out')) : t('Waiting for approval on another device') };
      row.action = null;
      row.menu = [];
    } else if (usable && auth) {
      const extra = [];
      if (auth.status === 'unauthenticated') {
        // Signing in is the row's one button, unless something else holds it
        // (a failed update's Retry): then it waits here.
        if (!row.action || row.action.cmd !== 'scm.signin') extra.push(Object.assign({}, signIn, { label: t('Sign in…') }));
      } else {
        // Signed in, or not known: another account or host, and out again. Not
        // known keeps the host it had, so signing in again is the way back.
        if (meta.flow === 'device') extra.push({ cmd: 'scm.signin', label: t('Sign in again…'), icon: 'log-in' }, ...(meta.tokenCommand ? [withToken] : []));
        else extra.push({ cmd: 'scm.signin', label: auth.status === 'authenticated' ? t('Sign in to another host…') : t('Sign in again…'), icon: 'log-in' });
        // A CLI with a sign-in per host signs out of that one; az of everything.
        if (auth.status === 'authenticated' || auth.host) {
          const outOf = auth.host && meta.tokenCommand ? auth.host : null;
          extra.push({ cmd: 'scm.signout', label: outOf ? t('Sign out of {host}…', { host: outOf }) : t('Sign out…'), icon: 'log-out', host: outOf });
        }
      }
      const fresh = extra.filter((item) => !row.menu.some((m) => m.cmd === item.cmd && m.label === item.label));
      const at = row.menu.findIndex((m) => m.sep);
      row.menu = at === -1 ? [...row.menu, ...fresh] : [...row.menu.slice(0, at), ...fresh, ...row.menu.slice(at)];
    }
    row.mark = meta.mark || null;
    row.provider = meta.provider;
    row.command = meta.command || meta.tokenCommand;
    row.flow = meta.flow;
    row.inImage = Boolean(c.inImage);
    row.providedBy = added ? added.tool : null;
    row.auth = auth;
    return row;
  };
  /** In the server's order, which is its catalogue's. */
  const sourceControlRows = (status, ui, now) =>
    ((status && status.sourceControl) || []).map((c) => sourceControlRow(c, status || {}, ui, now));
  /** The source control rows that are managed like a toolchain: not the image's gh, nor one an added tool provides. */
  const managedSourceControlRows = (status, ui, now) => sourceControlRows(status, ui, now).filter((row) => !row.inImage && !row.providedBy);

  /** The name a tool's row shows: its registry name, or the last part of a backend spec (npm:@biomejs/biome -> biome). */
  const toolName = (id) => {
    const spec = String(id || '');
    const name = spec.slice(spec.indexOf(':') + 1);
    return name.split('/').filter(Boolean).pop() || name || spec;
  };

  let packageNameCollator;
  const comparePackages = (a, b) => {
    packageNameCollator ??= new Intl.Collator('en', { sensitivity: 'base' });
    return packageNameCollator.compare(a.name, b.name) || a.id.localeCompare(b.id);
  };

  /**
   * Tools added beyond the toolchains: any other mise tool in the global
   * config. A tool still waiting in the queue (or whose request is in flight)
   * is not in /status yet - the manager lists it once its job holds the lock -
   * so it gets a row from the operation, and shows as queued from the click on.
   */
  const packageRows = (status, ui, now) => {
    const s = status || {};
    const list = [...(s.packages || [])];
    const waiting = [
      ...Object.entries(s.operations || {}).filter(([, op]) => op.state === 'queued' || op.state === 'running').map(([key]) => key),
      ...((ui && ui.pending && [...ui.pending.keys()]) || []),
      ...((ui && ui.busy && [...ui.busy.keys()]) || []),
    ];
    for (const key of waiting) {
      if (!key.startsWith('package:')) continue;
      const id = key.slice('package:'.length);
      const busyKind = ui && ui.busy && ui.busy.get(key);
      // An uninstall in flight is for a row that is already listed.
      if (busyKind === 'uninstall' || list.some((p) => p.id === id)) continue;
      list.push({ id, name: toolName(id), configured: false, installed: false, version: null });
    }
    // By the name a row shows (npm:prettier reads as prettier), so a tool that
    // is still waiting to start already sits where it will stay.
    return list.map((p) => toolRow(p, 'package', s, ui, now))
      .sort(comparePackages);
  };

  // ----------------------------------------------------------- added tools --
  // Names an agent or a toolchain is managed under. The server refuses them as
  // added tools; the Add a tool search shows them, but says where they live.
  const PAGE_AGENTS = t('Agents'), PAGE_TOOLCHAINS = t('Toolchains'), PAGE_SOURCE_CONTROL = t('Source control');
  const MANAGED_ON = {
    claude: PAGE_AGENTS, 'claude-code': PAGE_AGENTS, codex: PAGE_AGENTS, opencode: PAGE_AGENTS, grok: PAGE_AGENTS, cursor: PAGE_AGENTS,
    copilot: PAGE_AGENTS, 'npm:@github/copilot': PAGE_AGENTS,
    fx: PAGE_AGENTS, 'http:vercel-fx': PAGE_AGENTS,
    kiro: PAGE_AGENTS, 'http:kiro-cli': PAGE_AGENTS,
    'cursor-agent': PAGE_AGENTS, 'cursor-cli': PAGE_AGENTS, muse: PAGE_AGENTS, 'muse-code': PAGE_AGENTS, pi: PAGE_AGENTS, 'npm:@earendil-works/pi-coding-agent': PAGE_AGENTS,
    'npm:@opencode/cli': PAGE_AGENTS, '@opencode/cli': PAGE_AGENTS,
    go: PAGE_TOOLCHAINS, rust: PAGE_TOOLCHAINS, bun: PAGE_TOOLCHAINS, deno: PAGE_TOOLCHAINS, uv: PAGE_TOOLCHAINS,
    // The source control CLIs, under every name mise knows them by.
    glab: PAGE_SOURCE_CONTROL, 'azure-cli': PAGE_SOURCE_CONTROL, azure: PAGE_SOURCE_CONTROL, 'pipx:azure-cli': PAGE_SOURCE_CONTROL,
    'pypi:azure-cli': PAGE_SOURCE_CONTROL, 'forgejo:forgejo-contrib/forgejo-cli': PAGE_SOURCE_CONTROL, 'forgejo:gitea/tea': PAGE_SOURCE_CONTROL,
  };
  const managedOn = (name) => MANAGED_ON[String(name || '')] || null;

  // A version as mise spells them; the server checks the same pattern.
  const VERSION_SPEC = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
  const isVersionSpec = (value) => VERSION_SPEC.test(String(value || '').trim());
  // `[backend:]name`, mirroring the server's check (docker/harness/packages.mjs).
  const TOOL_SPEC = /^(?:[a-z][a-z0-9-]{0,31}:)?[A-Za-z0-9@_][A-Za-z0-9@._/+-]{0,127}$/;
  const isToolSpec = (value) => {
    const id = String(value || '').trim();
    return TOOL_SPEC.test(id) && !id.includes('..') && !id.endsWith('/');
  };

  // A backend spec half typed ("npm:"): what goes after the colon, and a real
  // one to finish it with. mise has backends not listed here; they work the
  // same, and only miss out on the example.
  const SPEC_EXAMPLES = {
    npm: [t('package'), 'npm:prettier'],
    cargo: [t('crate'), 'cargo:ripgrep'],
    pipx: [t('package'), 'pipx:black'],
    gem: [t('gem'), 'gem:rubocop'],
    go: [t('module path'), 'go:golang.org/x/tools/gopls'],
    github: ['owner/repo', 'github:cli/cli'],
    gitlab: ['owner/repo', 'gitlab:gitlab-org/cli'],
    ubi: ['owner/repo', 'ubi:BurntSushi/ripgrep'],
    aqua: [t('package'), 'aqua:cli/cli'],
  };
  /** Backend specs to suggest when nothing in the registry matches. */
  const SPEC_SAMPLES = ['npm:prettier', 'cargo:ripgrep', 'github:cli/cli'];
  /** The backend of a search that is a backend and a colon, and nothing yet after it; else null. */
  const specPrefix = (query) => {
    const m = /^([a-z][a-z0-9-]{0,31}):$/.exec(String(query || '').trim());
    if (!m) return null;
    const known = SPEC_EXAMPLES[m[1]];
    return { backend: m[1], noun: known ? known[0] : null, example: known ? known[1] : null };
  };

  // A release as listed: a version string, or `{ version, waiting, prerelease,
  // releasedAt, supported }` from /harnesses/versions and /packages/versions.
  const versionOf = (release) => String((release && typeof release === 'object' ? release.version : release) || '');
  const under = (version, q) => version.startsWith(q + '.') || version.startsWith(q + '-') || version.startsWith(q + '+');

  /**
   * The release mise installs for a typed version, the way `mise latest
   * tool@1.3` reads it: exactly the one named, even one mise is still holding
   * back (naming it installs it at once); otherwise the newest under it segment
   * by segment (1.3 -> 1.3.10, never 1.37.1) that mise offers - not one still
   * waiting, not a preview. jq@1.7 is 1.7 even though 1.7.1 exists. Null when
   * it names none.
   */
  const resolveRelease = (releases, query) => {
    const q = String(query || '').trim();
    if (!q) return null;
    const list = releases || [];
    const exact = list.find((r) => versionOf(r) === q);
    if (exact) return versionOf(exact);
    const hit = list.find((r) => under(versionOf(r), q) && !(r && (r.waiting || r.prerelease)));
    return hit ? versionOf(hit) : null;
  };

  /**
   * The releases the version picker lists for what is typed, newest first: the
   * ones it names (the exact release and those under it), or, when it names
   * none - rc, part of a date - the ones containing it.
   */
  const matchReleases = (releases, query) => {
    const list = releases || [];
    const q = String(query || '').trim();
    if (!q) return list;
    const named = list.filter((r) => versionOf(r) === q || under(versionOf(r), q));
    return named.length ? named : list.filter((r) => versionOf(r).includes(q));
  };

  /** Which of the listed releases to highlight: the one the typed version installs, else the first. */
  const releaseIndex = (listed, query) => {
    const target = resolveRelease(listed, query);
    const at = target ? (listed || []).findIndex((r) => versionOf(r) === target) : -1;
    return at === -1 ? 0 : at;
  };

  /**
   * A release out but still inside mise's minimum release age: newer than what
   * is installed and than what mise offers as the newest. `when` says when mise
   * will offer it ("in 21 hours"), where the backend dates its releases.
   */
  const heldRelease = (tool, version, status, now) => {
    const newest = tool && tool.newestVersion;
    // mise can name a channel ("stable" for Rust) where a release would be;
    // a word is no release to wait for.
    if (!newest || !version || !parseVersion(newest).numeric || !isNewer(newest, version)) return null;
    if (tool.latestVersion && !isNewer(newest, tool.latestVersion)) return null;
    const releasedAt = toMs(tool.newestReleasedAt);
    const age = status && Number.isFinite(status.releaseAgeMs) ? status.releaseAgeMs : null;
    const availableAt = releasedAt !== null && age !== null ? releasedAt + age : null;
    return {
      version: newest,
      releasedAt,
      availableAt,
      // mise waits a day before it offers a release; say when, not why.
      text: availableAt !== null && availableAt > now ? t('{version} available {when}', { version: newest, when: relTime(availableAt, now) }) : t('{version} available once it’s a day old', { version: newest }),
    };
  };

  // What the search offers before anything is typed: common picks that are
  // not already in the image (which has git, gh, jq, ripgrep, fd, Node and
  // Python), each kept only if this mise's registry has it.
  const SUGGESTED_TOOLS = ['kubectl', 'helm', 'terraform', 'aws-cli', 'java', 'zig', 'pnpm', 'just', 'shellcheck', 'lazygit', 'k9s', 'duckdb'];
  // Well-known tools win a tie between equally good matches, so "kube" finds
  // kubectl before kubecm. Only a tie-break: a better match always comes first.
  const PROMINENT = new Set([...SUGGESTED_TOOLS,
    'node', 'python', 'ruby', 'php', 'dotnet', 'elixir', 'erlang', 'kotlin', 'lua', 'perl', 'gradle', 'maven', 'yarn',
    'gcloud', 'azure-cli', 'flyctl', 'opentofu', 'pulumi', 'packer', 'vault', 'kind', 'minikube', 'kustomize', 'helmfile',
    'argocd', 'stern', 'golangci-lint', 'ruff', 'prettier', 'biome', 'shfmt', 'hadolint', 'trivy', 'yq', 'fzf', 'bat',
    'eza', 'delta', 'lazydocker', 'hyperfine', 'sops', 'age', 'direnv', 'watchexec', 'neovim', 'tmux', 'hugo', 'buf',
    'protoc', 'bazel', 'cmake', 'task', 'mkcert', 'caddy', 'gh', 'glab', 'act', 'postgres', 'redis', 'sqlite']);

  /**
   * Rank registry entries for a query: the name itself, then an alias or a
   * command it provides (rg finds ripgrep), then a name that starts with or
   * contains it, then its description ("json" finds jq). The name's match is
   * returned so the option can bold it.
   */
  const searchRegistry = (entries, query, limit) => {
    const max = limit || 30;
    const list = entries || [];
    const q = String(query || '').trim().toLowerCase();
    if (!q) {
      const byName = new Map(list.map((e) => [e.name, e]));
      return SUGGESTED_TOOLS.map((name) => byName.get(name)).filter(Boolean).slice(0, max).map((entry) => ({ entry, match: null, score: 0 }));
    }
    const words = q.split(/\s+/);
    const scored = [];
    for (const entry of list) {
      const name = entry.name.toLowerCase();
      const others = (entry.aliases || []).concat(entry.bins || []).map((x) => String(x).toLowerCase());
      const at = name.indexOf(q);
      let score = -1;
      if (name === q) score = 0;
      else if (others.includes(q)) score = 1;
      else if (at === 0) score = 2;
      else if (others.some((x) => x.startsWith(q))) score = 3;
      else if (at > 0 && /[^a-z0-9]/.test(name[at - 1])) score = 4;
      else if (at > 0) score = 5;
      else {
        const hay = name + ' ' + others.join(' ') + ' ' + String(entry.description || '').toLowerCase();
        if (words.every((w) => new RegExp('(^|[^a-z0-9])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(hay))) score = 6;
        else if (words.every((w) => hay.includes(w))) score = 7;
      }
      if (score === -1) continue;
      scored.push({ entry, match: at >= 0 ? [at, at + q.length] : null, score });
    }
    const prominent = (e) => (PROMINENT.has(e.name) ? 0 : 1);
    scored.sort((a, b) => a.score - b.score || prominent(a.entry) - prominent(b.entry)
      || a.entry.name.length - b.entry.name.length || a.entry.name.localeCompare(b.entry.name));
    return scored.slice(0, max);
  };

  // ---------------------------------------------------------------- ports --
  const looksLikeDatabase = (port, process) => DATABASE_PORTS.has(Number(port)) || DATABASE_PROCESSES.test(String(process || ''));

  /** Rows from what is listening and what is published, in port order. */
  const portRows = (ports, ui, now) => {
    if (!ports) return [];
    const tunnels = new Map((ports.tunnels || []).map((tunnel) => [Number(tunnel.port), tunnel]));
    const details = new Map((ports.details || []).map((d) => [Number(d.port), d]));
    const numbers = [...new Set([...(ports.listening || []).map(Number), ...tunnels.keys()])].filter(Number.isFinite).sort((a, b) => a - b);
    return numbers.map((port) => {
      const tool = tunnels.get(port) || null;
      const d = details.get(port) || {};
      const busy = Boolean(ui && ui.portsBusy && ui.portsBusy.has(port));
      let state = tool ? tool.state : 'idle';
      if (busy && state !== 'open') state = 'starting';
      const process = d.process || null;
      const db = d.looksLikeDatabase === true || (d.looksLikeDatabase === undefined && looksLikeDatabase(port, process));
      const listening = (ports.listening || []).map(Number).includes(port);
      return {
        port,
        state,
        live: state === 'open',
        url: tool && tool.url ? tool.url : null,
        error: tool && tool.error ? tool.error : null,
        qr: tool && tool.qr ? tool.qr : null,
        startedAt: tool ? tool.startedAt : null,
        process,
        address: d.address || null,
        db,
        listening,
        expanded: Boolean(ui && ui.expandedPorts && ui.expandedPorts.has(port) && state === 'open'),
      };
    });
  };

  // -------------------------------------------------------------- devices --
  const deviceKind = (client) => {
    const c = client || {};
    const os = c.os || null;
    if (c.browser) return os ? t('{browser} on {os}', { browser: c.browser, os }) : c.browser;
    if (c.deviceType === 'desktop') return os ? t('{os} desktop app', { os }) : t('Desktop app');
    if (c.deviceType === 'mobile' || c.deviceType === 'tablet') return os ? t('{os} app', { os }) : t('Mobile app');
    return os || t('Client');
  };
  const deviceIcon = (client) => {
    const type = (client && client.deviceType) || 'unknown';
    if (type === 'mobile' || type === 'tablet') return 'smartphone';
    if (type === 'desktop') return 'laptop';
    return 'monitor';
  };
  // T3 records how a session began as its subject ("one-time-token" for any
  // browser paired by link), which is no name for a device; what the browser
  // is, is.
  const HOW_PAIRED = new Set(['one-time-token', 'desktop-bootstrap']);
  const deviceLabel = (c) => c.setupLabel || (c.client && c.client.label) || c.label || (c.subject && !HOW_PAIRED.has(c.subject) ? c.subject : null);
  /** What to call a paired device: its label, else what it is ("Safari on iOS"). */
  const deviceName = (session) => deviceLabel(session || {}) || deviceKind((session || {}).client);
  const deviceRows = (sessions, now) => (sessions || []).map((c) => {
    const label = deviceLabel(c);
    const name = label || deviceKind(c.client);
    const seen = c.connected ? t('active now') : c.lastConnectedAt ? t('seen {when}', { when: relTime(c.lastConnectedAt, now) }) : t('not connected yet');
    const ends = toMs(c.expiresAt);
    const days = ends === null ? null : Math.round((ends - now) / 86400000);
    return {
      id: c.sessionId,
      name,
      label: label || '',
      kind: deviceKind(c.client),
      icon: deviceIcon(c.client),
      connected: Boolean(c.connected),
      current: Boolean(c.current),
      // The kind once: as the name when there is no label, else beside it.
      status: dotted(label ? deviceKind(c.client) : null, seen),
      ends: ends === null ? null : (days <= 0 ? t('session ends today') : t('session ends {when}', { when: relTime(ends, now) })),
      seenTitle: c.lastConnectedAt ? t('Seen {when}', { when: absTime(c.lastConnectedAt) }) : '',
    };
  });
  const linkRows = (pairings, waitingId, now) => (pairings || []).map((l) => ({
    id: l.id,
    name: l.label || t('Unlabelled'),
    waiting: Boolean(waitingId && l.id === waitingId),
    status: t('Created {created} · expires {expires}', { created: relTime(l.createdAt, now), expires: relTime(l.expiresAt, now) }),
    expiresTitle: t('Expires {when}', { when: absTime(l.expiresAt) }),
  }));

  // -------------------------------------------------------------- connect --
  /**
   * T3 Connect as the page shows it, from status.connect (what T3 Code's CLI
   * has saved) and status.t3.pid (whether this page can restart T3 Code): a
   * badge, a line of text, and at most one action.
   *
   *   off        not set up
   *   restart    signed in; T3 Code makes the link when it next starts
   *   linking    T3 Code has started since, and is making it
   *   on         linked
   *   signin     set up, but its sign-in is gone
   *   unknown    the CLI's answer could not be read
   */
  const connectView = (s) => {
    const c = s && s.connect;
    const restartable = Boolean(s && s.t3 && s.t3.pid);
    if (!c) return { state: 'unknown', badge: null, text: t('Couldn’t read its state just now.'), action: null };
    if (c.state === 'on') {
      const publishOnly = c.preferences ? c.preferences.managedTunnelActive === false : c.linkMode === 'publish_only';
      return {
        state: 'on',
        badge: { tone: 'ok', text: tc('status', 'On') },
        text: publishOnly
          ? t('Linked to your T3 account for agent activity. Devices reach this server through your own address.')
          : t('Devices signed in to your T3 account reach this server through {relay}.', { relay: c.relayHost || t('T3’s relay') }),
        action: null,
        // Turning it off cuts devices off: a menu item and a confirmation away.
        menu: [{ cmd: 'connect.off', label: t('Turn off {product}…', { product: 'T3 Connect' }), icon: 'log-out', danger: true }],
      };
    }
    if (c.state === 'pending' && c.startedSinceLink === true) {
      return {
        state: 'linking',
        badge: { tone: 'info', text: t('Linking'), spinner: true },
        text: t('{product} is making the link. It can take a minute.', { product: 'T3 Code' }),
        action: null,
      };
    }
    if (c.state === 'pending') {
      return {
        state: 'restart',
        badge: { tone: 'info', text: t('Needs a restart') },
        text: restartable
          ? t('Signed in. {product} makes the link when it next starts.', { product: 'T3 Code' })
          : t('Signed in. {product} makes the link when it next starts, so restart the container.', { product: 'T3 Code' }),
        action: restartable ? { cmd: 'connect.restart', label: t('Restart {product}', { product: 'T3 Code' }), icon: 'refresh-cw' } : null,
      };
    }
    if (c.state === 'signin') {
      return {
        state: 'signin',
        badge: { tone: 'warn', text: c.revoked ? t('Removed') : t('Signed out') },
        text: c.revoked ? t('This server was removed from your T3 account. Set it up again to restore the link.') : t('Its sign-in is gone, so the link cannot be made until you sign in again.'),
        action: { cmd: 'connect.setup', label: c.revoked ? t('Set up again') : tc('button', 'Sign in'), icon: 'log-in' },
      };
    }
    return {
      state: 'off',
      badge: null,
      text: t('Reach this server from anywhere through T3’s relay, with no domain or tunnel of your own. Devices then sign in with your T3 account instead of a pairing link.'),
      action: { cmd: 'connect.setup', label: t('Set up'), icon: 'globe' },
    };
  };

  // ----------------------------------------------------------- public url --
  /** Where the public URL came from, as the page says it: "set here", "from Railway". */
  const publicUrlSource = (s) => {
    switch (s && s.publicUrlSource) {
      case 'env': return 'T3_PUBLIC_URL';
      case 'saved': return t('set here');
      case 'platform': return t('from {platform}', { platform: (s.publicUrlPlatform && s.publicUrlPlatform.platform) || t('the host') });
      default: return null;
    }
  };

  /**
   * The address this page is open on, when it is T3 Code's too: `ui.here` is
   * { url, local } once the page has confirmed that T3 Code answers on its own
   * origin with this server's environment. `local` means only this computer
   * can open it (localhost), which pairs a browser here and nothing else.
   */
  const hereOffer = (s, ui) => {
    const here = ui && ui.here;
    if (!here || !here.url || (s && s.publicUrl === here.url)) return null;
    return here;
  };

  // ------------------------------------------------------------ readiness --
  /**
   * The four steps from a fresh container to a working phone. Exactly one is
   * `todo` (the first not done) and carries the page's only primary button; a
   * later step that needs the user is `warn`.
   */
  const readiness = (status, ui) => {
    const s = status || {};
    const agents = agentRows(s, ui, 0);
    const notSigned = agents.filter((a) => a.state === 'signin');
    // Installed and able to work: signed in, or as far as this page can tell
    // (credentials saved that the agent checks on first use, or a Google
    // sign-in T3 Code checks when Antigravity runs).
    const saved = new Set((s.harnesses || []).filter((h) => h.credentialsPresent).map((h) => h.id));
    const ready = agents.filter((a) => ['ok', 'update', 'unchecked'].includes(a.state) || (a.state === 'unknown' && saved.has(a.id)));
    const unreadable = agents.filter((a) => a.state === 'unknown' && !saved.has(a.id));
    const anyAgent = (s.harnesses || []).some((h) => h.installed);
    const setupRunning = Boolean(s.setup && s.setup.state === 'running');
    const server = s.server || {};

    const urlStep = () => {
      const here = hereOffer(s, ui);
      if (s.publicUrl) return { id: 'url', title: t('Public URL set'), done: true, aside: publicUrlSource(s) };
      const step = { id: 'url', title: t('Set the public URL'), done: false };
      if (here && !here.local) {
        step.desc = t('Pairing links point at it. This page is open at {host}, and {product} answers there too.', { host: hostOf(here.url), product: 'T3 Code' });
        step.action = { cmd: 'url.use', label: t('Use {host}', { host: hostOf(here.url) }), icon: 'check' };
        step.alt = { cmd: 'url.edit', label: t('Other address') };
      } else {
        step.desc = here
          ? t('Pairing links point at it. {host} only opens on this computer, so a phone needs an address it can reach.', { host: hostOf(here.url) })
          : t('Pairing links point at it: the address your phone or browser uses to reach this server.');
        step.action = { cmd: 'url.edit', label: t('Set address'), icon: 'globe' };
      }
      return step;
    };

    const steps = [
      {
        id: 'server',
        title: server.ok ? t('Server running') : t('Start the server'),
        done: Boolean(server.ok),
        aside: server.ok ? dotted(server.version, s.t3 && s.t3.port ? t('port {port}', { port: s.t3.port }) : null) : null,
        desc: server.ok ? null : server.detail
          ? t('{product} is not answering yet ({detail}). It usually takes a few seconds after a start.', { product: 'T3 Code', detail: server.detail })
          : t('{product} is not answering yet. It usually takes a few seconds after a start.', { product: 'T3 Code' }),
        action: server.ok ? null : { cmd: 'refresh', label: t('Check again'), icon: 'refresh-cw' },
      },
      urlStep(s, ui),
      {
        id: 'pair',
        title: s.authLists?.session.available === false ? t('Reading paired devices') : (s.sessions || []).length ? t('Device paired') : t('Pair a device'),
        done: (s.sessions || []).length > 0,
        desc: s.authLists?.session.available === false ? t('The device list is loading in the background. This page updates automatically.')
          : !s.publicUrl ? t('A pairing link points at the public URL, so this comes after it.')
            : t('Scan the QR with the {product} app, or open the link in a browser.', { product: 'T3 Code' }),
        // Before there is an address there is nothing for a link to point at.
        action: s.authLists?.session.available === false || !s.publicUrl ? null : { cmd: 'pair.start', label: t('Create pairing link'), icon: 'link' },
      },
      {
        id: 'agents',
        title: notSigned.length === 0 && ready.length > 0 ? t('Agents signed in') : t('Sign in your agents'),
        // Done once an agent can work and none waits for a sign-in. One whose
        // sign-in cannot be checked from here (Muse checks on first use) is
        // not waiting on anyone, so it never holds the step open.
        done: notSigned.length === 0 && ready.length > 0,
        desc: notSigned.length
          ? tn(notSigned.length, '{names} is installed but not signed in.', '{names} are installed but not signed in.', { names: listOf(notSigned.map((a) => a.name)) })
          : setupRunning && !ready.length ? t('They are still installing. Each one can sign in as soon as it lands.')
            : !anyAgent ? t('No agent is installed yet.')
              : unreadable.length ? tn(unreadable.length, 'Couldn’t check whether {names} is signed in.', 'Couldn’t check whether {names} are signed in.', { names: listOf(unreadable.map((a) => a.name)) })
                : t('Install an agent that can sign in from here.'),
        action: notSigned.length
          ? { cmd: 'goto', route: 'agents', label: tc('button', 'Sign in') }
          : setupRunning && !anyAgent ? null : { cmd: 'goto', route: 'agents', label: t('Open agents') },
      },
    ];
    let todo = -1;
    steps.forEach((step, i) => {
      if (step.done) step.state = 'done';
      else if (todo === -1) { todo = i; step.state = 'todo'; }
      else step.state = step.id === 'agents' && notSigned.length ? 'warn' : '';
      // Only the next step's button is primary; a later step keeps an outline.
      if (step.action) step.action.variant = step.state === 'todo' ? 'primary' : undefined;
      if (step.state === 'done') { step.action = null; step.alt = null; }
    });
    const done = steps.filter((x) => x.done).length;
    const headlines = {
      server: [t('Waiting for {product} to start', { product: 'T3 Code' }), t('The server answers on its own port inside the container. This page notices as soon as it does.')],
      url: [t('Set the public URL'), t('A paired phone reaches this server at its public URL, so a pairing link needs one before anything else.')],
      pair: s.authLists?.session.available === false
        ? [t('Reading paired devices'), t('{product} is reading the device list in the background. This page updates automatically.', { product: 'T3 Code' })]
        : [t('Pair your first device'), t('A phone is enough to drive this server. Pairing takes one scan and no shell in the container.')],
      agents: [t('Sign in your agents'), t('Each agent signs in with its own flow, driven from here. Credentials stay on the volume.')],
    };
    const next = todo === -1 ? null : steps[todo];
    return {
      steps,
      done,
      total: steps.length,
      ready: todo === -1,
      next: next ? next.id : null,
      title: next ? headlines[next.id][0] : tc('status', 'Ready'),
      lede: next ? headlines[next.id][1] : '',
    };
  };

  /** "2 devices paired · 5 agents signed in · 5 toolchains · nothing needs you" */
  const readySummary = (status, ui, ports = null) => {
    const s = status || {};
    const agents = agentRows(s, ui, 0);
    const signed = agents.filter((a) => ['ok', 'update'].includes(a.state)).length;
    const tools = (s.toolchains || []).filter((tool) => tool.installed).length;
    const attention = needsYou(s, ports, ui).length;
    const keep = (text) => text.replace(/^(\d+) /, '$1\u00a0');
    return t('{devices} · {agents} · {toolchains} · {attention}', {
      devices: keep(tn((s.sessions || []).length, '{count} device paired', '{count} devices paired')),
      agents: keep(tn(signed, '{count} agent signed in', '{count} agents signed in')),
      toolchains: keep(tn(tools, '{count} toolchain', '{count} toolchains')),
      attention: attention ? keep(tn(attention, '{count} thing needs you', '{count} things need you')) : t('nothing needs you'),
    });
  };

  // -------------------------------------------------------- what needs you --
  /**
   * The container's own problems, as items for the Overview's Needs you: a
   * home or state folder the next recreate would leave behind, a filling disk,
   * an older image's settings, a T3 Code update that did not finish, and T3
   * Connect waiting on a restart. Each says what is wrong in a line and offers
   * the one thing to do about it.
   */
  const containerItems = (status) => {
    const s = status || {};
    const paths = s.paths || {};
    const out = [];
    const item = (id, tone, icon, name, text, action) => out.push({ target: 'server', id, key: 'server:' + id, tone, icon, name, text, action });
    const lost = (kind) => kind === 'anonymous' || kind === 'none';
    if (lost(paths.volumeKind)) {
      item('home', 'danger', 'folder', t('Recreating this container would lose its home folder'),
        paths.volumeKind === 'none' ? t('Agents, toolchains and caches are inside the container.') : t('Agents, toolchains and caches are on an anonymous volume.'),
        { cmd: 'volume.fix', id: 'home', label: t('How to fix') });
    }
    if (lost(paths.stateKind)) {
      item('state', 'danger', 'folder', t('Recreating this container would lose {product}’s state', { product: 'T3 Code' }),
        paths.stateKind === 'none' ? t('Conversations, sign-ins and settings are inside the container.') : t('Conversations, sign-ins and settings are on an anonymous volume.'),
        { cmd: 'volume.fix', id: 'state', label: t('How to fix') });
    }
    const disk = diskWarning(s);
    if (disk) {
      item('disk', disk, 'hard-drive', t('The disk is {percent}% full', { percent: s.storage.disk.usedPercent }),
        t('{size} free. Clearing caches and old versions makes room.', { size: formatBytes(s.storage.disk.availableBytes) }),
        { cmd: 'goto', route: 'storage', label: t('Free up space') });
    }
    const legacy = (s.legacyEnv || []).filter((name) => name !== 'PATH');
    if ((s.legacyEnv || []).length) {
      item('legacy', 'warn', 'triangle-alert', t('Settings left over from an older image'),
        legacy.length ? tn(legacy.length, '{names} is still set in the container. Nothing here uses them.', '{names} are still set in the container. Nothing here uses them.', { names: listOf(legacy) })
          : t('The old {name} is still set in the container. Nothing here uses them.', { name: 'PATH' }),
        { cmd: 'goto', route: 'server', label: tc('button', 'Review') });
    }
    const runtime = runtimeView(s);
    if (runtime && runtime.error) {
      item('runtime', 'warn', 'circle-arrow-up', t('{product}’s last update didn’t finish', { product: 'T3 Code' }), String(runtime.error).split('\n')[0],
        { cmd: 'goto', route: 'updates', label: tc('button', 'Review') });
    }
    const connect = connectView(s);
    if (connect.state === 'restart' && connect.action) {
      item('connect', 'warn', 'globe', t('{product} is waiting for a restart', { product: 'T3 Connect' }), t('{product} makes the link when it next starts.', { product: 'T3 Code' }), connect.action);
    }
    return out;
  };

  /**
   * What needs the person, worst first: anything failed, or lost on the next
   * recreate; then sign-ins and warnings. Agents, tools and source control
   * CLIs come as their own rows; a port that would not publish and the
   * container's own problems as items. Updates are not here: they are
   * offered, on Updates.
   */
  const needsYou = (status, ports, ui) => {
    const s = status || {};
    const rank = { failed: 0, signin: 1 };
    const rows = [
      ...agentRows(s, ui, 0).filter((a) => a.state in rank),
      ...[...toolchainRows(s, ui, 0), ...packageRows(s, ui, 0)].filter((tool) => tool.state === 'failed'),
      // Every CLI T3 Code would use and cannot yet, an added tool's too; the
      // image's gh is never pressed on anyone.
      ...sourceControlRows(s, ui, 0).filter((c) => !c.inImage && c.state in rank),
    ].map((row) => Object.assign(row, { severity: rank[row.state] }));
    const items = [...rows, ...containerItems(s).map((x) => Object.assign(x, { severity: x.tone === 'danger' ? 0 : 1 }))];
    if (ports) {
      for (const p of portRows(ports, ui, 0)) {
        if (p.state !== 'failed') continue;
        items.push({ target: 'port', id: p.port, key: 'port:' + p.port, tone: 'danger', icon: 'ethernet-port', severity: 0,
          name: t('Port {port} couldn’t be published', { port: p.port }), text: p.error || t('The tunnel failed.'),
          action: { cmd: 'port.publish', id: String(p.port), label: tc('button', 'Retry'), icon: 'refresh-cw' } });
      }
    }
    for (const item of s.credentials?.attention || []) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.id || '') || item.id.length > 64) continue;
      const warn = item.code === 'host-key-untrusted' || item.code === 'host-key-changed';
      items.push({ target: 'credential', id: item.id, key: 'credential:' + item.id, icon: 'key-round', tone: warn ? 'warn' : 'danger', severity: warn ? 1 : 0,
        name: item.id, text: credentialProblem(item.code), action: { cmd: 'goto', route: 'vault/' + item.id, label: tc('button', 'Review') } });
    }
    for (const item of s.gateways?.attention || []) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.id || '') || item.id.length > 64) continue;
      items.push({ target: 'gateway', id: item.id, key: 'gateway:' + item.id, icon: 'waypoints', tone: 'danger', severity: 0,
        name: item.name, text: item.message || t('This gateway isn’t answering.'), action: { cmd: 'goto', route: 'gateways/' + item.id, label: tc('button', 'Review') } });
    }
    // Stable within a severity: the order each page lists them in.
    return items.map((item, i) => [item, i]).sort((a, b) => a[0].severity - b[0].severity || a[1] - b[1]).map(([item]) => item);
  };

  // Credential copy is shared by list, sheets and Overview attention.
  const CREDENTIAL_RESULTS = {
    ssh: {
      "ok": {"tone": "ok", "row": [t('Connected'), '{when}'], "sheet": {"title": t('Connected {when}'), "desc": t('Signed in as {user}. The host key matched.')}, "action": tc('button', 'Test')},
      "key-rejected": {"tone": "danger", "row": [t('Key not accepted'), '{when}'], "sheet": {"title": t('Key not accepted'), "desc": t('{host} didn’t accept this key for {user}. Add its public key to the server, then test again.')}, "action": tc('button', 'Test')},
      "not-connected": {"tone": "muted", "row": [t('Not connected yet'), ''], "sheet": {"title": t('Not connected yet'), "desc": t('Its identity gets pinned the first time {host} is reached.')}, "action": tc('button', 'Test')},
      "auth-rejected": {"tone": "danger", "row": [t('Password rejected'), '{when}'], "sheet": {"title": t('Password rejected'), "desc": t('{host} didn’t accept the saved password for {user}. Replace it if it changed.')}, "action": t('Replace…')},
      "unreachable": {"tone": "danger", "row": [t('Unreachable'), '{when}'], "sheet": {"title": t('Couldn’t reach {host}'), "desc": t('Nothing answered on port {port}. Check the address, and that the server is on and allows SSH from here.')}, "action": tc('button', 'Test')},
      "timeout": {"tone": "danger", "row": [t('Timed out'), '{when}'], "sheet": {"title": t('Timed out'), "desc": t('{host} didn’t finish signing in within 15 seconds.')}, "action": tc('button', 'Test')},
      "host-key-untrusted": {"tone": "warn", "row": [t('Host key not trusted yet'), t('Agents can’t connect yet')], "sheet": {"title": t('Host key not trusted yet'), "desc": t('Compare {host}’s key with the server’s own, then trust it. Nothing signs in until you do.')}, "action": t('Review…')},
      "host-key-changed": {"tone": "warn", "row": [t('Host key changed'), t('Blocked until you review it')], "sheet": {"title": t('Host key changed'), "desc": t('{host} presents a different key than the one you trusted. Agents can’t connect until you review it.')}, "action": t('Review…')},
      "scan-failed": {"tone": "danger", "row": [t('Couldn’t read the host key'), '{when}'], "sheet": {"title": t('Couldn’t read {host}’s host key'), "desc": t('It answered on port {port} but didn’t offer an ed25519, ECDSA or RSA key.')}, "action": tc('button', 'Test')},
      "failed": {"tone": "danger", "row": [t('Failed'), '{when}'], "sheet": {"title": t('Couldn’t sign in'), "desc": t('SSH said: {line}')}, "action": tc('button', 'Test')},
    },
    api: {
      "ok": {"tone": "ok", "row": [t('Connected · HTTP {status}'), '{when}'], "sheet": {"title": t('Connected {when}'), "desc": t('GET {path} answered HTTP {status} in {ms} ms.')}, "action": tc('button', 'Test')},
      "rejected": {"tone": "danger", "row": [t('Rejected · HTTP {status}'), '{when}'], "sheet": {"title": t('Rejected · HTTP {status}'), "desc": t('Tested {when}. The service didn’t accept the saved {secretKind}. Replace it if it was revoked or expired.')}, "action": t('Replace…')},
      "not-found": {"tone": "danger", "row": [t('Test path not found · HTTP 404'), '{when}'], "sheet": {"title": t('Test path not found'), "desc": t('GET {path} answered HTTP 404. Check the test path and the base URL’s version.')}, "action": t('Edit…')},
      "http-error": {"tone": "danger", "row": [t('HTTP {status}'), '{when}'], "sheet": {"title": t('The service answered HTTP {status}'), "desc": t('GET {path} didn’t succeed. A test path must be an endpoint that accepts GET.')}, "action": tc('button', 'Test')},
      "redirect": {"tone": "danger", "row": [t('Redirected'), '{when}'], "sheet": {"title": t('The service redirected the request'), "desc": t('Requests never follow redirects, so the key isn’t sent elsewhere. Use the address it redirects to as the base URL.')}, "action": t('Edit…')},
      "certificate": {"tone": "danger", "row": [t('Certificate not trusted'), '{when}'], "sheet": {"title": t('Certificate not trusted'), "desc": t('{host}’s HTTPS certificate didn’t verify, so the key wasn’t sent.')}, "action": tc('button', 'Test')},
      "unreachable": {"tone": "danger", "row": [t('Unreachable'), '{when}'], "sheet": {"title": t('Couldn’t reach {host}'), "desc": t('The address didn’t resolve or didn’t answer. Check it, and this server’s network.')}, "action": tc('button', 'Test')},
      "timeout": {"tone": "danger", "row": [t('Timed out'), '{when}'], "sheet": {"title": t('Timed out'), "desc": t('{host} didn’t answer within 15 seconds.')}, "action": tc('button', 'Test')},
    },
    "no-test": {
      "tone": "muted",
      "attention": false,
      "row": [t('No test set up'), ''],
      "sheet": {"title": t('No test set up'), "desc": t('Add an API address to test it here, or run a real command with it.')},
      "action": '',
    },
    untested: {
      "tone": "muted",
      "attention": false,
      "row": [t('Not tested yet'), ''],
      "sheet": {"title": t('Not tested yet'), "desc": t('Test it once to know agents can use it.')},
      "action": tc('button', 'Test'),
    },
    testing: {
      "tone": "muted",
      "row": [t('Testing…'), ''],
      "sheet": {"title": t('Testing…'), "desc": ''},
    },
  };
  const credentialState = (profile, { busy = false, now = Date.now() } = {}) => {
    const result = profile.test, fields = profile.fields || {}, ssh = profile.type === 'ssh', keyAuth = ssh && fields.auth === 'key', testable = ssh || Boolean(fields.baseUrl);
    let code = busy ? 'testing' : ssh && !profile.hostKey && !keyAuth ? 'host-key-untrusted' : !testable ? 'no-test' : result?.code || (keyAuth && !profile.hostKey ? 'not-connected' : 'untested');
    const group = ssh ? CREDENTIAL_RESULTS.ssh : CREDENTIAL_RESULTS.api;
    const source = CREDENTIAL_RESULTS[code] || group[code === 'auth-rejected' && keyAuth ? 'key-rejected' : code] || CREDENTIAL_RESULTS.untested;
    let host = fields.host || fields.baseUrl || '';
    if (!ssh && fields.baseUrl) { try { host = new URL(fields.baseUrl).host; } catch {} }
    const values = { id: profile.id, host, port: fields.port, status: result?.detail?.status, user: fields.username || result?.detail?.user,
      when: result?.at ? relTime(result.at, now) : '', ms: result?.ms || 0, line: result?.detail?.line || t('The connection did not complete.'),
      path: fields.testPath || t('the address'), secretKind: fields.authType === 'bearer' ? tc('credential', 'token') : ssh ? tc('credential', 'password') : tc('credential', 'key') };
    const fill = text => String(text || '').replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
    return { code, tone: source.tone, label: fill(source.row[0]), sub: fill(source.row[1]), title: fill(source.sheet.title), desc: fill(source.sheet.desc),
      action: source.action ?? tc('button', 'Test'), at: result?.at || null, icon: busy ? null : source.tone === 'ok' ? 'circle-check' : source.tone === 'warn' ? 'triangle-alert' : source.tone === 'danger' ? 'circle-x' : 'info' };
  };
  const credentialProblem = code => {
    const text = CREDENTIAL_RESULTS.ssh[code]?.row[0] || CREDENTIAL_RESULTS.api[code]?.row[0] || t('Connection needs attention');
    return code === 'http-error' ? t('The API request failed') : text.split(/ ?[·|] ?HTTP/)[0];
  };

  // ------------------------------------------------------------- activity --
  /** Work running now, queued behind it, and what finished recently. */
  const activity = (status, ui, now) => {
    const s = status || {};
    const running = [];
    const queued = [];
    for (const row of [...agentRows(s, ui, now), ...toolchainRows(s, ui, now), ...managedSourceControlRows(s, ui, now), ...packageRows(s, ui, now)]) {
      if (row.state === 'running') running.push(row);
      else if (row.state === 'queued') queued.push(row);
    }
    const finished = [];
    for (const [key, op] of Object.entries(s.operations || {})) {
      if (op.state === 'running' || !op.finishedAt) continue;
      if (now - op.finishedAt > 30 * 60 * 1000) continue;
      // On the first colon only: an added tool's id can carry its own (npm:prettier).
      const target = key.slice(0, key.indexOf(':'));
      const id = key.slice(key.indexOf(':') + 1);
      const name = target === 'harness' ? (AGENTS[id] || {}).name || id
        : target === 'toolchain' ? (TOOLCHAINS[id] || SOURCE_CONTROL[id] || {}).name || id
          : ((s.packages || []).find((p) => p.id === id) || {}).name || toolName(id);
      finished.push({
        key,
        ok: op.state === 'ok',
        text: op.state === 'ok' ? op.message || finishedText(op.kind, name) : failure(FAILED[op.kind] || t('Failed'), name),
        at: op.finishedAt,
      });
    }
    const setup = s.setup || {};
    if (setup.state === 'finished' && setup.finishedAt && now - toMs(setup.finishedAt) < 30 * 60 * 1000) {
      const done = (setup.items || []).filter((i) => i.state === 'done');
      if (done.length) {
        const agents = done.filter((i) => i.kind === 'agent').length;
        const tools = done.filter((i) => i.kind === 'toolchain').length;
        const scm = done.filter((i) => i.kind === 'source-control').length;
        finished.push({
          key: 'setup',
          ok: true,
          text: t('First start finished: {summary}', { summary: listOf([agents ? tn(agents, '{count} agent', '{count} agents') : null, tools ? tn(tools, '{count} toolchain', '{count} toolchains') : null,
            scm ? tn(scm, '{count} source control CLI', '{count} source control CLIs') : null].filter(Boolean)) }),
          at: toMs(setup.finishedAt),
        });
      }
    }
    finished.sort((a, b) => b.at - a.at);
    return { running, queued, finished: finished.slice(0, 4) };
  };

  /** Failed or untried first-start installs that still need attention. */
  const setupFailures = (status) => {
    const setup = status?.setup;
    if (!setup) return [];
    return (setup.items || []).filter((item) => item.state === 'failed' || (setup.state === 'finished' && item.state === 'pending'))
      .filter((item) => {
        const rows = item.kind === 'agent' ? status.harnesses || [] : [...(status.toolchains || []), ...(status.sourceControl || [])];
        return !rows.some((row) => row.id === item.id && row.installed);
      });
  };

  /** The banner under the top bar while the first start installs. */
  const setupBanner = (status) => {
    const setup = (status && status.setup) || null;
    if (!setup || setup.state !== 'running') return null;
    const items = setup.items || [];
    const done = items.filter((i) => i.state === 'done').length;
    const left = items.filter((i) => i.state === 'installing' || i.state === 'pending').map((i) => i.name);
    return {
      done,
      total: items.length,
      pct: items.length ? Math.round((done / items.length) * 100) : 0,
      text: !left.length ? t('finishing up.')
        : left.length > 3 ? tn(left.length - 3, 'installing {names} and {count} more in the background. Everything else is ready.', 'installing {names} and {count} more in the background. Everything else is ready.',
          { names: T3I18n.locale === 'en' ? left.slice(0, 3).join(', ') : T3I18n.list(left.slice(0, 3), { type: 'unit', style: 'short' }) })
          : t('installing {names} in the background. Everything else is ready.', { names: listOf(left) }),
    };
  };

  // ------------------------------------------------------------ navigation --
  /**
   * What the sidebar and the tab bar mark beside a page. Only what needs the
   * person is counted (`warn`); work in progress and a port open to the
   * internet get a quiet mark of their own (`running`, `live`) with no number.
   * How many of something a page holds is the page's to say.
   */
  const navBadges = (status, ports, ui) => {
    const s = status || {};
    const agents = agentRows(s, ui, 0);
    const tools = [...toolchainRows(s, ui, 0), ...packageRows(s, ui, 0)];
    const scm = sourceControlRows(s, ui, 0);
    const portList = ports ? portRows(ports, ui, 0) : [];
    const warn = (count) => (count ? { tone: 'warn', count } : null);
    const running = (count) => (count ? { tone: 'info', kind: 'running', count } : null);
    const live = (count) => (count ? { tone: 'info', kind: 'live', count } : null);
    // Updates are offered, not owed: their count is blue, and T3 Code's Setup
    // badge leaves it out.
    const offered = (count) => (count ? { tone: 'info', kind: 'count', count } : null);
    const busy = (rows) => rows.filter((r) => r.state === 'running' || r.state === 'signing').length;
    const updates = updatesView(s, ui, 0);
    const badges = {
      overview: null,
      // No address and no T3 Connect: nothing can pair yet.
      access: warn(!s.publicUrl && s.server && connectView(s).state !== 'on' && connectView(s).state !== 'linking' ? 1 : 0),
      agents: warn(agents.filter((a) => a.attention).length) || running(busy(agents)),
      instructions: null,
      vault: warn(s.credentials?.attention?.length || 0),
      gateways: warn(s.gateways?.attention?.length || 0),
      mcp: warn((s.context?.mcp?.providers || []).filter(p => p.supported && s.harnesses?.some(a => a.id === p.provider && a.installed)).reduce((n, p) => n + (p.diverged?.length || 0) + (p.error ? 1 : 0), 0)),
      toolchains: warn(tools.filter((tool) => tool.state === 'failed').length) || running(busy(tools)),
      // A source control CLI someone installed and has not signed in is as
      // unusable to T3 Code as a failed one. The image's gh never counts.
      sourcecontrol: warn(scm.filter((c) => c.attention).length) || running(busy(scm)),
      ports: warn(portList.filter((p) => p.state === 'failed').length) || live(portList.filter((p) => p.state === 'open').length),
      updates: running(updates.running) || offered(updates.count),
      storage: warn(diskWarning(s) ? 1 : 0),
      server: warn(serverWarnings(s).length),
    };
    // The phone's More tab carries what needs the person on the pages under it.
    const tabOf = typeof T3Routes === 'object' ? T3Routes.tabOf : () => null;
    badges.more = warn(Object.entries(badges).filter(([route, b]) => tabOf(route) === 'more' && b && b.tone === 'warn')
      .reduce((n, [, b]) => n + b.count, 0));
    return badges;
  };

  /**
   * What about the container itself needs the person: a home or state folder
   * that the next recreate would leave behind, and settings an older image
   * left in its environment.
   */
  const serverWarnings = (status) => {
    const s = status || {};
    const paths = s.paths || {};
    const out = [];
    if (paths.volumeKind === 'anonymous' || paths.volumeKind === 'none') out.push('home');
    if (paths.stateKind === 'anonymous' || paths.stateKind === 'none') out.push('state');
    if ((s.legacyEnv || []).length) out.push('legacy');
    return out;
  };
  /** The home filesystem at 80% or more: 'warn', or 'danger' from 90%. */
  const diskWarning = (status) => {
    const used = status && status.storage && status.storage.disk && status.storage.disk.usedPercent;
    return used >= 90 ? 'danger' : used >= 80 ? 'warn' : null;
  };

  /**
   * How many things need the person, counted as the sidebar's warn badges
   * count them: agents signed out or failing, tools that failed, ports that
   * would not publish, and what is wrong with the container. Updates are not
   * counted; they are offered, not owed, and some agent has one most days.
   * T3 Code's settings show this beside Setup.
   */
  const attentionCount = (status, ports, ui) => {
    const badges = navBadges(status, ports, ui);
    return Object.entries(badges).filter(([route]) => route !== 'more')
      .reduce((n, [, b]) => n + (b && b.tone === 'warn' ? b.count : 0), 0);
  };

  /** The shared meaning of a badge, independent of the host's markup. */
  const navBadgeOf = (badge) => {
    if (!badge || !Number.isSafeInteger(badge.count) || badge.count <= 0) return null;
    const kind = badge.tone === 'warn' ? 'warn' : badge.kind;
    const label = kind === 'warn' ? tn(badge.count, '{count} thing needs you', '{count} things need you')
      : kind === 'running' ? tn(badge.count, '{count} install running', '{count} installs running')
        : kind === 'live' ? tn(badge.count, '{count} port published', '{count} ports published')
          : kind === 'count' ? tn(badge.count, '{count} update available', '{count} updates available') : null;
    return label ? { kind, count: badge.count, label } : null;
  };

  /** One navigation model for the console, native Settings and compact menu. */
  const navModel = (status, ports, ui, route) => {
    const s = status || {}, badges = navBadges(s, ports, ui);
    const current = T3Routes.resolve(route);
    return {
      current: T3Routes.PAGES.some((p) => p.route === current) ? current : null,
      groups: T3Routes.grouped().filter((group) => group.pages.length).map((group) => ({
        id: group.id, label: group.label,
        pages: group.pages.map((p) => ({ route: p.route, title: p.title, icon: p.icon, badge: navBadgeOf(badges[p.route]) })),
      })),
      status: { ok: Boolean(s.server?.ok), text: s.server?.ok ? tc('status', 'Running') : t('Not answering'), version: imageLabel(s.image).text },
      attention: attentionCount(s, null, ui),
    };
  };

  // Icons cross the frame boundary as data. No host parses SVG markup from
  // a message. The receiver applies these same restrictions independently.
  const ICON_ELEMENTS = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse']);
  const ICON_ATTRIBUTES = new Set(['d', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'width', 'height', 'points', 'fill']);
  const iconNodes = (markup) => {
    if (typeof markup !== 'string' || markup.length > 65536) return [];
    const nodes = [];
    for (const match of markup.matchAll(/<([a-z]+)\b([^<>]*?)\/?\s*>/g)) {
      if (!ICON_ELEMENTS.has(match[1])) continue;
      const attributes = {};
      for (const attr of match[2].matchAll(/\s([a-zA-Z][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const name = attr[1], value = attr[2] ?? attr[3];
        if (ICON_ATTRIBUTES.has(name) && /^[-0-9a-zA-Z .,]{1,2000}$/.test(value)
            && (name !== 'fill' || value === 'currentColor' || value === 'none')) attributes[name] = value;
      }
      nodes.push([match[1], attributes]);
    }
    return nodes;
  };
  const navIcons = (icons) => Object.fromEntries([...new Set([...T3Routes.PAGES, ...T3Routes.paletteEntries()].map((p) => p.icon))]
    .map((name) => [name, iconNodes(Object.hasOwn(icons || {}, name) ? icons[name] : null)]));

  // -------------------------------------------------------------- summary --
  /**
   * A few words on where each page stands, for the phone's More list:
   * "3 of 4 signed in", "2 available", "79% used".
   */
  const summaries = (status, ports, ui, now) => {
    const s = status || {};
    const agents = agentRows(s, ui, now);
    const installed = agents.filter((a) => a.version && a.state !== 'missing');
    const signed = agents.filter((a) => ['ok', 'update'].includes(a.state)).length;
    const tools = (s.toolchains || []).filter((tool) => tool.installed).length;
    const added = (s.packages || []).filter((p) => p.configured).length;
    const portList = ports ? portRows(ports, ui, now) : [];
    const scm = (s.sourceControl || []).filter((c) => c.installed || c.providedBy);
    const scmSigned = scm.filter((c) => c.auth && c.auth.status === 'authenticated').length;
    const updates = updatesView(s, ui, now);
    const disk = s.storage && s.storage.disk;
    const said = (text) => ({ text });
    return {
      overview: said(hostOf(s.publicUrl)),
      access: said(tn((s.sessions || []).length, '{count} device paired', '{count} devices paired')),
      agents: said(installed.length ? t('{signed} of {total} signed in', { signed, total: installed.length }) : t('None installed yet')),
      instructions: said(contextView(s).present ? t('{file} written', { file: 'AGENTS.md' }) : t('No {file} yet', { file: 'AGENTS.md' })),
      toolchains: said(added ? t('{installed} installed · {added} added', { installed: tools, added }) : t('{installed} installed', { installed: tools })),
      sourcecontrol: said(scm.length ? t('{signed} signed in', { signed: scmSigned }) : t('None installed yet')),
      ports: said(ports ? (ports.available === false ? t('Unavailable') : portList.filter((p) => p.state === 'open').length
        ? tn(portList.filter((p) => p.state === 'open').length, '{count} port published', '{count} ports published') : tn(portList.filter((p) => p.listening).length, '{count} port listening', '{count} ports listening')) : ''),
      updates: said(updates.count ? t('{count} available', { count: updates.count }) : t('Up to date')),
      storage: said(disk && Number.isFinite(disk.usedPercent) ? t('{percent}% used', { percent: disk.usedPercent }) : ''),
      server: said(imageLabel(s.image).version || ''),
    };
  };

  // ---------------------------------------------------------------- updates --
  /**
   * Everything that can be updated, in one place: T3 Code itself, then each
   * agent, toolchain, added tool and source control CLI with a newer release,
   * and the releases mise is still holding back a day. `count` is what Update
   * all and the sidebar offer.
   */
  const updatesView = (status, ui, now) => {
    const s = status || {};
    const rows = [...agentRows(s, ui, now), ...toolchainRows(s, ui, now), ...packageRows(s, ui, now), ...managedSourceControlRows(s, ui, now)];
    const updating = (r) => r.state === 'running' && r.kind === 'update';
    // An update that failed stays here, with Retry, until it goes through.
    const failedUpdate = (r) => r.state === 'failed' && r.action && /\.update$/.test(r.action.cmd);
    const available = rows.filter((r) => (r.updateAvailable && r.state !== 'running') || updating(r) || failedUpdate(r))
      .map(r => r.action?.cmd === 'harness.upgrade' ? { ...r, action: { cmd: 'harness.update', label: t('Update v1') } } : r);
    const held = rows.filter((r) => !r.updateAvailable && r.held && r.state !== 'running');
    const upgrades = rows.filter((r) => r.action?.cmd === 'harness.upgrade').map(r => ({ ...r, latest: null, updateAvailable: false }));
    const runtime = runtimeView(s);
    const due = available.filter((r) => r.updateAvailable && !updating(r) && !failedUpdate(r) && r.state !== 'queued');
    return {
      available, held, upgrades, runtime, due,
      count: due.length + (runtime && runtime.available && !runtime.busy ? 1 : 0),
      running: available.filter(updating).length + (runtime && runtime.busy ? 1 : 0),
    };
  };

  // --------------------------------------------------------------- palette --
  // The palette's group headings, in the language of the page. A group is also
  // its sort key, so every use reads from here.
  const G = Object.freeze({
    access: t('Access'), agents: t('Agents'), instructions: t('Instructions & skills'), toolchains: t('Toolchains'), sourceControl: t('Source control'),
    ports: t('Ports'), updates: t('Updates'), storage: t('Storage'), server: t('Server'), actions: t('Actions'), goTo: t('Go to'), mise: t('Install from mise'),
    vault: t('Vault'), mcp: t('MCP servers'), gateways: t('Gateways'), needsYou: t('Needs you'),
  });
  /**
   * Every action and object the palette can reach. Each item names its verb and
   * object and carries a command the page runs exactly as its button would.
   */
  const paletteItems = (status, ports, ui, now) => {
    const s = status || {};
    const items = [];
    // Words people reach for that the label does not use ("login", "expose",
    // "log out"): a query matching only these still finds the item.
    const KEYWORDS = {
      'harness.signin': 'login log in auth authenticate', 'harness.apikey': 'api key token credential provider', 'harness.subscription': 'login log in subscription claude chatgpt copilot', 'harness.useCli': 'login log in existing cli chatgpt connection not authenticated',
      'harness.install': 'add download', 'harness.uninstall': 'remove delete', 'harness.update': 'upgrade',
      'toolchain.install': 'add download', 'toolchain.uninstall': 'remove delete', 'toolchain.update': 'upgrade', 'scm.updateAll': 'upgrade',
      'package.add': 'install new tool package mise registry', 'package.install': 'add download', 'package.uninstall': 'remove delete',
      'package.update': 'upgrade', 'package.version': 'pin downgrade older release', 'tools.updateAll': 'upgrade',
      'port.publish': 'expose share tunnel open', 'port.stop': 'unpublish unexpose close tunnel', 'port.qr': 'scan phone',
      'context.edit': 'edit agents instructions',
      'device.revoke': 'remove delete unpair sign out', 'link.revoke': 'remove delete pairing',
      'pair.start': 'new add phone device qr', lock: 'log out logout sign out', theme: 'appearance mode colour color',
      diagnostics: 'debug support report bug', 'updates.check': 'refresh latest new version', 'open.t3': 'launch app',
      goto: 'go to open page show',
    };
    // What a failed row's Retry does: install it again, or finish its update.
    const retryLabel = (row) => (row.action && /\.update$/.test(row.action.cmd) ? t('Retry the {name} update', { name: row.name }) : t('Retry installing {name}', { name: row.name }));
    // An update says the version it starts from; the label says where it goes.
    const from = (version) => (version ? { text: t('from {version}', { version }), mono: true } : null);
    const add = (group, label, icon, cmd, extra) => items.push(Object.assign(
      { group, label, icon, cmd, id: group + ':' + label, keywords: (KEYWORDS[cmd.cmd] || '') + (cmd.cmd === 'goto' ? ' ' + label : '') },
      extra || {}));
    // The container's own problems, as Overview lists them.
    const fixes = { home: t('Fix the home folder’s anonymous volume…'), state: t('Fix the state folder’s anonymous volume…'),
      legacy: t('Review settings left by an older image'), runtime: t('Review the unfinished {product} update', { product: 'T3 Code' }) };
    for (const item of containerItems(s)) {
      if (!fixes[item.id]) continue;
      add(item.id === 'runtime' ? G.updates : G.server, fixes[item.id], item.icon,
        item.action.cmd === 'goto' ? { cmd: 'goto', route: item.action.route } : { cmd: item.action.cmd, id: item.action.id }, { attention: true });
    }
    for (const item of s.credentials?.attention || []) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.id || '') || item.id.length > 64) continue;
      add(G.vault, item.id, 'key-round', { cmd: 'goto', route: 'vault/' + item.id }, { attention: true, meta: { text: credentialProblem(item.code), dot: String(item.code || '').startsWith('host-key') ? 'warn' : 'danger' }, keywords: 'credential ssh api key password token secret ' + item.id });
    }
    add(G.mcp, t('Add MCP server…'), 'plug', { cmd: 'mcp.add' });
    add(G.mcp, t('Rescan MCP servers'), 'refresh-cw', { cmd: 'mcp.refresh' });
    for (const server of s.context?.mcp?.shared?.servers || []) add(G.mcp, server.name, 'plug', { cmd: 'mcp.view', id: server.name });
    for (const provider of s.context?.mcp?.providers || []) for (const name of provider.diverged || []) add(G.mcp, t('Review {name} in {provider}', { name, provider: { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', cursor: 'Cursor' }[provider.provider] || provider.provider }), 'triangle-alert', { cmd: 'mcp.view', id: name, provider: provider.provider }, { attention: true });
    add(G.gateways, t('Add gateway…'), 'waypoints', { cmd: 'gateways.add' }, { keywords: 'ai gateway proxy router custom endpoint base url cliproxyapi litellm openrouter trustedrouter' });
    add(G.storage, t('Free up disk space'), 'hard-drive', { cmd: 'storage.goto' }, { keywords: 'disk space caches cleanup folders usage manage storage', attention: Boolean(diskWarning(s)) });
    add(G.storage, t('Storage maintenance…'), 'settings-2', { cmd: 'storage.preferences' }, { keywords: 'cache limits automatic cleanup retention preferences' });

    for (const a of agentRows(s, ui, now)) {
      const hint = a.state === 'signin' ? { text: t('not signed in'), dot: 'warn' }
        : a.state === 'failed' ? { text: t('failed'), dot: 'danger' }
          : a.updateAvailable ? { text: a.latest, mono: true } : a.version ? { text: a.version, mono: true } : null;
      const attention = a.attention || a.updateAvailable;
      if (a.state === 'missing') add(G.agents, t('Install {name}', { name: a.name }), 'download', { cmd: 'harness.install', id: a.id }, { meta: null });
      // A key-only agent asks for a provider key; the others sign in.
      const keyOnly = Boolean(a.action && a.action.cmd === 'harness.apikey' && !(AGENTS[a.id] || {}).subscription);
      if (a.state === 'signin') add(G.agents, keyOnly ? t('Add a provider key for {name}', { name: a.name }) : t('Sign in to {name}', { name: a.name }), a.action && a.action.icon || 'log-in', { cmd: a.action.cmd, id: a.id }, { meta: hint, attention: true });
      if (a.state === 'failed' && a.action) add(G.agents, retryLabel(a), 'refresh-cw', { cmd: a.action.cmd, id: a.id }, { meta: hint, attention: true });
      if (a.updateAvailable) add(G.agents, t('Update {name} to {version}', { name: a.name, version: a.latest }), 'circle-arrow-up', { cmd: 'harness.update', id: a.id }, { meta: from(a.version) });
      if (a.menu.some(m => m.cmd === 'harness.upgrade')) add(G.agents, t('Upgrade {name} to v2…', { name: 'OpenCode' }), 'circle-arrow-up', { cmd: 'harness.upgrade', id: a.id }, { meta: from(a.version) });
      for (const m of a.menu) {
        if (m.sep || m.cmd === 'harness.update') continue;
        const label = m.cmd === 'harness.upgrade' ? t('Upgrade {name} to v2…', { name: 'OpenCode' })
          : m.cmd === 'harness.signin' ? t('Sign in {name} again', { name: a.name })
          : m.cmd === 'harness.version' ? t('Install a specific version of {name}…', { name: a.name })
            : m.cmd === 'copy' ? m.label
            : m.cmd === 'harness.apikey' ? (a.id === 'opencode' ? t('Add a provider key for {name}…', { name: 'OpenCode' }) : a.id === 'pi' ? t('{name} sign-ins and keys…', { name: 'Pi' }) : t('Use an API key for {name}…', { name: a.name }))
              : m.cmd === 'harness.subscription' ? t('Sign in to {name} with a subscription…', { name: a.name })
              : m.cmd === 'harness.useCli' ? t('Use the {name} sign-in in {product}…', { name: a.name, product: 'T3 Code' })
              : m.cmd === 'harness.uninstall' ? t('Uninstall {name}…', { name: a.name }) : t('{action} {name}', { action: m.label, name: a.name });
        if (items.some((i) => i.label === label)) continue;
        add(G.agents, label, m.icon, { cmd: m.cmd, id: a.id, ...(m.args || {}) }, { meta: m.cmd === 'harness.uninstall' ? null : hint });
      }
    }
    for (const tool of toolchainRows(s, ui, now)) {
      if (tool.state === 'missing') add(G.toolchains, t('Install {name}', { name: tool.name }), 'download', { cmd: 'toolchain.install', id: tool.id });
      if (tool.updateAvailable) add(G.toolchains, t('Update {name} to {version}', { name: tool.name, version: tool.latest }), 'circle-arrow-up', { cmd: 'toolchain.update', id: tool.id }, { meta: from(tool.version) });
      if (tool.state === 'failed') add(G.toolchains, retryLabel(tool), 'refresh-cw', { cmd: tool.action.cmd, id: tool.id }, { meta: { text: t('failed'), dot: 'danger' }, attention: true });
      if (tool.version && tool.state !== 'running') add(G.toolchains, t('Uninstall {name}…', { name: tool.name }), 'trash-2', { cmd: 'toolchain.uninstall', id: tool.id });
    }
    add(G.toolchains, t('Add a tool…'), 'plus', { cmd: 'package.add' }, { shortcut: 'N' });
    const installed = new Set();
    for (const tool of packageRows(s, ui, now)) {
      installed.add(tool.id);
      const version = tool.version ? { text: tool.version, mono: true } : null;
      if (tool.updateAvailable) add(G.toolchains, t('Update {name} to {version}', { name: tool.name, version: tool.latest }), 'circle-arrow-up', { cmd: 'package.update', id: tool.id }, { meta: from(tool.version) });
      if (tool.state === 'failed') add(G.toolchains, retryLabel(tool), 'refresh-cw', { cmd: tool.action.cmd, id: tool.id }, { meta: { text: t('failed'), dot: 'danger' }, attention: true });
      if (tool.version && tool.state !== 'running') {
        add(G.toolchains, t('Install a specific version of {name}…', { name: tool.name }), 'history', { cmd: 'package.version', id: tool.id }, { meta: version });
        add(G.toolchains, t('Uninstall {name}…', { name: tool.name }), 'trash-2', { cmd: 'package.uninstall', id: tool.id });
      }
    }
    for (const c of managedSourceControlRows(s, ui, now)) {
      const keywords = 'source control git ' + c.provider + ' ' + c.id + ' ' + (KEYWORDS[c.action ? c.action.cmd : ''] || '');
      if (c.state === 'missing') add(G.sourceControl, t('Install {name}', { name: c.name }), 'download', { cmd: 'toolchain.install', id: c.id }, { meta: { text: c.provider }, keywords: keywords + ' add download' });
      if (c.updateAvailable) add(G.sourceControl, t('Update {name} to {version}', { name: c.name, version: c.latest }), 'circle-arrow-up', { cmd: 'toolchain.update', id: c.id }, { meta: from(c.version), keywords: keywords + ' upgrade' });
      if (c.state === 'failed' && c.action) {
        const repair = Boolean(c.repair);
        add(G.sourceControl, repair ? t('Repair {name}', { name: c.name }) : retryLabel(c), c.action.icon || 'refresh-cw', { cmd: c.action.cmd, id: c.id },
          { meta: repair ? { text: t('needs repair'), dot: 'warn' } : { text: t('failed'), dot: 'danger' }, attention: true, keywords });
      }
      if (c.version && c.state !== 'running') add(G.sourceControl, t('Uninstall {name}…', { name: c.name }), 'trash-2', { cmd: 'toolchain.uninstall', id: c.id }, { keywords: keywords + ' remove delete' });
    }
    for (const c of sourceControlRows(s, ui, now)) {
      const keywords = 'source control git login log in auth token ' + c.provider + ' ' + c.id;
      // Signed out, with sign-in on the row's button or, behind a Retry, in its menu.
      const signsIn = (c.action && c.action.cmd === 'scm.signin') || c.menu.some((m) => m.cmd === 'scm.signin');
      if (signsIn && c.auth && c.auth.status === 'unauthenticated') {
        add(G.sourceControl, t('Sign in to {name}', { name: c.name }), 'log-in', { cmd: 'scm.signin', id: c.id }, { meta: { text: t('not signed in'), dot: c.inImage ? null : 'warn' }, attention: !c.inImage, keywords });
      }
      for (const m of c.menu) {
        if (m.cmd === 'scm.signout') add(G.sourceControl, m.host ? t('Sign {name} out of {host}…', { name: c.name, host: m.host }) : t('Sign {name} out…', { name: c.name }), 'log-out', { cmd: 'scm.signout', id: c.id }, { keywords: keywords + ' log out logout' });
      }
    }
    // The registry, once loaded: anything mise can install, reachable by name,
    // command or description. Only offered for a query; a thousand tools would
    // bury everything else.
    for (const entry of (ui && ui.registry) || []) {
      if (installed.has(entry.name) || managedOn(entry.name)) continue;
      add(G.mise, t('Install {name}…', { name: entry.name }), 'download', { cmd: 'package.add', id: entry.name }, {
        meta: entry.bins && entry.bins.length && !(entry.bins.length === 1 && entry.bins[0] === entry.name) ? { text: entry.bins.slice(0, 2).join(' '), mono: true } : null,
        keywords: [entry.description, ...(entry.aliases || []), ...(entry.bins || [])].join(' '),
        searchOnly: true,
      });
    }
    if (ports && ports.available !== false) {
      for (const p of portRows(ports, ui, now)) {
        const meta = p.db ? { text: t('database'), dot: 'warn' } : p.process ? { text: p.process, mono: true } : null;
        if (p.state === 'idle') add(G.ports, p.db ? t('Publish port {port}…', { port: p.port }) : t('Publish port {port}', { port: p.port }), 'globe', { cmd: 'port.publish', id: p.port }, { meta });
        if (p.state === 'failed') add(G.ports, t('Retry publishing port {port}', { port: p.port }), 'refresh-cw', { cmd: 'port.publish', id: p.port }, { meta: { text: t('failed'), dot: 'danger' }, attention: true });
        if (p.state === 'open') {
          add(G.ports, t('Copy published URL for port {port}', { port: p.port }), 'copy', { cmd: 'copy', text: p.url, toast: t('Published URL copied') });
          add(G.ports, t('Show QR code for port {port}', { port: p.port }), 'qr-code', { cmd: 'port.qr', id: p.port });
          add(G.ports, t('Stop publishing port {port}', { port: p.port }), 'circle-stop', { cmd: 'port.stop', id: p.port });
        }
      }
    }
    // Found by name, never listed unasked: there is one per device.
    for (const d of deviceRows(s.sessions, now)) add(G.access, t('Revoke {name}…', { name: d.name }), 'trash-2', { cmd: 'device.revoke', id: d.id }, { meta: { text: d.kind }, quiet: true });
    for (const l of linkRows(s.pairings, null, now)) add(G.access, t('Revoke link {name}…', { name: l.name }), 'trash-2', { cmd: 'link.revoke', id: l.id }, { quiet: true });

    if (!contextView(s).error) {
      add(G.instructions, t('Edit the shared {file}…', { file: 'AGENTS.md' }), 'pencil', { cmd: 'context.edit' }, { keywords: 'context instructions global' });
      if (contextView(s).present) add(G.instructions, t('Delete the shared {file}…', { file: 'AGENTS.md' }), 'trash-2', { cmd: 'context.delete' }, { keywords: 'context instructions global' });
    }
    for (const row of contextProviderRows(s).filter((row) => row.mode === 'separate' && !row.error)) {
      add(G.instructions, t('Edit {name}’s {file}…', { name: row.name, file: row.ownFile }), 'pencil', { cmd: 'context.provider.edit', id: row.id }, { keywords: 'context instructions' });
    }
    add(G.access, t('Create pairing link'), 'link', { cmd: 'pair.start' }, { shortcut: 'P' });
    const updates = updatesView(s, ui, now);
    const runtime = updates.runtime;
    if (runtime && runtime.available && !runtime.busy) {
      add(G.updates, runtime.integrationUpdate ? t('Install T3 integration update…') : t('Update {product} to {version}…', { product: 'T3 Code', version: runtime.latest }), 'circle-arrow-up', { cmd: 't3.update' }, { meta: { text: runtime.version, mono: true }, keywords: 'upgrade t3 code runtime release integration workspace' });
    }
    const agentUpdates = agentRows(s, ui, now).filter((a) => a.updateAvailable).length;
    if (agentUpdates) add(G.updates, t('Update all agents'), 'circle-arrow-up', { cmd: 'harness.updateAll' }, { meta: { text: tn(agentUpdates, '{count} update', '{count} updates') }, attention: true });
    const toolUpdates = toolchainRows(s, ui, now).filter((tool) => tool.updateAvailable).length;
    const scmUpdates = managedSourceControlRows(s, ui, now).filter((c) => c.updateAvailable).length;
    if (scmUpdates) add(G.updates, t('Update all source control CLIs'), 'circle-arrow-up', { cmd: 'scm.updateAll' }, { meta: { text: tn(scmUpdates, '{count} update', '{count} updates') } });
    const packageUpdates = packageRows(s, ui, now).filter((tool) => tool.updateAvailable).length;
    if (toolUpdates + packageUpdates) {
      add(G.updates, packageUpdates ? t('Update all toolchains and tools') : t('Update all toolchains'), 'circle-arrow-up', { cmd: 'tools.updateAll' },
        { meta: { text: tn(toolUpdates + packageUpdates, '{count} update', '{count} updates') } });
    }
    add(G.updates, t('Check for updates now'), 'refresh-cw', { cmd: 'updates.check' });
    add(G.updates, t('Automatic updates…'), 'clock', { cmd: 'auto.settings' }, { keywords: 'auto update idle schedule providers agents toolchains tools t3' });
    add(G.actions, t('Open {product}', { product: 'T3 Code' }), 'external-link', { cmd: 'open.t3' });
    add(G.actions, t('Theme: light'), 'sun', { cmd: 'theme', mode: 'light' });
    add(G.actions, t('Theme: dark'), 'moon', { cmd: 'theme', mode: 'dark' });
    add(G.actions, t('Theme: follow the system'), 'monitor', { cmd: 'theme', mode: 'system' });
    if (s.publicUrl) add(G.access, t('Copy public URL'), 'copy', { cmd: 'copy', text: s.publicUrl, toast: t('Public URL copied') }, { meta: { text: hostOf(s.publicUrl), mono: true } });
    if (s.publicUrlSource !== 'env') add(G.access, s.publicUrl ? t('Change public URL') : t('Set public URL'), 'globe', { cmd: 'url.edit' }, { meta: s.publicUrl ? { text: publicUrlSource(s) } : { text: t('not set'), dot: 'warn' }, attention: !s.publicUrl });
    const connect = connectView(s);
    if (connect.state === 'off' || connect.state === 'signin') add(G.access, t('Set up {product}', { product: 'T3 Connect' }), 'globe', { cmd: 'connect.setup' });
    if (connect.state === 'restart') add(G.access, t('Restart {product} to turn {connect} on', { product: 'T3 Code', connect: 'T3 Connect' }), 'refresh-cw', { cmd: 'connect.restart' }, { attention: true });
    if (connect.state === 'on') add(G.access, t('Turn {product} off', { product: 'T3 Connect' }), 'globe', { cmd: 'connect.off' });
    if (s.t3 && s.t3.pid) add(G.server, t('Restart {product}', { product: 'T3 Code' }), 'refresh-cw', { cmd: 't3.restart' });
    add(G.server, t('Show setup key'), 'key-round', { cmd: 'key.show' });
    if (s.setupKeySource && s.setupKeySource !== 'env') add(G.server, t('Replace setup key'), 'refresh-cw', { cmd: 'key.replace' });
    add(G.server, t('Copy diagnostics'), 'copy', { cmd: 'diagnostics' });
    add(G.server, t('Lock console'), 'lock', { cmd: 'lock' });

    // A page answers to the name it had before it moved, too ("environment").
    const routes = typeof T3Routes === 'object' ? T3Routes : { PAGES: [], ALIASES: {} };
    for (const page of routes.PAGES) {
      const formerly = Object.keys(routes.ALIASES).filter((name) => routes.ALIASES[name] === page.route).join(' ');
      add(G.goTo, page.title, page.icon, { cmd: 'goto', route: page.route }, {
        shortcut: page.key ? 'G ' + page.key.toUpperCase() : null,
        keywords: KEYWORDS.goto + ' ' + page.title + (formerly ? ' ' + formerly : ''),
      });
    }
    for (const target of routes.DESTINATIONS || []) add(G.goTo, target.title, target.icon, { cmd: 'goto', route: target.hash }, { keywords: target.terms.join(' ') });
    return items;
  };

  // The sidebar's order, then what belongs to no one page.
  const GROUP_ORDER = [G.access, G.agents, G.instructions, G.toolchains, G.sourceControl, G.ports, G.updates, G.storage, G.server, G.actions, G.goTo, G.mise];
  // Registry results are capped: the best few, after everything the console itself offers.
  const SEARCH_ONLY_LIMIT = 6;

  /**
   * Filter and rank. An empty query lists what needs attention first, then
   * everything by group. A query matches the label anywhere - a prefix above a
   * word start above the middle of a word, and the match is returned so the
   * label can bold it - or, failing that, when every word of it appears in the
   * label or the item's keywords ("go to env", "log out"). Groups stay
   * together, the group holding the best match first.
   */
  const searchPalette = (items, query) => {
    const q = String(query || '').trim().toLowerCase();
    const groupRank = (g) => { const i = GROUP_ORDER.indexOf(g); return i === -1 ? GROUP_ORDER.length : i; };
    if (!q) {
      const attention = items.filter((i) => i.attention).map((i) => Object.assign({}, i, { group: G.needsYou, match: null }));
      const rest = items.filter((i) => !i.attention && !i.searchOnly && !i.quiet).map((i) => Object.assign({}, i, { match: null }));
      rest.sort((a, b) => groupRank(a.group) - groupRank(b.group));
      return [...attention, ...rest];
    }
    const scored = [];
    for (const item of items) {
      const label = item.label.toLowerCase();
      const at = label.indexOf(q);
      let score = -1;
      let match = null;
      if (at === 0) score = 0;
      else if (at > 0 && /[\s(/-]/.test(label[at - 1])) score = 1;
      else if (at > 0) score = 2;
      if (at >= 0) match = [at, at + q.length];
      else {
        const hay = label + ' ' + String(item.keywords || '').toLowerCase();
        if (q.split(/\s+/).every((word) => hay.includes(word))) score = 3;
      }
      if (score === -1) continue;
      scored.push({ item: Object.assign({}, item, { match }), score });
    }
    const best = new Map();
    for (const s of scored) if (!s.item.searchOnly) best.set(s.item.group, Math.min(best.get(s.item.group) ?? Infinity, s.score));
    // Search-only results (the registry) always come after the console's own.
    for (const s of scored) if (s.item.searchOnly) best.set(s.item.group, 99);
    scored.sort((a, b) => best.get(a.item.group) - best.get(b.item.group)
      || groupRank(a.item.group) - groupRank(b.item.group) || a.score - b.score || a.item.label.length - b.item.label.length);
    let searchOnly = 0;
    return scored.filter((s) => !s.item.searchOnly || ++searchOnly <= SEARCH_ONLY_LIMIT).map((s) => s.item);
  };

  // ----------------------------------------------------------- diagnostics --
  /** Storage presentation stays pure so loading, partial scans, disk pressure,
   * and interrupted operations can be verified without a browser. */
  const currentCacheLabel = (phase, cacheRows) => {
    const row = (cacheRows || []).find((item) => item.id === phase);
    return row ? (row.label || phase) : null;
  };
  // Rows written before per-tool caches existed carry no kind; Go and npm
  // were the only caches then, so those ids stay cache rows.
  const isCacheRow = (item) => item.kind === 'cache' || (!item.kind && ['go', 'npm'].includes(item.id));
  const storageView = (status, now) => {
    const storage = status && status.storage || {};
    const operation = storage.operation || null;
    const categories = Array.isArray(storage.categories) ? storage.categories : [];
    const size = (item) => Number.isFinite(item.bytes) && item.bytes >= 0 ? item.bytes : null;
    const sizeText = (item) => (item.incomplete && size(item) !== null ? '≥ ' : '') + formatBytes(size(item));
    const cacheRows = categories.filter(isCacheRow).map((item) => ({
      ...item, bytes: size(item), size: sizeText(item),
      canClean: Boolean(item.cleanable && size(item) > 0),
      state: item.protection || item.unavailable ? 'protected' : size(item) === null ? 'unknown' : size(item) === 0 ? 'empty' : 'ready',
      stateLabel: item.protection || (item.unavailable ? t('Unavailable') : size(item) === 0 ? t('Empty') : size(item) === null ? t('Not measured') : t('Ready to review')),
    }));
    const dataRows = categories.filter((item) => !isCacheRow(item)).map((item) => ({ ...item, bytes: size(item), size: sizeText(item) }))
      .sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
    const ids = cacheRows.filter((item) => item.canClean).map((item) => item.id);
    const cleanableBytes = cacheRows.filter((item) => item.canClean).reduce((sum, item) => sum + item.bytes, 0);
    const cacheBytes = cacheRows.reduce((sum, item) => sum + (item.bytes || 0), 0);
    const cachePolicies = Array.isArray(storage.cachePolicies) && storage.cachePolicies.length ? storage.cachePolicies
      : cacheRows.map((row) => ({ id: row.id, label: row.label, icon: row.icon, budgetKey: row.id + 'BudgetBytes', defaultBytes: row.id === 'go' ? 10e9 : row.id === 'mise' ? 5e9 : row.id === 'deno' ? 1e9 : 2e9 }));
    const rawDisk = storage.disk;
    const disk = rawDisk && Number.isFinite(rawDisk.usedPercent) ? {
      ...rawDisk, usedPercent: Math.max(0, Math.min(100, rawDisk.usedPercent)),
      used: formatBytes(rawDisk.usedBytes), total: formatBytes(rawDisk.totalBytes), available: formatBytes(rawDisk.availableBytes),
      tone: rawDisk.usedPercent >= 90 ? 'danger' : rawDisk.usedPercent >= 80 ? 'warn' : 'info',
      title: rawDisk.usedPercent >= 90 ? t('Disk space is nearly full') : rawDisk.usedPercent >= 80 ? t('Disk space is running low') : t('Filesystem space'),
    } : null;
    return {
      ...storage, operation, disk, cacheRows, dataRows, ids,
      gapSizes: categories.filter((item) => item.incomplete).map((item) => item.label),
      gapCaches: cacheRows.filter((item) => item.incomplete).map((item) => item.label),
      cleanableBytes, cacheBytes, cachePolicies,
      busy: Boolean(operation && operation.state === 'running'),
      loading: !storage.at, refreshing: Boolean(storage.refreshing),
      checked: storage.at ? t('Checked {when}', { when: relTime(storage.at, now) }) : t('Not measured yet'),
      progress: !operation || operation.state !== 'running' ? null : operation.phase === 'versions' ? t('Trimming older tool versions…') : currentCacheLabel(operation.phase, cacheRows) ? t('Clearing {name}…', { name: currentCacheLabel(operation.phase, cacheRows) }) : t('Checking caches…'),
      policy: storage.policy || { automatic: false, retainManagedVersions: true, goBudgetBytes: 10_000_000_000, npmBudgetBytes: 2_000_000_000, uvBudgetBytes: 2_000_000_000, bunBudgetBytes: 2_000_000_000, miseBudgetBytes: 5_000_000_000, denoBudgetBytes: 1_000_000_000, gomodBudgetBytes: 2_000_000_000 },
    };
  };

  /** /status with anything identifying taken out, for pasting into an issue. */
  const redactedDiagnostics = (status, ports, extra) => {
    const copy = JSON.parse(JSON.stringify(status || {}));
    for (const c of copy.sessions || []) {
      if (c.client) { delete c.client.ipAddress; delete c.client.userAgent; }
      c.sessionId = c.sessionId ? c.sessionId.slice(0, 8) + '…' : c.sessionId;
    }
    for (const l of copy.pairings || []) l.id = l.id ? l.id.slice(0, 8) + '…' : l.id;
    const portCopy = ports ? JSON.parse(JSON.stringify(ports)) : null;
    if (portCopy) for (const tunnel of portCopy.tunnels || []) delete tunnel.qr;
    return Object.assign({ generatedAt: new Date().toISOString() }, extra || {}, { status: copy, ports: portCopy });
  };

  // Global instructions are optional, so Context never adds an attention badge.
  const contextView = (status) => {
    const file = status?.context?.agentsMd || {};
    return { present: Boolean(file.present), bytes: file.bytes || 0, error: file.error || null };
  };

  const PROVIDER_NAMES = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', cursor: 'Cursor', grok: 'Grok Build', muse: 'Muse Code', antigravity: 'Antigravity', githubCopilot: 'GitHub Copilot', fx: 'fx', kiro: 'Kiro', pi: 'Pi' };
  // The file each agent reads on its own when it is not using the shared one.
  const OWN_FILE = { claude: 'CLAUDE.md', grok: 't3-instructions.md' };

  /** The shared AGENTS.md: how big it is, and which agents read it. */
  const contextAgentsMdRow = (status) => {
    const view = contextView(status);
    const readers = contextProviderRows(status).filter((row) => row.mode === 'shared').map((row) => row.name);
    return {
      id: 'global',
      key: 'agentsmd:global',
      target: 'context-agentsmd',
      name: 'AGENTS.md',
      description: '',
      mono: 'AG',
      hue: '--id-toolchain',
      version: null,
      state: view.error ? 'unavailable' : 'ok',
      icon: 'file-text',
      status: view.error ? { dot: 'danger', text: view.error }
        : !view.present ? { text: readers.length ? tn(readers.length, 'Not written yet · {names} reads it once you do', 'Not written yet · {names} read it once you do', { names: listOf(readers) }) : t('Not written yet') }
          : { text: readers.length ? t('{size} · read by {names}', { size: formatBytes(view.bytes), names: listOf(readers) }) : t('{size} · no agent reads it yet', { size: formatBytes(view.bytes) }) },
      badge: view.error ? { tone: 'warn', text: t('Unavailable') } : null,
      action: view.error ? null : { cmd: 'context.edit', label: view.present ? tc('button', 'Edit') : tc('button', 'Write'), icon: 'pencil' },
      menu: view.present && !view.error ? [{ cmd: 'context.delete', label: t('Delete…'), icon: 'trash-2', danger: true }] : [],
      attention: false,
      readers,
    };
  };

  /**
   * Each agent's instructions, said as what it reads: the shared AGENTS.md, a
   * file of its own, or nothing. Only the agents in use are listed: installed
   * ones, plus any that already has instructions (so an uninstalled agent's
   * leftover file can still be edited or cleared). Without harness facts,
   * every provider is listed.
   */
  const contextProviderRows = (status) => {
    const providers = status?.context?.providers || [];
    const harnesses = status?.harnesses;
    const installed = Array.isArray(harnesses) ? new Set(harnesses.filter((h) => h.installed).map((h) => h.id)) : null;
    const list = !installed || installed.size === 0 ? providers
      : providers.filter((file) => installed.has(file.provider) || file.mode || file.error);
    return list.map((file) => {
      const name = PROVIDER_NAMES[file.provider] || file.provider;
      const own = file.path?.split('/').at(-1) || OWN_FILE[file.provider] || 'AGENTS.md';
      return {
        id: file.provider,
        key: 'agentsmd:' + file.provider,
        name,
        mark: file.provider, mono: 'AG', hue: '--id-toolchain',
        ownFile: own,
        status: file.error ? { dot: 'danger', text: file.error }
          : file.mode === 'shared' ? { text: t('Reads the shared {file}', { file: 'AGENTS.md' }) }
            : file.mode === 'separate' ? { text: t('Reads its own {file}', { file: own }) }
              : { text: t('No managed global instructions') },
        // What the row says under its name, beside the choice that already
        // says what it reads: where its own file is, or why it reads nothing.
        note: file.error ? null : file.mode === 'separate' ? file.path || null
          : file.mode === 'shared' && !(status?.context?.agentsMd || {}).present ? t('The shared file isn’t written yet') : null,
        path: file.path || null,
        fallbackPaths: file.fallbackPaths || [],
        badge: file.error ? { tone: 'warn', text: t('Unavailable') } : null,
        mode: file.mode || null, bytes: file.bytes, modifiedAt: file.modifiedAt, sourceRevision: file.sourceRevision, error: file.error || null,
      };
    });
  };

  // Shared MCP servers: redacted summaries in /status, secrets only in the
  // editor. Provider support is uneven; unsupported providers stay visible
  // with their reason instead of failing the whole section.
  const mcpView = (status) => {
    const mcp = status?.context?.mcp || {};
    const shared = mcp.shared || {};
    return { present: Boolean(shared.present), count: shared.count || (shared.servers || []).length, revision: shared.revision || null,
      bytes: shared.bytes || 0, error: shared.error || null, ok: mcp.ok !== false };
  };
  // Automatic updates: the policy and last run from /status, as the Updates
  // page's switches say them. Pure, so the words are testable without a browser.
  const autoUpdateView = (status, now) => {
    const auto = status?.autoUpdate || {};
    const rawPolicy = auto.policy || {};
    const policy = {
      providers: rawPolicy.providers || { enabled: false },
      // Tolerate a version 1 status payload during rollout: toolchains used
      // to be an add-on flag under providers.
      toolchains: rawPolicy.toolchains || {
        enabled: Boolean(rawPolicy.providers?.enabled && rawPolicy.providers?.includeToolchains),
        checkMinutes: rawPolicy.providers?.checkMinutes,
        idleMinutes: rawPolicy.providers?.idleMinutes,
      },
      skills: rawPolicy.skills || { enabled: false },
      t3: rawPolicy.t3 || { enabled: false },
    };
    const state = auto.state || {};
    const idleMs = (at) => (Number.isFinite(at) && at > 0 ? Math.max(0, now - at) : null);
    const fmtIdle = (at) => {
      const ms = idleMs(at);
      if (ms === null) return t('Not used since the setup service started');
      if (ms < 60_000) return t('Last used just now');
      return t('Last used {when}', { when: relTime(at, now) });
    };
    const hours = (m) => (m % 60 === 0 ? tn(m / 60, '{count} hour', '{count} hours') : m >= 60 ? tn(Math.round(m / 6) / 10, '{count} hour', '{count} hours') : tn(m, '{count} min', '{count} min'));
    // How a category's schedule reads under its switch on the Updates page.
    const schedule = (kind) => (!kind?.enabled ? tc('status', 'Off')
      : tn(kind.idleMinutes || 30, 'Checks every {interval}, and installs after {count} min without activity.', 'Checks every {interval}, and installs after {count} min without activity.', { interval: hours(kind.checkMinutes || 180) }));
    const checked = (at) => (Number.isFinite(at) && at > 0 ? t('Last checked {when}.', { when: relTime(at, now) }) : null);
    return {
      policy, state,
      schedule: { providers: schedule(policy.providers), toolchains: schedule(policy.toolchains), skills: schedule(policy.skills), t3: schedule(policy.t3) },
      lastChecked: { providers: checked(state.lastProviderCheckAt), toolchains: checked(state.lastToolchainCheckAt), skills: checked(state.lastSkillsCheckAt), t3: checked(state.lastT3CheckAt) },
      lastActivity: auto.lastActivityAt || null,
      lastActivityText: fmtIdle(auto.lastActivityAt),
      busy: auto.busy || null,
      lastResult: state.lastResult || null,
    };
  };

  return {
    AGENTS, TOOLCHAINS, SOURCE_CONTROL, DONE, WORKING, FAILED,
    compareVersions, isNewer, agentReleaseMatches, agentLatest,
    relTime, absTime, shortDate, duration, countdown, formatBytes, listOf, hostOf, plural, toMs, imageLabel,
    progressOf, progressText, rowError, updateCheckView,
    agentRow, agentRows, toolRow, toolchainRow, toolchainRows, sourceControlRows, managedSourceControlRows, packageRows, portRows, looksLikeDatabase,
    monogram, managedOn, isVersionSpec, isToolSpec, specPrefix, SPEC_SAMPLES, searchRegistry, resolveRelease, matchReleases, releaseIndex, heldRelease, versionOf, toolName, SUGGESTED_TOOLS,
    deviceRows, linkRows, deviceKind, deviceName,
    credentialState, credentialProblem, readiness, readySummary, needsYou, containerItems, activity, setupBanner, setupFailures,
    publicUrlSource, hereOffer, connectView,
    contextView, contextAgentsMdRow, contextProviderRows,
    mcpView,
    navBadges, navBadgeOf, navModel, iconNodes, navIcons, serverWarnings, diskWarning, attentionCount, summaries, updatesView, runtimeView, autoUpdateView,
    paletteItems, searchPalette,
    redactedDiagnostics, storageView,
  };
})();
