import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { withI18n } from './lib/i18n.mjs';

const source = await readFile(new URL('../docker/setup/client/services.js', import.meta.url), 'utf8');
const pluginSource = await readFile(new URL('../docker/setup/client/system-plugins.js', import.meta.url), 'utf8');
const model = await readFile(new URL('../docker/setup/client/service-model.js', import.meta.url), 'utf8');
const fixture = (hash = '#services/new', ready = true, services = [], domains = [], operations = []) => {
  let status = ready ? {} : null, opened = 0, reads = 0, unavailable = false;
  const listeners = {}, menus = [];
  const location = { origin: 'https://fixture.test', hash };
  const context = withI18n(vm.createContext({
    Kit: { html: (parts, ...values) => parts.reduce((text, part, i) => text + part + (Array.isArray(values[i]) ? values[i].join('') : values[i] ?? ''), ''), raw: value => value, icon: () => '', menu: (_button, options) => menus.push(options.items) }, BASE: '/__setup', location,
    T3ServiceEditor: { create: () => ({ open: () => { opened++; }, hasDraft: () => false }) },
    document: { addEventListener: (name, listener) => { listeners[name] = listener; } },
    T3Model: { absTime: value => 'time-' + value },
    sessionStorage: { getItem: () => null },
    setTimeout: () => 1, clearTimeout() {},
  }));
  vm.runInContext(model, context);
  vm.runInContext(pluginSource, context);
  const create = vm.runInContext(source + '\nT3ServicesUI.create;', context);
  const ui = create({
    api: async path => { if (path === '/system-plugins') return { ok: true, data: { plugins: [] } }; reads++; return unavailable ? { ok: false, error: 'Fixture disconnected' } : { ok: true, data: { services, domains, operations, connections: [], routes: [] } }; },
    render() {}, go() {}, getStatus: () => status,
  });
  return { ui, location, ready: () => { status = {}; }, opened: () => opened, reads: () => reads, unavailable: () => { unavailable = true; },
    settle: () => new Promise(resolve => setImmediate(resolve)),
    search: value => listeners.input({ target: { id: 'service-search', value } }),
    menu: async resource => { await listeners.click({ target: { closest: () => ({ dataset: { serviceAction: 'menu', domain: resource.domain, id: resource.id } }) } }); return Array.from(menus.at(-1), item => item.label); } };
};

test('status refreshes do not reopen a deep-linked custom-service editor', () => {
  const f = fixture();
  f.ui.activate(true);
  assert.equal(f.opened(), 1);
  for (let i = 0; i < 3; i++) f.ui.activate();
  assert.equal(f.opened(), 1, 'polling must leave the current editor or review alone');
  f.ui.activate(true);
  assert.equal(f.opened(), 2, 'explicitly visiting the same entry can open it again');
});

test('the initial service editor waits for status and opens once when ready', () => {
  const f = fixture('#services/new', false);
  f.ui.activate(true);
  assert.equal(f.opened(), 0);
  assert.equal(f.reads(), 0, 'recording navigation does not request protected data before status is ready');
  f.ready(); f.ui.activate(); f.ui.activate();
  assert.equal(f.opened(), 1);
});

test('an unhandled or superseded route cannot open the custom-service editor', () => {
  const f = fixture('#services');
  f.ui.activate(true);
  f.location.hash = '#services/new';
  f.ui.activate();
  assert.equal(f.opened(), 0, 'a status response cannot accept a navigation before its guard');
  f.ui.activate(true);
  assert.equal(f.opened(), 1);

  const pending = fixture('#services/new', false);
  pending.ui.activate(true);
  pending.location.hash = '#services'; pending.ui.activate(true);
  pending.ready(); pending.ui.activate();
  assert.equal(pending.opened(), 0, 'leaving before status arrives cancels the pending editor entry');
});

