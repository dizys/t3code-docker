import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { withI18n } from './lib/i18n.mjs';
import { PRESETS } from '../docker/setup/gateways/catalog.mjs';
import { catalogEntry, hostedAddress, providerDirectory } from '../docker/setup/gateways/directory.mjs';

const context = withI18n(vm.createContext({ URL }));
const S = vm.runInContext(await readFile(new URL('../docker/setup/client/gateway-model.js', import.meta.url), 'utf8') + '\nT3GatewayModel;', context);
S.setCatalog({ presets: PRESETS, agents: [], protocols: {} });
const entry = (name, url = null, id = name.toLowerCase().replaceAll(' ', '-')) => ({ id, name, url });
const names = (list, text) => [...S.findProviders(list, text).rows].map(row => row.provider.name);

test('only a public https address agents can build on is ever filled in', () => {
  assert.equal(hostedAddress('https://openrouter.ai/api/v1'), 'https://openrouter.ai/api');
  assert.equal(hostedAddress('https://api.example.com/v1/'), 'https://api.example.com');
  assert.equal(hostedAddress('https://api.example.com'), 'https://api.example.com');
  for (const bad of [null, 5, '', 'http://api.example.com/v1', 'http://127.0.0.1:1234/v1', 'https://127.0.0.1/v1', 'https://10.0.0.4/v1', 'https://169.254.169.254/v1', 'https://localhost/v1',
    'https://proxy/v1', 'https://localhost./v1', 'https://proxy.internal./v1', 'https://[::ffff:192.168.1.1]/v1', 'https://8.8.8.8/v1', 'https://my_proxy/v1', 'https://nas.local/v1', 'https://user:pass@api.example.com/v1', 'https://${HOST}/v1', 'https://api.example.com/v3', 'https://api.example.com/v1/solar', 'https://api.example.com/v1?key=x', 'javascript:alert(1)']) assert.equal(hostedAddress(bad), null, String(bad));
});

test('a list with names only, from an older image or offline, is not a list yet', () => {
  assert.deepEqual(providerDirectory({ list: [{ id: 'openrouter', name: 'OpenRouter' }], refreshing: true }), { ok: true, loaded: false, refreshing: true, providers: [] });
  assert.equal(providerDirectory().loaded, false);
});

test('a provider without a usable address stays findable, and its text is made safe', () => {
  const list = [catalogEntry('a', { name: 'A\u0000cme\n' + 'x'.repeat(60), api: 'https://api.example.com/v3', doc: 'javascript:alert(1)' }), catalogEntry('b', { doc: 'https://example.com/docs' })];
  const { loaded, providers } = providerDirectory({ list });
  assert.equal(loaded, true);
  assert.equal(providers[0].name.length, 40, 'It becomes a gateway name, which has a limit');
  assert.ok(!/[\x00-\x1f]/.test(providers[0].name));
  assert.deepEqual([providers[0].url, providers[0].doc], [null, null]);
  assert.deepEqual(providers[1], { id: 'b', name: 'b', url: null, doc: 'https://example.com/docs' });
});

test('hosted providers have no card, and saved ones keep their type', () => {
  assert.deepEqual([...S.cards()].map(card => card.id), ['cliproxyapi', 'litellm', 'custom']);
  for (const id of ['openrouter', 'trustedrouter']) { assert.equal(S.presetOf(id).id, id); assert.equal(S.cardOf(id), 'custom'); }
  assert.equal(S.presetAt('https://openrouter.ai/api'), 'openrouter');
  assert.equal(S.presetAt('https://api.example.com'), 'custom');
});

test('results start with what was typed, then go alphabetically, whoever they are', () => {
  const list = [entry('OpenRouter'), entry('Zed Router'), entry('Router Co'), entry('Another Router')];
  assert.deepEqual(names(list, 'router'), ['Router Co', 'Another Router', 'OpenRouter', 'Zed Router']);
  assert.deepEqual(names(list, 'ROUTER  '), names(list, 'router'));
  assert.deepEqual(names(list, ''), [], 'Nothing is listed until someone types');
  assert.deepEqual([...S.findProviders(list, 'zed').rows[0].match], [0, 3]);
  const many = Array.from({ length: 25 }, (_, index) => entry('Relay ' + index));
  assert.equal(S.findProviders(many, 'relay').rows.length, 20); assert.equal(S.findProviders(many, 'relay').more, 5);
});

test('hosts match only once there is a dot, and an address is never a search', () => {
  const list = [entry('One', 'https://api.one.example.com'), entry('Two', 'https://api.two.example.com')];
  assert.deepEqual(names(list, 'api'), []);
  assert.deepEqual(names(list, 'api.two'), ['Two']);
  for (const text of ['https://one', 'one:8080', 'one/two']) assert.deepEqual(names(list, text), []);
});

test('a full name or host picks a provider, unless two share it', () => {
  const list = [entry('Z.AI', 'https://api.z.example.com'), entry('Mini', 'https://api.mini.example.com'), entry('Mini Plan', 'https://api.mini.example.com')];
  assert.equal(S.exactProvider(list, 'z.ai').name, 'Z.AI');
  assert.equal(S.exactProvider(list, 'api.z.example.com').name, 'Z.AI');
  assert.equal(S.exactProvider(list, 'mini').name, 'Mini');
  assert.equal(S.exactProvider(list, 'api.mini.example.com'), null);
  assert.equal(S.exactProvider(list, 'min'), null);
  const acme = [entry('Acme AI', null, 'acme'), entry('Acme Gateway'), entry('Z.AI', null, 'zai')];
  assert.equal(S.exactProvider(acme, 'acme'), null, 'An id is not on screen, so it can’t settle between two names');
  assert.equal(S.exactProvider(acme, 'zai').name, 'Z.AI');
});
