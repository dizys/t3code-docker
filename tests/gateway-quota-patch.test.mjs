import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from './lib/strip-types.mjs';
import test from 'node:test';
import { files, quotaFile, quotaSource, patchGatewayQuota } from '../docker/runtime/patches/gateway-quota.mjs';
import { patches, createdFiles, optionalFiles } from '../docker/runtime/patches/index.mjs';
import { source } from './fixtures/gateway-quota-source.mjs';
import { source as providerTableSource } from './fixtures/gateway-quota-provider-table-source.mjs';
import { source as setNoticesSource } from './fixtures/gateway-quota-set-notices-source.mjs';
import { source as localizedNoticesSource } from './fixtures/gateway-quota-localized-notices-source.mjs';

const localizedNoticesFile = 'packages/shared/src/usageLimitsCopy.ts';

// Run the production parsers directly, with erased type-only imports. The
// runtime integration smoke covers their real Effect transport and contracts.
const pure = quotaSource.slice(quotaSource.indexOf('// These responses'), quotaSource.indexOf('interface QuotaAccount'));
const { parseGroupedQuota, parseMetaQuota, quotaDriver, quotaPath } = new Function(stripTypeScriptTypes(pure.replaceAll('export ', ''), { mode: 'transform' }) + '\nreturn {parseGroupedQuota, parseMetaQuota, quotaDriver, quotaPath};')();
const reset = '2026-11-08T03:00:00.000Z';
const group = buckets => ({ groups: [{ displayName: 'Claude models', buckets }] });

test('grouped quota preserves exhaustion, precision, independent models and reset windows', () => {
  const input = { ...group([{ window: '5h', remainingFraction: 0, resetTime: reset }, { window: 'weekly', remainingFraction: '0.87654' }]), subscription: { tierName: 'Go' }, api_key: 'secret-should-not-leave-parser' };
  const before = structuredClone(input), result = parseGroupedQuota(input);
  assert.equal(result.plan, 'Go');
  assert.deepEqual(result.windows.map(({ kind, usedPercent, resetsAt, windowDurationMins }) => ({ kind, usedPercent, resetsAt, windowDurationMins })), [
    { kind: 'session', usedPercent: 100, resetsAt: reset, windowDurationMins: 300 },
    { kind: 'weekly', usedPercent: 12.346, resetsAt: undefined, windowDurationMins: 10080 },
  ]);
  const reordered = parseGroupedQuota(group([...input.groups[0].buckets].reverse()));
  assert.deepEqual(reordered.windows.map(window => window.id).sort(), result.windows.map(window => window.id).sort());
  assert.equal(parseGroupedQuota({ groups: [...input.groups, { displayName: 'Gemini', buckets: [{ window: 'weekly', remainingFraction: 1 }] }] }).windows.length, 3);
  assert.ok(!JSON.stringify(result).includes('secret'));
  assert.deepEqual(input, before);
});

test('missing, non-finite and invalid fractions never become zero or full quota', () => {
  const invalid = [undefined, null, '', ' ', true, {}, NaN, Infinity, 'NaN', -0.1, 1.1];
  const result = parseGroupedQuota(group(invalid.map((remainingFraction, index) => ({ window: String(index), remainingFraction }))));
  assert.deepEqual(result.windows, []);
  assert.deepEqual(parseGroupedQuota({}).windows, []);
  assert.throws(() => parseGroupedQuota('invalid'));
  assert.throws(() => parseGroupedQuota('null'));
  assert.throws(() => parseGroupedQuota([]));
});

test('snake-case plugin fields and unknown periods retain explicit facts without inventing durations', () => {
  const result = parseGroupedQuota(JSON.stringify({ subscription: { tier_name: 'Go' }, groups: [{ display_name: 'All models', buckets: [{ window: 'rolling', remaining_fraction: 0.5, reset_time: reset }, { window: 'monthly', remainingFraction: 0.7, resetTime: 'invalid' }] }] }));
  assert.equal(result.plan, 'Go');
  assert.equal(result.windows[0].label, 'All models · rolling');
  assert.equal(result.windows[0].resetsAt, reset);
  assert.equal(result.windows[0].windowDurationMins, undefined);
  assert.equal(result.windows[1].kind, 'monthly');
  assert.equal(result.windows[1].resetsAt, undefined);
});