test('the service menu distinguishes a first sign-in from a pending authorization', async () => {
  const resource = { domain: 'system', id: 'tailscale', enabled: true, artifact: { version: '1.0' }, config: { name: 'Tailscale' }, observation: { state: 'running', connection: { state: 'NeedsLogin', signInPending: false } } };
  const f = fixture('#services', true, [resource]); f.ui.activate(true); await f.settle();
  const authentication = labels => labels.filter(label => /sign.in|sign out|approval/i.test(label));
  assert.deepEqual(authentication(await f.menu(resource)), ['Sign in…']);
  resource.observation.connection.signInPending = true;
  assert.deepEqual(authentication(await f.menu(resource)), ['Continue sign-in']);
  resource.observation.connection.state = 'Running';
  assert.deepEqual(authentication(await f.menu(resource)), ['Sign out…']);
  resource.observation.connection.state = 'NeedsMachineAuth';
  assert.deepEqual(authentication(await f.menu(resource)), ['Check device approval', 'Sign out…']);
  f.unavailable(); f.ui.activate(); await f.settle();
  assert.deepEqual(authentication(await f.menu(resource)), [], 'a failed refresh must not offer actions from stale identity state');
});

test('Toolchains shows Mise service packages, exact component versions and management links', async () => {
  const ssh = { domain: 'system', id: 'openssh', enabled: true, config: { name: 'SSH' }, artifact: { version: '10.2p1', manager: 'mise', components: [{ name: 'openssh-server', version: '10.2p1' }, { name: 'libwrap0', version: '7.6' }] }, observation: { state: 'ready' } };
  const custom = { domain: 'user', id: 'custom', config: { name: 'Custom preview' }, artifact: {}, observation: { state: 'running' } };
  const f = fixture('#toolchains', true, [ssh, custom]); f.ui.activate(true); await f.settle();
  const markup = f.ui.toolchainsContent();
  assert.match(markup, /Service packages/); assert.match(markup, /SSH/); assert.match(markup, /10.2p1/);
  assert.match(markup, /Mise · Used by SSH/); assert.match(markup, /href="#services\/openssh"/); assert.match(markup, /libwrap0/); assert.match(markup, /7\.6/);
  assert.doesNotMatch(markup, /Custom preview|package\.uninstall|package\.update/);
  f.unavailable(); f.ui.activate(); await f.settle();
  assert.match(f.ui.toolchainsContent(), /Showing last-known installations/);
});

test('Toolchains does not invent an installed runtime when Services has no registrations', async () => {
  const f = fixture('#toolchains'); f.ui.activate(true); await f.settle();
  assert.equal(f.ui.toolchainsContent(), '');
});

test('Toolchains stays quiet when optional system services have not been enabled for this deployment', async () => {
  for (const code of ['rootless', 'storage-required']) {
    const f = fixture('#toolchains', true, [], [{ domain: 'system', code, error: 'Optional system services need deployment configuration' }]);
    f.ui.activate(true); await f.settle(); assert.equal(f.ui.toolchainsContent(), '');
  }
});


