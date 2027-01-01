import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogue, validate } from '../plugins/catalogue.mjs';
test('every manifest loads and has a stable folder identity', () => {
  const items = catalogue();
  assert.ok(items.some((p) => p.id === 'tailscale'));
  assert.equal(new Set(items.map((p) => p.id)).size, items.length);
});
test('a contributor adds a registry tool without a script or adapter change', () => {
  const tool = { schema: 1, name: 'Example', adapter: 'tool', tool: 'example', description: 'Example tool' };
  assert.equal(validate('example', tool).id, 'example');
  for (const extra of [
    { schema: 2 },
    { install: 'command' },
    { url: 'https://example.test' },
    { adapter: 'managed' },
    { tool: 'other' },
    { tool: 'npm:example' },
    { adapter: '__proto__' },
  ]) {
    assert.throws(() => validate('example', { ...tool, ...extra }));
  }
});
test('ports must be distinct and supported by the adapter', () => {
  const { id, ...mail } = catalogue().find((p) => p.id === 'mailpit');
  for (const invalid of [-1, 443, 8025, 65536, '1025']) {
    const copy = structuredClone(mail);
    copy.ports.smtp.default = invalid;
    assert.throws(() => validate(id, copy));
  }
  assert.throws(() => validate(id, { ...mail, ports: { ...mail.ports, script: {} } }));
});

import { checkIndex, createPluginCatalogue, githubSource } from '../docker/setup/system-plugins.mjs';
const pin = 'example/repository@' + '1'.repeat(40);
test('GitHub requests use an immutable revision, coalesce, retry and cache', async () => {
  let calls = 0;
  const load = githubSource(pin, async (url, options) => {
    assert.equal(
      url,
      'https://raw.githubusercontent.com/example/repository/' + '1'.repeat(40) + '/docker/setup/system-plugins.json',
    );
    assert.equal(options.redirect, 'error');
    if (++calls === 1) return new Response('missing', { status: 404 });
    return Response.json({ schema: 1, plugins: catalogue() });
  });
  await assert.rejects(load(), /404/);
  const items = await Promise.all([load(), load()]);
  assert.deepEqual(items[0], catalogue());
  assert.deepEqual(await load(), items[1]);
  assert.equal(calls, 2);
});
test('reject moving refs, oversized catalogues, duplicate IDs and executable fields', async () => {
  assert.throws(() => githubSource('example/repository@main'));
  await assert.rejects(githubSource(pin, async () => new Response('a'.repeat(131073)))(), /128 KiB/);
  const plugin = catalogue()[0];
  assert.throws(() => checkIndex({ schema: 1, plugins: [plugin, plugin] }));
  assert.throws(() => checkIndex({ schema: 1, plugins: [{ ...plugin, script: 'run' }] }));
});

test('offline index matches the plugin folders and a failed GitHub request backs off', async () => {
  const bundled = await createPluginCatalogue({ imageVersion: 'dev' })();
  assert.equal(bundled.source, 'image');
  assert.deepEqual(
    bundled.plugins,
    catalogue().sort((a, b) => a.id.localeCompare(b.id)),
  );
  let calls = 0;
  const read = createPluginCatalogue({
    pin,
    request: async () => {
      calls++;
      return Response.json({ schema: 1, plugins: [] });
    },
  });
  assert.deepEqual(await read(), { ...bundled, source: 'fallback' });
  assert.equal((await read()).source, 'fallback');
  assert.equal(calls, 1);
});

test('branch and release images request their matching GitHub index', async () => {
  const sha = 'a'.repeat(40);
  for (const [imageVersion, ref] of [
    ['main@' + sha, sha],
    ['v1.2.3', 'v1.2.3'],
  ]) {
    const read = createPluginCatalogue({
      imageVersion,
      request: async (url) => {
        assert.equal(
          url,
          'https://raw.githubusercontent.com/dizys/t3code-docker/' + ref + '/docker/setup/system-plugins.json',
        );
        return Response.json({ schema: 1, plugins: catalogue() });
      },
    });
    assert.equal((await read()).source, 'github');
  }
});
