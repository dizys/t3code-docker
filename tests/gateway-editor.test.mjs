import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { withI18n } from './lib/i18n.mjs';
import { AGENTS, PRESETS, PROTOCOLS } from '../docker/setup/gateways/catalog.mjs';

const model = await readFile(new URL('../docker/setup/client/gateway-model.js', import.meta.url), 'utf8');
const source = await readFile(new URL('../docker/setup/client/gateway-editor.js', import.meta.url), 'utf8');
async function fixture() {
  const listeners = {}, calls = [];
  const panel = { querySelectorAll: () => [], querySelector: () => null, addEventListener: (name, callback) => { listeners[name] = callback; } };
  const context = withI18n(vm.createContext({ URL, Set, Date, JSON,
    Kit: { html: () => '', raw: value => value, icon: () => '', isPhone: () => false, announce() {},
      open: () => ({ panel, render() {}, close() {} }) },
    window: { addEventListener() {}, removeEventListener() {} }, T3C: {},
  }));
  vm.runInContext(model, context);
  vm.runInContext(`T3GatewayModel.setCatalog(${JSON.stringify({ agents: AGENTS, presets: PRESETS, protocols: PROTOCOLS })});`, context);
  const create = vm.runInContext(source + '\nT3GatewayEditor.create;', context);
  const editor = create({ revision: () => 1, installed: () => true, hubs: () => false, conflicts: () => [],
    api: async (route, input) => {
      calls.push({ route, body: JSON.parse(JSON.stringify(input.body)) });
      return route === '/gateways/test'
        ? { ok: true, data: { result: { ok: true, url: input.body.url.replace(/\/v1$/, ''), protocols: { messages: 'available', responses: 'available', chat: 'available' }, models: { listed: true, ids: ['model-one'] } } } }
        : { ok: false, error: 'Fixture stopped before saving' };
    },
  });
  await editor.open({ id: 'existing', name: 'Existing', preset: 'custom', url: 'http://original.invalid', key: { state: 'saved', credentialId: 'held' }, agents: [] });
  const input = (field, value) => listeners.input({ target: { dataset: { gwField: field }, value } });
  const consent = value => listeners.change({ target: { dataset: {}, checked: value, matches: selector => selector === '[data-gw-private]' } });
  const changeURL = value => { input('url', value); listeners.change({ target: { id: 'gw-url', dataset: {}, matches: () => false } }); };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { calls, input, consent, changeURL, settle, submit: () => listeners.submit({ preventDefault() {} }) };
}

test('a successful private-host test is reused on save after URL normalization', async () => {
  const f = await fixture();
  f.input('url', 'http://private.invalid/v1'); f.consent(true); await f.settle();
  assert.equal(f.calls.filter(call => call.route === '/gateways/test').length, 1);
  f.submit(); await f.settle();
  assert.equal(f.calls.filter(call => call.route === '/gateways/test').length, 1, 'a matching tested signature must not spend the key twice');
  const save = f.calls.find(call => call.route === '/gateways/save');
  assert.equal(save.body.gateway.url, 'http://private.invalid'); assert.equal(save.body.allowPrivateHost, true);
});

test('changing an address clears private-host consent before a new request', async () => {
  const f = await fixture();
  f.input('url', 'http://first-private.invalid'); f.consent(true); await f.settle();
  f.changeURL('http://different-private.invalid'); await f.settle();
  const tests = f.calls.filter(call => call.route === '/gateways/test');
  assert.equal(tests.length, 2); assert.equal(tests[0].body.allowPrivateHost, true);
  assert.equal(tests[1].body.allowPrivateHost, undefined);
});

// ---- adding: one field for a provider's name or an address -----------------------
const PROVIDERS = [['alpha', 'Alpha', 'https://alpha.example.com'], ['beta', 'Beta', 'https://beta.example.com'], ['zai', 'Z.AI', 'https://api.z.example.com']].map(([id, name, url]) => ({ id, name, url, doc: null }));
async function adding({ list = async () => ({ ok: true, data: { loaded: true, refreshing: false, providers: PROVIDERS } }) } = {}) {
  const listeners = {}, tests = [], creates = [], pending = [];
  const panel = { querySelectorAll: () => [], querySelector: () => null, addEventListener: (name, callback) => { (listeners[name] ??= []).push(callback); } };
  let menu;
  const context = withI18n(vm.createContext({ URL, Set, Date, JSON, setTimeout, Promise,
    Kit: { html: () => '', raw: value => value, icon: () => '', isPhone: () => false, announce() {}, toast() {}, menu: (_, value) => { menu = value; }, open: () => ({ panel, render() {}, close() {} }) },
    window: { addEventListener() {}, removeEventListener() {} }, T3C: {} }));
  vm.runInContext(model, context);
  vm.runInContext(`T3GatewayModel.setCatalog(${JSON.stringify({ agents: AGENTS, presets: PRESETS, protocols: PROTOCOLS })});`, context);
  const editor = vm.runInContext(source + '\nT3GatewayEditor.create;', context)({ revision: () => 1, installed: () => true, hubs: () => false, hubAt: () => false, conflicts: () => [], keys: () => [{ id: 'saved-key' }],
    api: async (route, input) => {
      if (route === '/gateways/providers') return list();
      const body = JSON.parse(JSON.stringify(input.body));
      if (route === '/gateways/create') { creates.push(body); return { ok: false, error: 'Fixture stopped before saving' }; }
      tests.push(body);
      await new Promise(resolve => pending.push(resolve));
      return { ok: true, data: { result: { ok: true, url: body.url, protocols: { messages: 'available', responses: 'available', chat: 'available' }, models: { listed: true, ids: ['m'] } } } };
    } });
  await editor.open(null, { preset: 'custom' });
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));
  await settle();
  const fire = (name, event) => { let prevented = false; for (const listener of listeners[name] ?? []) listener({ preventDefault() { prevented = true; }, ...event }); return prevented; };
  const target = id => ({ id, dataset: {}, matches: () => false, closest: () => null });
  const press = (key, extra = {}) => fire('keydown', { key, target: target('gw-url'), ...extra });
  const type = (field, value) => fire('input', { target: { dataset: { gwField: field }, value } });
  // In a browser's order: the value is final, then focus goes.
  const leave = field => { fire('change', { target: target('gw-' + field) }); fire('focusout', { target: target('gw-' + field) }); };
  const click = (name, id) => fire('click', { target: { closest: selector => selector === '[data-gw-editor]' ? { disabled: false, dataset: { gwEditor: name, id } } : null } });
  return { tests, creates, settle, press, type, leave, click, useSaved: () => { click('saved-keys'); menu.items[0].run(); },
    pick: name => { type('url', name); press('Enter'); }, submit: () => fire('submit', {}), answer: async () => { pending.shift()?.(); await settle(); } };
}
const sentTo = (f, host) => f.tests.filter(call => call.url.includes(host));