test('a stopped SSH service offers Start without Restart or Stop and shows its connection username', async () => {
  const ssh = { domain: 'system', id: 'openssh', enabled: true, config: { name: 'SSH' }, artifact: { version: '10.2p1' }, observation: { state: 'stopped', process: { up: false } } };
  const f = fixture('#services', true, [ssh]); f.ui.activate(true); await f.settle();
  const labels = await f.menu(ssh); assert.ok(labels.includes('Start')); assert.ok(!labels.includes('Restart')); assert.ok(!labels.includes('Stop for now'));
  assert.ok(labels.includes('Move packages to Mise…'));
  assert.match(f.ui.sshContent(), /SSH username: <code>t3<\/code>/);
});
test('Tailscale reports network readiness independently of a running process and preserves authentication actions', async () => {
  const tail = { domain: 'system', id: 'tailscale', enabled: true, artifact: { version: '1.0' }, config: { name: 'Tailscale', networkMode: 'kernel' }, observation: { state: 'running', connection: { state: 'NeedsLogin' }, networking: { mode: 'kernel', state: 'needs-login', dns: 'deployment' } } };
  const f = fixture('#services', true, [tail]); f.ui.activate(true); await f.settle();
  assert.match(f.ui.content(), /Sign-in needed/); assert.doesNotMatch(f.ui.content(), />Running</);
  assert.ok((await f.menu(tail)).includes('Sign in…'));
  tail.observation.connection.state = 'Running'; tail.observation.networking = { state: 'ready', dns: 'ready' };
  assert.match(f.ui.content(), /Network ready/); assert.match(f.ui.content(), /MagicDNS verified/);
  tail.observation.networking = { state: 'ready', dns: 'disabled' };
  assert.match(f.ui.content(), /Connected · IP access/); assert.doesNotMatch(f.ui.content(), /MagicDNS verified/);
  tail.observation.networking = { state: 'error', message: 'DNS restored' };
  assert.match(f.ui.content(), /Networking needs attention/); assert.ok((await f.menu(tail)).includes('Sign out…'));
  f.unavailable(); f.ui.activate(); await f.settle();
  assert.match(f.ui.content(), /Networking status unavailable/); assert.doesNotMatch(f.ui.content(), /Network ready|MagicDNS verified/);
});

test('failed operations count toward attention and keep recovery visible outside the disclosure', async () => {
  const ssh = { domain: 'system', id: 'openssh', config: { name: 'SSH' }, lastOperationId: 'failed-edit', observation: { state: 'running' } };
  const op = { domain: 'system', id: ssh.lastOperationId, target: ssh.id, action: 'edit', state: 'failed', phase: 'failed', error: 'Could not save', recovery: 'Check your settings', review: { name: 'SSH', action: 'edit', effect: 'Updates SSH' } };
  const f = fixture('#services/attention', true, [ssh], [], [op]);
  f.ui.activate(true); await f.settle();
  const markup = f.ui.content();
  assert.match(markup, /Needs attention<span class="tc-tab-count">1/);
  assert.match(markup, /aria-labelledby="service-tab-configured"/);
  assert.match(markup, /data-service-action="inspect"[^>]*>SSH</);
  assert.match(markup, /<summary>[\s\S]*Save configuration[\s\S]*<\/summary>[\s\S]*Updates SSH[\s\S]*<\/details>[\s\S]*Could not save[\s\S]*Check your settings/);
  f.search('missing');
  assert.match(f.ui.content(), /No services match/);
  assert.doesNotMatch(f.ui.content(), /Nothing needs attention/);
});

test('missing inventory never claims that the service list is empty or healthy', async () => {
  const f = fixture('#services');
  assert.match(f.ui.content(), /Reading services…/);
  f.unavailable(); f.ui.activate(true); await f.settle();
  assert.match(f.ui.content(), /Fixture disconnected/);
  assert.match(f.ui.content(), /data-service-action="refresh"/);
  assert.doesNotMatch(f.ui.content(), /Last-known values|No services configured/);
  const blocked = fixture('#services/attention', true, [], [{ domain: 'system', error: 'Storage unavailable' }]);
  blocked.ui.activate(true); await blocked.settle();
  assert.match(blocked.ui.content(), /Storage unavailable/);
  assert.doesNotMatch(blocked.ui.content(), /Nothing needs attention/);
});

test('recent operations show the newest four across both service domains', async () => {
  const operations = [4, 3, 2, 1, 5].map(createdAt => ({
    id: 'op-' + createdAt, domain: createdAt === 5 ? 'system' : 'user', createdAt,
    state: 'succeeded', phase: 'succeeded', action: 'install', review: { name: 'Example', action: 'install', config: { enabled: true } },
  }));
  const f = fixture('#services', true, [], [], operations);
  f.ui.activate(true); await f.settle();
  const markup = f.ui.content();
  assert.deepEqual(markup.match(/svc-op-op-\d/g), ['svc-op-op-5', 'svc-op-op-4', 'svc-op-op-3', 'svc-op-op-2']);
  assert.match(markup, /Install and enable/);
  assert.match(markup, /time-5/);
});