test('bucket display names and descriptions preserve distinct windows with the same period', () => {
  const result = parseGroupedQuota(group([
    { window: 'rolling', displayName: '5-hour rolling', description: 'Fallback', remainingFraction: 0.2 },
    { window: 'rolling', description: 'Daily allowance', remainingFraction: 0.3 },
  ]));
  assert.deepEqual(result.windows.map(window => window.label), ['Claude models · 5-hour rolling', 'Claude models · Daily allowance']);
  assert.notEqual(result.windows[0].id, result.windows[1].id);
  assert.ok(result.windows.every(window => window.windowDurationMins === undefined));
});

test('Muse reports only subscription usage, retaining an explicit zero and valid reset epochs', () => {
  const result = parseMetaQuota({ api_key: 'LLM|private', user_email: 'private@example.test', subs_tier_name: 'Everyday', subs_usage: { window: { used_percent: '2', window_duration_mins: 300, resets_at: Date.parse(reset) / 1000 }, weekly: { used_percent: 0, resets_at: 0 } } });
  assert.equal(result.plan, 'Everyday');
  assert.deepEqual(result.windows.map(window => [window.usedPercent, window.label, window.resetsAt]), [[2, '5 hours', reset], [0, 'Weekly', undefined]]);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.deepEqual(parseMetaQuota({ subs_tier_name: 'Free' }), { plan: 'Free', windows: [] });
  for (const used_percent of [null, '', true, -1, NaN, Infinity, 'invalid']) assert.deepEqual(parseMetaQuota({ subs_usage: { weekly: { used_percent } } }).windows, []);
  assert.equal(parseMetaQuota({ subs_usage: { weekly: { used_percent: 110 } } }).windows[0].usedPercent, 100);
});

test('unknown quota providers stay distinct from native Claude and OpenCode drivers', () => {
  for (const [provider, driver] of [['claude', 'claudeAgent'], ['codex', 'codex'], ['meta', 'muse'], ['antigravity', 'antigravity'], ['opencode-go', 'opencode-go'], ['another-provider', 'another-provider'], ['invalid/driver', 'gateway']]) assert.equal(quotaDriver(provider), driver);
});

test('runtime registers the asset, binds hubs independently and exposes account failures in native Limits', () => {
  const before = structuredClone(source), patched = patchGatewayQuota(source);
  assert.deepEqual(source, before);
  assert.equal(patched[quotaFile], quotaSource);
  assert.ok(createdFiles.includes(quotaFile));
  assert.ok(patches.find(patch => patch.name === 'gateway-quota').assets.length);
  assert.match(patched[files[0]], /requestHeaders \?\? header/);
  assert.match(patched[files[0]], /management\(hub, path, body\)/);
  assert.match(patched[files[0]], /!account.disabled,/);
  assert.match(patched[files[1]], /limitsNotice\(account.usageLimits\)/);
  assert.match(patched[files[2]], /OpenCode Go/);
  for (const file of files) for (const replacement of ['', source[file] + source[file]]) assert.throws(() => patchGatewayQuota({ ...source, [file]: replacement }), /no longer matches/);
  assert.throws(() => patchGatewayQuota(patched), /already exists/);
});

const section = (text, start, end) => text.slice(text.indexOf(start), text.indexOf(end, text.indexOf(start)));

test('provider-table patch preserves native readers, transport, diagnostics and reset-credit calls', () => {
  const before = structuredClone(providerTableSource), patched = patchGatewayQuota(providerTableSource);
  assert.deepEqual(providerTableSource, before);
  const original = before[files[0]], result = patched[files[0]];
  for (const [start, end] of [
    ['const HUB_PROVIDERS', 'function management'],
    ['function management', '  const authFiles'],
    ['  const apiCall', '  const readAccount'],
    ['    const call: HubCall', '  const readAccounts'],
  ]) assert.equal(section(result, start, end), section(original, start, end));
  assert.equal(result.slice(result.indexOf('  const consume')), original.slice(original.indexOf('  const consume')));
  assert.equal(result.split('  project_id: Schema.optional(Schema.String),').length, 2);
  assert.ok(!result.includes('requestHeaders'));
  assert.match(result, /files\.filter\(Schema\.is\(AuthFile\)\)/);
  assert.match(result, /account\.id\.trim\(\) && account\.auth_index\.trim\(\) && account\.provider\.trim\(\)/);
  assert.match(result, /return !account\.disabled \? \[\{ account, provider \}\] : \[\]/);
  assert.match(patched[files[1]], /limitsNotice\(account.usageLimits\)/);
  assert.match(patched[files[2]], /OpenCode Go/);
});