for (const [how, enterKey] of [['typed', f => { f.type('key', 'sk-alpha'); f.leave('key'); }], ['from the Vault', f => f.useSaved()]]) {
  for (const [where, move] of [['another provider', f => f.pick('beta')], ['another card', f => f.click('preset', 'litellm')]]) {
    test(`a key ${how} doesn’t follow to ${where} when its test finishes late`, async () => {
      const f = await adding();
      f.pick('alpha'); enterKey(f); await f.settle();
      assert.equal(sentTo(f, 'alpha').length, 1);
      move(f); await f.answer(); f.leave('url'); f.leave('key'); await f.settle();
      assert.equal(f.tests.length, 1, 'Only the place it was entered for has seen it');
      f.click('test'); await f.settle();
      assert.equal(f.tests.length, 2, 'A press sends it');
    });
  }
}

test('an add under way stops when another provider is chosen', async () => {
  const f = await adding();
  f.pick('alpha'); f.type('key', 'sk-alpha'); f.submit(); await f.settle();
  f.pick('beta'); await f.answer(); await f.answer();
  assert.deepEqual([sentTo(f, 'beta').length, f.creates.length], [0, 0]);
});

test('part of a name is asked about, with a dot or without, and a full one is taken', async () => {
  const f = await adding();
  f.type('key', 'sk-any');
  for (const part of ['alp', 'Z.A']) { f.type('url', part); f.leave('url'); await f.settle(); assert.equal(f.tests.length, 0, part); }
  f.type('url', 'z.ai'); f.leave('url'); await f.settle();
  assert.equal(f.tests.length, 0, 'and its key still waits for a press');
  f.click('test'); await f.settle();
  assert.equal(f.tests[0].url, 'https://api.z.example.com');
});

test('keys pressed with nothing to choose, or while composing, do nothing', async () => {
  const f = await adding();
  f.type('key', 'sk-any');
  f.type('url', 'no such provider'); f.press('ArrowDown'); f.press('ArrowDown'); f.press('Enter'); await f.settle();
  assert.equal(f.tests.length, 0);
  f.type('url', 'alpha');
  assert.equal(f.press('Enter', { isComposing: true }), false);
  assert.equal(f.press('Enter', { isComposing: true, ctrlKey: true }), false);
  assert.equal(f.press('Enter'), true);
});

test('what was typed before the list arrived is decided once it has', async () => {
  for (const [typed, expected] of [['Z.A', null], ['alp', null], ['z.ai', null], ['llm.mine.example.net', 'llm.mine.example.net']]) {
    let arrive;
    const f = await adding({ list: () => new Promise(resolve => { arrive = () => resolve({ ok: true, data: { loaded: true, refreshing: false, providers: PROVIDERS } }); }) });
    f.type('key', 'sk-any'); f.type('url', typed); f.leave('url'); f.leave('key'); await f.settle();
    assert.equal(f.tests.length, 0, `${typed} waits for the list`);
    arrive(); await f.settle();
    assert.deepEqual(f.tests.map(call => call.url), expected ? [expected] : [], typed);
  }
});

test('without a list, a full address is tested, and what could be a name waits for a press', async () => {
  const f = await adding({ list: async () => ({ ok: false }) });
  f.type('key', 'sk-any'); f.type('url', 'alpha'); f.leave('url'); await f.settle();
  assert.equal(f.tests.length, 0);
  f.type('url', 'Z.AI'); f.leave('url'); f.leave('key'); await f.settle();
  assert.equal(f.tests.length, 0);
  f.click('test'); await f.answer();
  assert.equal(f.tests.length, 1);
  f.type('url', 'https://llm.mine.example.net'); f.leave('url'); await f.settle();
  assert.equal(f.tests.length, 2);
});