const editPlugin = async (item, tools = []) => {
  const { plugins } = JSON.parse(await readFile(new URL('../docker/setup/system-plugins.v1.json', import.meta.url)));
  let planned, edited;
  const handlers = {};
  const Kit = { open: () => ({
    render() {}, panel: { addEventListener: (key, handler) => { handlers[key] = handler; } },
  }) };
  const context = withI18n(vm.createContext({ Kit }));
  const create = vm.runInContext(pluginSource + '\nSystemPluginLibrary;', context);
  const library = create({
    row: (_, id) => id === item.id ? item : null,
    editor: { open(resource) { edited = resource; } },
    paint() {},
    api: async (path, options) => {
      if (path === '/system-plugins') return { ok: true, data: { plugins } };
      if (path === '/services/inventory') return { ok: true, data: { tools } };
      assert.equal(path, '/services/plan');
      planned = options.body.configuration;
      return { ok: false, error: 'Stop at review' };
    },
  });
  await library.load();
  await library.edit(item);
  return {
    input: (name, value) => handlers.input({ target: { name, value } }),
    async submit() {
      await handlers.submit({ preventDefault() {} });
      return planned;
    },
    async reopen() {
      await library.edit(item);
      return edited;
    },
  };
};

test('plugin edits keep custom settings and fall back to the full editor for changed commands', async () => {
  const item = {
    domain: 'user', id: 'plugin-http-preview', revision: 2, enabled: true,
    config: {
      name: 'Docs', cwd: '/workspace/docs', mode: 'executable', executable: '/usr/bin/python3',
      argv: ['-m', 'http.server', '8081', '--bind', '127.0.0.1'], tools: [],
      env: { T3_SYSTEM_PLUGIN: 'http-preview', LANG: 'en_US' }, secrets: { TOKEN: 'docs-token' },
      restart: 'never', shutdownMs: 5000, endpoints: [{ port: 8081, protocol: 'http' }],
      health: { kind: 'http', port: 8081, path: '/index.html', intervalMs: 3000 },
    },
  };
  const editor = await editPlugin(item);
  editor.input('port', '8082');
  const planned = await editor.submit();
  assert.deepEqual(JSON.parse(JSON.stringify(planned)), {
    ...item.config, enabled: true, argv: ['-m', 'http.server', '8082', '--bind', '127.0.0.1'],
    endpoints: [{ port: 8082, protocol: 'http' }], health: { ...item.config.health, port: 8082 },
  });
  item.config.argv.push('--directory', 'public');
  assert.equal(await editor.reopen(), item);
});

test('editing a plugin with a missing pinned version requires an explicit replacement', async () => {
  const item = {
    domain: 'user', id: 'plugin-mailpit', revision: 1, enabled: true,
    config: {
      name: 'Mailpit', cwd: '/workspace', mode: 'mise', executable: 'mailpit',
      argv: ['--listen', '127.0.0.1:8025', '--smtp', '127.0.0.1:1025'],
      tools: [{ tool: 'mailpit', version: '1.1' }],
      env: { T3_SYSTEM_PLUGIN: 'mailpit' }, secrets: { TOKEN: 'mail-token' },
      endpoints: [{ port: 8025, protocol: 'http' }, { port: 1025, protocol: 'tcp' }],
      health: { kind: 'http', port: 8025 },
    },
  };
  const editor = await editPlugin(item, [{ tool: 'mailpit', version: '1.2' }]);
  assert.equal(await editor.submit(), undefined);
  editor.input('version', '1.2');
  const planned = await editor.submit();
  assert.equal(planned.tools[0].version, '1.2');
  assert.deepEqual(planned.secrets, item.config.secrets);
});