test('current gateway readers retain model routing and report custom accounts through native notices', () => {
  const [api, shared] = files;
  const modern = localizedNoticesSource[api]
    .replace('  project_id: Schema.optional(Schema.String),', '  id_token: Schema.optional(Schema.Struct({})),')
    .replace(`    const call: HubCall = (url, data) =>
      apiCall(hub, account, provider.header(account, platform, architecture), url, data);`,
    '    const call: HubCall = (url, data) => apiCall(hub, account, provider.header(account), url, data);');
  const nativeUnreadProviders = `    const unreadProviders = [
      ...new Set(
        accounts.flatMap((account) =>
          account.disabled || HUB_PROVIDERS.has(account.provider) || !account.provider.trim()
            ? []
            : [account.provider.trim()],
        ),
      ),
    ].toSorted();`;
  const modelRouting = '    const models = yield* routedModels(hub, account);';
  const input = {
    ...localizedNoticesSource,
    [api]: modern.replace('    return yield* Effect.forEach(', `${nativeUnreadProviders}\n${modelRouting}\n    return yield* Effect.forEach(`),
    [shared]: `        if (account.usageLimits.unavailable?.reason !== "probeFailed") continue;`,
    [localizedNoticesFile]: '  const failedAccounts = unshownFailedHubAccounts(presentations);',
  };
  const patched = patchGatewayQuota(input);
  assert.match(patched[api], /provider\.header\(account\)/);
  assert.match(patched[api], /project_id: Schema\.optional/);
  assert.ok(patched[api].includes(modelRouting));
  assert.match(patched[api], /const unreadProviders: ReadonlyArray<string> = \[\]/);
  assert.equal(patched[localizedNoticesFile], input[localizedNoticesFile]);
  assert.match(patched[shared], /unavailable\?\.reason === "unsupported" && unavailable\.message/);
  assert.throws(() => patchGatewayQuota({ ...input, [api]: input[api].replace('].toSorted();', '].sort();') }), /no longer matches/);
});

test('quota requests use the connected management API and require a single v8 plugin path segment', () => {
  assert.equal(quotaPath(undefined), 'quota/fetch');
  assert.equal(quotaPath('v0'), 'v0/management/quota/fetch');
  assert.equal(quotaPath('v8', 'opencode-go'), 'v8/management/plugins/opencode-go/quota');
  for (const id of [undefined, '', '..', 'x/y', 'x?other', '%2f']) assert.equal(quotaPath('v8', id), undefined);
});

