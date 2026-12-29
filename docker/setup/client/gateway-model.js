// What the Gateways page says, with no DOM, so every sentence can be tested.
// The catalog comes from the server: presets, agents and protocols are its data.
const T3GatewayModel = (() => {
  'use strict';
  let catalog = { presets: [], agents: [], unsupported: [], protocols: {} };
  const setCatalog = value => { if (value) catalog = value; };
  const presets = () => catalog.presets;
  /** The types with a card. A hosted provider is found by name instead, so none is ahead of another. */
  const cards = () => catalog.presets.filter(preset => preset.listed !== false);
  const cardOf = id => presetOf(id)?.listed === false ? 'custom' : id;
  const agents = () => catalog.agents;
  const unsupported = () => catalog.unsupported;
  const presetOf = id => catalog.presets.find(preset => preset.id === id) || null;
  const agentOf = id => catalog.agents.find(agent => agent.id === id) || null;
  const cardText = preset => preset.id === 'custom' ? { name: t('Hosted or other'), blurb: t('Search or paste') } : { name: preset.name, blurb: t('Self-hosted') };
  // ---- finding a hosted provider ---------------------------------------------
  const MAX_MATCHES = 20;
  const lower = value => String(value ?? '').trim().toLowerCase();
  const hostOf = url => { try { return new URL(url).host; } catch { return ''; } };
  /** A word on its own is a search. With a dot it could be either, and with a colon or slash it's an address. */
  const isWord = text => Boolean(lower(text)) && !/[.:/]/.test(text);
  const isAddress = text => /[:/]/.test(text);
  /**
   * Providers matching what's typed: names that start with it, then the rest, each
   * alphabetical. Never a ranking of our own. Hosts only count once there's a dot,
   * or "api" would match nearly all of them.
   */
  const findProviders = (list, text) => {
    const query = lower(text);
    if (!query || isAddress(query)) return { rows: [], more: 0 };
    const found = [];
    for (const provider of list) {
      const at = provider.name.toLowerCase().indexOf(query), id = provider.id.toLowerCase().indexOf(query);
      const host = query.includes('.') && provider.url ? hostOf(provider.url).indexOf(query) : -1;
      if (at === -1 && id === -1 && host === -1) continue;
      found.push({ provider, host: hostOf(provider.url), match: at === -1 ? null : [at, at + query.length], first: at === 0 || id === 0 || host === 0 });
    }
    found.sort((a, b) => b.first - a.first || a.provider.name.localeCompare(b.provider.name, 'en'));
    return { rows: found.slice(0, MAX_MATCHES), more: Math.max(0, found.length - MAX_MATCHES) };
  };
  /** The one provider this names in full, by name or host. Two on the same host is no answer, and an id nobody sees only counts when nothing else matches. */
  const exactProvider = (list, text) => {
    const query = lower(text);
    if (!query || isAddress(query)) return null;
    for (const read of [entry => entry.name.toLowerCase(), entry => hostOf(entry.url)]) {
      const same = list.filter(entry => read(entry) === query);
      if (same.length) return same.length === 1 ? same[0] : null;
    }
    const { rows } = findProviders(list, query);
    return rows.length === 1 && rows[0].provider.id.toLowerCase() === query ? rows[0].provider : null;
  };
  /** A type we already know, for a provider at its address: it brings its key hint. */
  const presetAt = url => catalog.presets.find(preset => preset.listed === false && preset.url === url)?.id || 'custom';
  const protocolName = id => catalog.protocols[id]?.name || id;
  const protocolShort = id => catalog.protocols[id]?.short || protocolName(id);

  // Model catalogs can contain thousands of entries. Keep the English count ungrouped.
  const modelCount = (count, message) => T3I18n.locale === 'en' && count >= 1000
    ? message.replace(T3I18n.number(count), T3I18n.number(count, { useGrouping: false })) : message;
  const models = count => modelCount(count, tn(count, '{count} model', '{count} models'));
  const listOf = names => {
    // Preserve the existing punctuation in English.
    if (T3I18n.locale === 'en' && names.length > 2) return T3I18n.list([names.slice(0, -1).join(', '), names.at(-1)]);
    return T3I18n.list(names);
  };
  const modelChanges = ({ added, removed, changed }) => {
    const changes = [
      added.length ? modelCount(added.length, tn(added.length, '{count} new model', '{count} new models')) : '',
      removed.length ? t('{count} fewer', { count: T3I18n.number(removed.length, { useGrouping: false }) }) : '',
      changed?.length ? modelCount(changed.length, tn(changed.length, '{count} updated model', '{count} updated models')) : '',
    ].filter(Boolean);
    // The original English connects every change with “and”.
    return T3I18n.locale === 'en' ? changes.reduce((list, change) => list ? T3I18n.list([list, change]) : change, '') : T3I18n.list(changes);
  };

  // Each state an agent can be in, what it's called, and the one thing to do about it.
  const AGENT_STATES = Object.freeze({
    ready: { tone: 'ok', label: tc('status', 'Ready') },
    starting: { tone: 'info', label: t('Starting…'), busy: true },
    off: { tone: '', label: tc('status', 'Off') },
    warning: { tone: 'warn', label: t('Needs a look') },
    error: { tone: 'danger', label: t('Not working'), action: { name: 'apply', label: t('Try again') } },
    missing: { tone: 'warn', label: t('Removed in {product}', { product: 'T3 Code' }), action: { name: 'apply', label: t('Reconnect') } },
    paused: { tone: 'warn', label: t('Turned off in {product}', { product: 'T3 Code' }), action: { name: 'apply', label: t('Turn on') } },
    drift: { tone: 'warn', label: t('Changed in {product}', { product: 'T3 Code' }), action: { name: 'apply', label: tc('button', 'Restore') } },
    'key-stale': { tone: 'warn', label: t('Key changed in the Vault'), action: { name: 'apply', label: tc('button', 'Update') } },
    'not-installed': { tone: 'warn', label: t('Not installed'), action: { name: 'install', label: t('Install…') } },
    unknown: { tone: '', label: tc('status', 'Unknown') },
  });
  const agentState = row => {
    const state = AGENT_STATES[row.state] || AGENT_STATES.unknown;
    return { ...state, desc: row.detail || '' };
  };
  const needsAttention = row => Boolean(AGENT_STATES[row.state]?.action) || row.state === 'warning';

  // The same states in a table cell, where only a word or two fits.
  const CELLS = Object.freeze({
    starting: { label: t('Starting…'), busy: true },
    warning: { label: t('Needs a look'), tone: 'warn' },
    error: { label: t('Not working'), tone: 'danger' },
    missing: { label: t('Removed'), tone: 'warn' },
    paused: { label: t('Turned off'), tone: 'warn' },
    drift: { label: tc('status', 'Changed'), tone: 'warn' },
    'key-stale': { label: t('Old key'), tone: 'warn' },
    'not-installed': { label: t('Not installed'), tone: 'warn' },
    unknown: { label: tc('status', 'Unknown'), tone: 'muted' },
  });
  const cellState = row => row.state === 'ready' ? { label: models(row.models), tone: '' } : CELLS[row.state] || CELLS.unknown;

  /** Each thing someone should look at across their gateways, with the one action that fixes it. */
  const attention = gateways => gateways.flatMap(gateway => {
    if (gateway.settling) return [];
    const items = [], at = suffix => gateway.id + ':' + suffix, name = gateway.name;
    const rejected = gateway.check?.code === 'unauthorized';
    if (gateway.check && !gateway.check.ok) items.push({ key: at('check'), id: gateway.id, tone: 'danger', title: rejected ? t('{name} turned its key down', { name }) : t('{name} isn’t answering', { name }),
      desc: [gateway.check.message, gateway.check.hint].filter(Boolean).join(' '), action: rejected ? { name: 'replace-key', label: t('Replace key…') } : { name: 'test', label: t('Test again') } });
    if (gateway.key?.state === 'missing') items.push({ key: at('key'), id: gateway.id, tone: 'warn', title: t('{name}’s key left the Vault', { name }),
      desc: t('{key} is gone. Agents keep working on their copy until you replace it.', { key: gateway.key.credentialId }), action: { name: 'replace-key', label: t('Replace…') } });
    const stale = gateway.agents.filter(row => row.state === 'key-stale');
    if (stale.length) {
      const names = listOf(stale.map(row => agentOf(row.id)?.name || row.id));
      items.push({ key: at('stale'), id: gateway.id, tone: 'warn', title: t('{name}’s key changed in the Vault', { name }),
        desc: stale.length === 1 ? t('{names} still uses the old copy. Updating restarts it.', { names }) : t('{names} still use the old copy. Updating restarts them.', { names }),
        action: { name: 'apply', label: t('Update…') } });
    }
    for (const row of gateway.agents.filter(entry => needsAttention(entry) && entry.state !== 'key-stale')) {
      const state = agentState(row);
      items.push({ key: at(row.id), id: gateway.id, agent: row.id, tone: 'warn', title: t('{agent}: {status}', { agent: row.displayName, status: statusInSentence(state.label) }),
        desc: row.detail || AGENT_ADVICE[row.state] || '', action: state.action ? { name: state.action.name, label: ATTENTION_ACTIONS[row.state] } : { name: 'inspect', label: t('Review…') } });
    }
    if (gateway.limits?.state === 'error') items.push({ key: at('limits'), id: gateway.id, tone: 'warn', title: t('{product} can’t read {name}’s limits', { product: 'T3 Code', name }), desc: gateway.limits.detail || '', action: { name: 'inspect', label: t('Review…') } });
    return items;
  });
  const ATTENTION_ACTIONS = Object.freeze({
    error: t('Try again…'),
    missing: t('Reconnect…'),
    paused: t('Turn on…'),
    drift: t('Restore…'),
    'not-installed': t('Install…'),
  });
  const statusInSentence = label => T3I18n.locale === 'en' ? label.toLowerCase() : label;

  const AGENT_ADVICE = Object.freeze({
    missing: t('It’s no longer in {product}. Reconnect to add it back.', { product: 'T3 Code' }),
    paused: t('It was turned off in {product}’s settings.', { product: 'T3 Code' }),
    drift: t('Its settings were changed in {product}. Restoring puts this gateway’s back and restarts it.', { product: 'T3 Code' }),
    'not-installed': t('Install it on the Agents page to use this gateway with it.'),
  });

  /** Words someone might search a gateway by. */
  const matches = (gateway, query) => {
    const text = query.trim().toLowerCase();
    return !text || [gateway.name, gateway.host, gateway.url, presetOf(gateway.preset)?.name, ...gateway.models.ids].some(value => String(value || '').toLowerCase().includes(text));
  };

  /** A gateway's Limits, as the page words them. */
  const limitsState = limits => {
    const count = limits?.accounts?.length || 0;
    if (limits?.state === 'on') return { tone: count ? 'ok' : '', label: count ? tn(count, '{count} account', '{count} accounts') : t('No accounts'), desc: count ? accountsLine(limits.accounts) : t('This gateway has no enabled accounts for Limits to show.') };
    if (limits?.state === 'partial') return { tone: 'warn', label: t('{reporting} of {total} reporting', { reporting: T3I18n.number(limits.accounts.filter(account => !account.unavailable && account.windows.length).length), total: T3I18n.number(count) }), desc: t('Some accounts could not report quota. Open this gateway for details.') };
    if (limits?.state === 'unavailable') return { tone: 'warn', label: t('Quota unavailable'), desc: tn(count, '{count} account connected, but no quota is available. Open this gateway for details.', '{count} accounts connected, but no quota is available. Open this gateway for details.') };
    if (limits?.state === 'reading') return { tone: 'info', label: t('Reading accounts…'), busy: true, desc: t('{product} is reading this gateway for the first time.', { product: 'T3 Code' }) };
    if (limits?.state === 'error') return { tone: 'warn', label: t('Can’t read accounts'), desc: limits.detail || '' };
    if (limits?.state === 'unknown') return { tone: '', label: t('Limits unknown'), desc: t('{product} isn’t answering.', { product: 'T3 Code' }) };
    if (limits?.state === 'paused') return { tone: '', label: t('Paused in {product}', { product: 'T3 Code' }), desc: t('Turned off in {product}’s settings.', { product: 'T3 Code' }) };
    return { tone: '', label: t('Not set up'), desc: '' };
  };
  /** What's left on an account, the way Usage → Limits says it. */
  const quotaLeft = window => window.left > 0 && window.left < 1 ? t('<{percent} left', { percent: T3I18n.number(0.01, { style: 'percent' }) }) : t('{percent} left', { percent: T3I18n.number(Math.round(window.left) / 100, { style: 'percent' }) });
  const windowsLine = account => (account.windows || []).map(window => t('{window} {quota}', { window: window.label, quota: quotaLeft(window) })).join(' · ');
  const quotaProvider = driver => ({ claudeAgent: 'Claude', codex: 'Codex', antigravity: 'Antigravity', muse: 'Muse Code', 'opencode-go': 'OpenCode Go' })[driver] || (driver ? String(driver).replace(/[-_]/g, ' ') : tc('provider', 'Gateway'));
  const accountsLine = accounts => [...new Set(accounts.map(account => account.driver))]
    .map(driver => t('{count} {provider}', { count: T3I18n.number(accounts.filter(account => account.driver === driver).length), provider: quotaProvider(driver) })).join(' · ');
  const resetLine = (window, now = Date.now()) => {
    const at = Date.parse(window.resetsAt);
    if (!Number.isFinite(at)) return t('Reset time unavailable');
    if (at <= now) return t('Reset due; refresh Limits');
    const minutes = Math.ceil((at - now) / 60000), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
    if (days) return t('Resets in {days}d {hours}h', { days: T3I18n.number(days), hours: T3I18n.number(hours % 24) });
    if (hours) return t('Resets in {hours}h {minutes}m', { hours: T3I18n.number(hours), minutes: T3I18n.number(minutes % 60) });
    return t('Resets in {minutes}m', { minutes: T3I18n.number(minutes) });
  };

  const FAMILIES = Object.freeze([['Anthropic', /claude/i], ['OpenAI', /(?:^|\/)(?:chatgpt|codex|dall-e|gpt|o\d|omni|text-embedding|tts|whisper)/i], ['Google', /gemini|imagen|veo/i], ['Meta', /llama|muse/i], ['xAI', /grok/i], ['DeepSeek', /deepseek/i], ['Mistral', /codestral|mistral/i], ['Qwen', /qwen/i]]);
  /** Model ids under the company that makes them, in the order someone looks for them. */
  const modelGroups = ids => {
    const groups = new Map();
    for (const id of ids) {
      const name = FAMILIES.find(([, pattern]) => pattern.test(id))?.[0] || 'Other';
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(id);
    }
    const order = [...FAMILIES.map(([name]) => name), 'Other'];
    return [...groups].sort(([left], [right]) => order.indexOf(left) - order.indexOf(right)).map(([name, models]) => ({ id: name, name: name === 'Other' ? tc('provider', 'Other') : name, models }));
  };

  /** The line under an agent's name. */
  const agentLine = row => {
    const agent = agentOf(row.id);
    return [agent ? protocolName(agent.protocol) : '', row.connected || row.models ? models(row.models) : ''].filter(Boolean).join(' · ');
  };

  const PROBLEMS = Object.freeze({ unauthorized: t('Key rejected'), dns: t('Can’t find it'), refused: t('Not answering'), timeout: t('Not answering'), unreachable: t('Can’t reach it'), tls: t('Certificate not trusted'), redirect: t('Redirects elsewhere'), 'not-gateway': t('Not a gateway'), invalid: t('Bad address') });
  const problemLabel = code => PROBLEMS[code] || t('Can’t reach it');

  /** What's wrong, in the same words as the cells, rather than "needs a look". */
  const troubleLabel = rows => {
    const label = row => (CELLS[row.state] || CELLS.unknown).label;
    if (rows.length === 1) return t('{agent}: {status}', { agent: agentOf(rows[0].id)?.short || rows[0].id, status: statusInSentence(label(rows[0])) });
    return rows.every(row => row.state === rows[0].state) ? tn(rows.length, '{status} · {count} agent', '{status} · {count} agents', { status: label(rows[0]) }) : tn(rows.length, '{count} agent needs a look', '{count} agents need a look');
  };

  /** A gateway's headline: whichever single thing matters most. */
  const gatewayState = (gateway, now, relTime) => {
    const check = gateway.check, attention = gateway.agents.filter(needsAttention);
    if (gateway.settling) return { tone: 'info', label: t('Connecting…'), desc: t('Agents are starting'), busy: true };
    if (check && !check.ok) return { tone: 'danger', label: problemLabel(check.code), desc: check.message || '' };
    if (gateway.key?.state === 'missing') return { tone: 'warn', label: t('Key missing'), desc: t('{key} is no longer in the Vault', { key: gateway.key.credentialId }) };
    if (attention.length) return { tone: 'warn', label: troubleLabel(attention), desc: lastChecked(check, now, relTime), brief: briefly(check, now, relTime) };
    if (!check) return { tone: '', label: t('Not checked'), desc: '' };
    return { tone: 'ok', label: t('Connected'), desc: lastChecked(check, now, relTime), brief: briefly(check, now, relTime) };
  };
  const lastChecked = (check, now, relTime) => {
    if (!check) return '';
    const time = relTime(check.at, now);
    return check.listed ? models(check.count) + ' · ' + t('checked {time}', { time }) : t('Checked {time}', { time });
  };

  /** The same in a table column, which has no room for "checked". */
  const briefly = (check, now, relTime) => check ? [check.listed ? models(check.count) : '', relTime(check.at, now)].filter(Boolean).join(' · ') : '';

  /** What a health check found that isn't applied yet. `changed` includes reasoning and context limits even when the ids hold still. */
  const newModels = gateway => {
    if (!gateway.latest) return { added: [], removed: [], changed: [] };
    const held = new Set(gateway.models.ids), latest = new Set(gateway.latest);
    const fact = value => JSON.stringify(value ?? null);
    return { added: gateway.latest.filter(id => !held.has(id)), removed: gateway.models.ids.filter(id => !latest.has(id)),
      changed: gateway.latest.filter(id => held.has(id) && fact(gateway.latestCapabilities?.[id]) !== fact(gateway.models.capabilities?.[id])) };
  };

  /** The check's outcome, one line each, in the order someone reads them. */
  const checkLines = (result, { keyed }) => {
    if (!result?.ok) return [];
    const routes = Object.entries(result.protocols || {}), count = result.models.ids?.length || 0;
    return [
      { id: 'reach', tone: 'ok', text: t('Reached in {ms} ms', { ms: T3I18n.number(result.ms ?? 0, { useGrouping: false }) }) },
      { id: 'key', tone: 'ok', text: keyed ? t('Key accepted') : t('No key needed') },
      result.models.listed
        ? { id: 'models', tone: count ? 'ok' : 'warn', text: count ? modelCount(count, tn(count, '{count} model available', '{count} models available')) : t('No models listed yet') }
        : { id: 'models', tone: 'warn', text: t('Doesn’t list its models. You can add them by hand.') },
      ...routes.filter(([, state]) => state === 'available').map(([id]) => ({ id, tone: 'ok', text: protocolName(id) })),
      ...routes.filter(([, state]) => state === 'missing').map(([id]) => ({ id, tone: 'muted', text: t('No {protocol}', { protocol: protocolName(id) }) })),
      ...routes.filter(([, state]) => state === 'unknown').map(([id]) => ({ id, tone: 'warn', text: t('Couldn’t confirm {protocol}', { protocol: protocolName(id) }) })),
    ];
  };

  const missingRoute = agent => t('This gateway has no {protocol} API, which {agent} needs.', { protocol: protocolName(agent.protocol), agent: agent.name });

  /** Whether an agent can use what a check found, and the sentence if not. */
  const availability = (agent, result) => {
    const state = result?.protocols?.[agent.protocol];
    if (state === 'missing') return { usable: false, reason: missingRoute(agent) };
    // A test that failed says nothing about models, which isn't the same as none.
    return { usable: true, unconfirmed: state === 'unknown', offered: result?.ok ? result.offers?.[agent.id] ?? null : null };
  };

  /** A failed test's button: some failures are worth going past, and some aren't. */
  const canContinueAnyway = result => Boolean(result && !result.ok && !['invalid', 'unauthorized', 'private-host'].includes(result.code));

  const conflictSentence = ({ keys, file, host }) => {
    const name = keys.includes('ANTHROPIC_BASE_URL') ? 'ANTHROPIC_BASE_URL' : keys[0], agent = 'Claude';
    if (name === 'ANTHROPIC_BASE_URL') return host
      ? t('{file} sends every {agent} instance to {host}, so a gateway here can’t take effect.', { file, agent, host })
      : t('{file} sends every {agent} instance to, so a gateway here can’t take effect.', { file, agent });
    if (name === 'ANTHROPIC_AUTH_TOKEN') return t('{file} sets a token for every {agent} instance, so a gateway here can’t take effect.', { file, agent });
    if (name === 'ANTHROPIC_API_KEY') return t('{file} sets a key for every {agent} instance, so a gateway here can’t take effect.', { file, agent });
    if (name === 'apiKeyHelper') return t('{file} sends a second key with every request, so a gateway here can’t take effect.', { file });
    return t('{file} overrides every {agent} instance, so a gateway here can’t take effect.', { file, agent });
  };

  /** The names a new gateway's agents will have in T3 Code's model picker. */
  const instanceNames = (ids, name) => ids.map(id => (agentOf(id)?.short || id) + ' · ' + name);

  return { setCatalog, presets, cards, cardOf, cardText, isWord, isAddress, hostOf, findProviders, exactProvider, presetAt, agents, unsupported, presetOf, agentOf, protocolName, protocolShort, modelCount, models, listOf, modelChanges, statusInSentence, agentState, agentLine, needsAttention, cellState, attention, matches, limitsState, accountsLine, windowsLine, quotaProvider, quotaLeft, resetLine, modelGroups, gatewayState, newModels, checkLines, missingRoute, availability, canContinueAnyway, conflictSentence, problemLabel, instanceNames };
})();