test('Nightly 6701 call messages, contract entry points and shared notices keep the additional reader', () => {
  const [api, shared] = files;
  const detail = '"The provider is rate-limiting usage checks for this account. T3 Code retries on the next refresh."';
  const call = `    const call: HubCall = (url, data) =>
      apiCall(
        hub,
        account,
        provider.header(account),
        url,
        ${detail},
        data,
      );`;
  const input = {
    ...localizedNoticesSource,
    [api]: 'import { UsageLimitSourceError } from "@t3tools/contracts/providerUsageLimits";\n' + localizedNoticesSource[api]
      .replace('  project_id: Schema.optional(Schema.String),', '  id_token: Schema.optional(Schema.Struct({})),')
      .replace('    url: string,\n    data?: unknown,', '    url: string,\n    rateLimitDetail: string,\n    data?: unknown,')
      .replace(`    const call: HubCall = (url, data) =>
      apiCall(hub, account, provider.header(account, platform, architecture), url, data);`, call),
    [shared]: `        if (account.usageLimits.unavailable?.reason !== "probeFailed") continue;
  const failedAccounts = unshownFailedHubAccounts(presentations);`,
    [localizedNoticesFile]: '  return collectLimitNoticesWith(presentations, limitNoticeCopy(resolve));',
  };
  const connected = 'const V8_ROUTES: typeof V0_ROUTES = {};\ntype ConnectedHub = CliproxyHub & { readonly routes: typeof V0_ROUTES };\n' +
    input[api].replaceAll('hub: CliproxyHub,', 'hub: ConnectedHub,')
      .replace('return (yield* decodeAuthFiles(response)).files;', 'return { hub: connected, files: (yield* decodeAuthFiles(response)).files };');
  const routed = patchGatewayQuota({ ...input, [api]: connected })[api];
  assert.ok(routed.includes('hub.routes === V8_ROUTES ? "v8" : "v0"'));
  assert.ok(routed.includes('hub: connected, files: (yield* decodeAuthFiles(response)).files.filter(Schema.is(AuthFile))'));
  const patched = patchGatewayQuota(input);
  assert.ok(patched[api].includes(call), 'native accounts keep their own call');
  assert.ok(patched[api].includes(`apiCall(hub, { ...account, ...entry }, headers, url, ${detail}, data)`), 'request data never lands in the message argument');
  assert.ok(!patched[quotaFile].includes('"@t3tools/contracts"'));
  assert.equal(patched[quotaFile].split('"@t3tools/contracts/providerUsageLimits"').length, 3);
  assert.equal(patchGatewayQuota(localizedNoticesSource)[quotaFile], quotaSource, 'older releases keep the contracts index');
  assert.equal(patched[localizedNoticesFile], input[localizedNoticesFile]);
  assert.match(patched[shared], /unavailable\?\.reason === "unsupported" && unavailable\.message/);
  for (const [file, before, after] of [[api, 'T3 Code retries on the next refresh.', 'Try later.'], [api, '    rateLimitDetail: string,\n', ''], [shared, 'unshownFailedHubAccounts(presentations)', 'otherAccounts(presentations)']]) {
    assert.throws(() => patchGatewayQuota({ ...input, [file]: input[file].replace(before, after) }), /no longer matches/);
  }
});

test('account warnings preserve native notice ordering, deduplication and localization', () => {
  const warning = notice => ({windows: [], notice});
  const presentations = new Map([
    ['one', {entry: {target: {label: 'First'}}, serverConfig: {
      providers: [{driver: 'codex', displayName: 'Native', usageLimits: warning('Native warning')},
        {driver: 'unsupported', usageLimits: {...warning('Skip native unsupported'), unavailable: {reason: 'unsupported'}}}],
      usageLimitSources: [
        {label: 'Gateway', accounts: [{id: 'account.json', usageLimits: warning('No quota')},
          {id: 'duplicate.json', email: 'account', usageLimits: warning('No quota')},
          {id: 'healthy', usageLimits: {windows: [{}]}}]},
        {label: 'Empty', accounts: []},
        {label: 'Offline', error: 'Could not connect', accounts: []},
      ],
    }}],
    ['two', {entry: {target: {label: 'Second'}}, serverConfig: {
      usageLimitSources: [{label: 'Gateway', accounts: [{id: 'named.json', email: 'named@example.test', usageLimits: warning('Read failed')}]}],
    }}],
  ]);
  const before = structuredClone(presentations);
  const expected = ['First · Native: Native warning', 'First · Gateway · account: No quota',
    'First · Empty: No accounts reported.', 'First · Offline: Could not connect', 'Second · Gateway · named@example.test: Read failed'];
  const msg = (template, values) => template.replace(/\{(\w+)\}/g, (_, key) => values[key]);
  for (const fixture of [source, setNoticesSource, localizedNoticesSource]) {
    const patched = patchGatewayQuota(fixture);
    const localized = fixture === localizedNoticesSource;
    const collector = patched[localized ? localizedNoticesFile : files[1]];
    const functionSource = collector.slice(collector.indexOf('export function collectLimitNotices'));
    const collect = new Function('providersWithLimits', 'limitsNotice', 'hubAccountName', 'msg', 'mFallback',
      stripTypeScriptTypes(functionSource.replace('export ', ''), {mode: 'transform'}) + '\nreturn collectLimitNotices;')(
      providers => providers, limits => limits.notice ?? null, account => account.id.replace(/\.json$/i, ''), msg, value => value);
    const result = collect(presentations);
    if (fixture !== source) {
      assert.deepEqual(result, expected, 'Nightly retains native deduplication for repeated account warnings');
      assert.match(collector, /const notices = new Set<string>\(\)/);
      assert.match(collector, /return \[\.\.\.notices\]/);
    } else {
      assert.deepEqual(result, [expected[0], expected[1], ...expected.slice(1)], 'Stable retains native array ordering and duplicate behavior');
    }
    if (localized) {
      assert.ok(optionalFiles.includes(localizedNoticesFile));
      assert.match(collector, /  hubAccountName,/);
      assert.match(patched[files[1]], /export const hubAccountName/);
      assert.deepEqual(collect(presentations, value => `[translated] ${value}`),
        [expected[0], `[translated] ${expected[1]}`, `[translated] ${expected[2]}`, expected[3], `[translated] ${expected[4]}`]);
    }
    assert.deepEqual(presentations, before, 'notice collection does not alter account snapshots');
  }
});

test('notice patches reject unknown, duplicated and mixed collector layouts', () => {
  const array = source[files[1]], set = setNoticesSource[files[1]];
  for (const collector of [set.replaceAll('notices.add(', 'notices.append('), set + set, array + set]) {
    assert.throws(() => patchGatewayQuota({...setNoticesSource, [files[1]]: collector}), /no longer matches/);
  }
  const localized = localizedNoticesSource[localizedNoticesFile];
  for (const collector of ['', localized + localized, localized.replace('No accounts reported.', 'No accounts.')]) {
    assert.throws(() => patchGatewayQuota({...localizedNoticesSource, [localizedNoticesFile]: collector}), /no longer matches/);
  }
  assert.throws(() => patchGatewayQuota({...localizedNoticesSource, [files[1]]: set}), /no longer matches/);
});

test('provider-table patch fails closed on missing, duplicate, mixed and changed upstream anchors', () => {
  const original = providerTableSource[files[0]];
  for (const anchor of [
    'interface HubProvider {',
    'const HUB_PROVIDERS = new Map<string, HubProvider>([',
    '  project_id: Schema.optional(Schema.String),',
    '    header: Record<string, string>,',
    '    provider: HubProvider,',
    '      apiCall(hub, account, provider.header(account, platform, architecture), url, data);',
    'return provider && !account.disabled ? [{ account, provider }] : [];',
  ]) {
    for (const replacement of ['', anchor + '\n' + anchor]) {
      assert.throws(() => patchGatewayQuota({ ...providerTableSource, [files[0]]: original.replace(anchor, replacement) }), /no longer matches/, anchor);
    }
  }
  for (const fixture of [source, providerTableSource, setNoticesSource]) {
    for (const file of files) for (const replacement of ['', fixture[file] + fixture[file]]) {
      assert.throws(() => patchGatewayQuota({ ...fixture, [file]: replacement }), /no longer matches/);
    }
  }
  assert.throws(() => patchGatewayQuota({ ...providerTableSource, [files[0]]: original + source[files[0]] }), /no longer matches/);
  assert.throws(() => patchGatewayQuota(patchGatewayQuota(providerTableSource)), /already exists/);
});

// Execute the patched routing with a small synchronous Effect interpreter. The
// native CI smoke covers the real Effect services, provider parsers and network.
function providerTableHarness(accounts) {
  const run = effect => {
    const step = effect[Symbol.iterator]().next();
    assert.equal(step.done, true);
    return step.value;
  };
  const effect = read => ({
    *[Symbol.iterator]() { return read(); },
    pipe(...ops) { return ops.reduce((current, op) => op(current), this); },
  });
  const Effect = {
    fn: () => body => (...args) => effect(() => run(body(...args))),
    provideService: () => current => current,
    mapError: () => current => current,
    orElseSucceed: fallback => current => effect(() => { try { return run(current); } catch { return fallback(); } }),
    forEach: (entries, read) => effect(() => entries.map(entry => run(read(entry)))),
  };
  const nativeCalls = [], additionalCalls = [], transports = [], managementCalls = [];
  const providers = new Map(['codex', 'claude', 'xai', 'antigravity'].map(name => [name, {
    driver: name === 'xai' ? 'grok' : quotaDriver(name),
    header: (account, platform, architecture) => ({ Authorization: `native-${name}`, platform, architecture, project: account.project_id }),
    read: ({ account, call, checkedAt }) => effect(() => {
      nativeCalls.push(account.id);
      run(call(`https://${name}.example.test/quota`, { native: true }));
      if (account.id === 'failed-native') throw new Error('private-fixture-native-error');
      return { usageLimits: { checkedAt, windows: [{ id: 'native' }] } };
    }),
  }]));
  const makeAdditionalQuotaReader = (management, call) => (account, checkedAt) => effect(() => {
    additionalCalls.push(account.id);
    run(management('quota/fetch', { auth_index: account.auth_index }));
    run(call({ id: account.id, auth_index: account.auth_index, provider: account.provider }, 'https://custom.example.test/quota', {}, { Authorization: 'custom-fixture-token' }));
    return { usageLimits: { checkedAt, windows: [{ id: 'additional' }] } };
  });
  const patched = patchGatewayQuota(providerTableSource)[files[0]];
  const js = stripTypeScriptTypes(section(patched, '  const readAccount', '  const consume'));
  const dependencies = {
    Effect, DateTime: { now: effect(() => reset), formatIso: value => value },
    Digest: { Digest: Symbol('Digest') }, digest: {}, platform: 'linux', architecture: 'arm64',
    ProviderDriverKind: { make: value => value }, quotaDriver, makeAdditionalQuotaReader,
    listedIdentity: account => account.email ? { email: account.email } : {},
    makeUnavailableUsageLimits: input => ({ ...input, windows: [] }),
    HUB_PROVIDERS: providers, authFiles: () => effect(() => accounts),
    management: (...args) => effect(() => managementCalls.push(args)),
    apiCall: (...args) => effect(() => transports.push(args)),
  };
  const read = new Function(...Object.keys(dependencies), js + '\nreturn readAccounts;')(...Object.values(dependencies));
  const hub = { url: 'https://hub.example.test', managementKey: 'fixture-only' };
  return { result: run(read(hub)), nativeCalls, additionalCalls, transports, managementCalls, hub };
}

test('native providers keep their drivers and headers while additional providers keep the hub and account identity', () => {
  const accounts = ['codex', 'claude', 'xai', 'antigravity', 'meta', 'opencode-go', 'another-provider'].map(provider => ({
    id: provider, auth_index: provider, provider, project_id: 'kept-project', email: `${provider}@example.test`,
  }));
  const { result, nativeCalls, additionalCalls, transports, managementCalls, hub } = providerTableHarness([
    ...accounts, { id: 'disabled-native', provider: 'codex', disabled: true }, { id: 'disabled-additional', provider: 'meta', disabled: true },
  ]);
  assert.deepEqual(nativeCalls, ['codex', 'claude', 'xai', 'antigravity']);
  assert.deepEqual(additionalCalls, ['meta', 'opencode-go', 'another-provider']);
  assert.deepEqual(result.map(account => account.driver), ['codex', 'claudeAgent', 'grok', 'antigravity', 'muse', 'opencode-go', 'another-provider']);
  assert.equal(result.length, 7);
  assert.ok(result.every(account => account.usageLimits.checkedAt === reset && account.usageLimits.windows.length === 1));
  assert.equal(result.find(account => account.id === 'meta').email, 'meta@example.test');
  for (const [sentHub, account, headers, url, body] of transports) {
    assert.equal(sentHub, hub);
    assert.equal(account.project_id, 'kept-project');
    if (nativeCalls.includes(account.id)) {
      assert.equal(headers.Authorization, `native-${account.provider}`);
      assert.equal(headers.architecture, 'arm64');
      assert.equal(headers.platform, 'linux');
      assert.equal(url, `https://${account.provider}.example.test/quota`);
      assert.deepEqual(body, { native: true });
    } else {
      assert.equal(headers.Authorization, 'custom-fixture-token');
      assert.equal(url, 'https://custom.example.test/quota');
      assert.deepEqual(body, {});
    }
  }
  assert.equal(managementCalls.length, 3);
  assert.ok(managementCalls.every(([sentHub, path]) => sentHub === hub && path === 'quota/fetch'));
});

test('a native provider failure stays sanitized and does not block other account readers', () => {
  const { result } = providerTableHarness([
    { id: 'failed-native', auth_index: 'failed-native', provider: 'antigravity' },
    { id: 'meta', auth_index: 'meta', provider: 'meta' },
    { id: 'codex', auth_index: 'codex', provider: 'codex' },
  ]);
  assert.equal(result[0].driver, 'antigravity');
  assert.deepEqual(result[0].usageLimits.windows, []);
  assert.equal(result[0].usageLimits.reason, 'probeFailed');
  assert.ok(!JSON.stringify(result).includes('private-fixture'));
  assert.ok(result.slice(1).every(account => account.usageLimits.windows.length));
});
