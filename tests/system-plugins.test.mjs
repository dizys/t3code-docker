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
      'https://raw.githubusercontent.com/example/repository/' + '1'.repeat(40) + '/docker/setup/system-plugins.v1.json',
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

test('new services use literal loopback flags and unique port settings', () => {
  const { id, ...recipe } = catalogue().find((p) => p.id === 'mailpit');
  recipe.tool = 'example';
  assert.equal(validate('example', recipe).adapter, 'service');
  assert.doesNotThrow(() => validate('example', { ...recipe, name: 'a'.repeat(100) }));
  for (const name of ['a'.repeat(101), 'Bad\0name', '   ']) {
    assert.throws(() => validate('example', { ...recipe, name }));
  }
  for (const field of [
    { flag: '--listen' },
    { flag: '--exec hello' },
    { flag: ['--smtp'] },
    { protocol: 'ssh' },
    { script: 'bad' },
  ]) {
    const copy = structuredClone(recipe);
    Object.assign(copy.ports.smtp, field);
    assert.throws(() => validate('example', copy));
  }
  assert.throws(() => validate('example', { ...recipe, argv: ['sh'] }));
});

test('published images share the v1 feed and refresh independently of image updates', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100 });
  for (const imageVersion of ['main@' + 'a'.repeat(40), 'v1.2.3']) {
    let calls = 0;
    const read = createPluginCatalogue({
      imageVersion,
      request: async (url) => {
        assert.equal(
          url,
          'https://raw.githubusercontent.com/dizys/t3code-docker/main/docker/setup/system-plugins.v1.json',
        );
        const id = 'example' + ++calls;
        return Response.json({
          schema: 1,
          plugins: [
            null,
            { id: 'future', schema: 2 },
            { id, tool: id, adapter: 'tool', name: id, description: id, schema: 1 },
          ],
        });
      },
    });
    assert.equal((await read()).plugins.at(-1).id, 'example1');
    assert.equal((await read()).plugins.at(-1).id, 'example1');
    t.mock.timers.tick(3600001);
    const next = await read();
    assert.equal(next.plugins.at(-1).id, 'example2');
    assert.ok(next.plugins.some((p) => p.id === 'tailscale'));
  }
});

test('invalid files and individual entries cannot prevent Setup startup', async () => {
  for (const readBundle of [
    () => '{',
    () => {
      throw Error('missing');
    },
    () => '{"schema":2}',
  ]) {
    assert.deepEqual((await createPluginCatalogue({ readBundle })()).plugins, []);
  }
  const valid = catalogue()[0];
  const readBundle = () => JSON.stringify({ schema: 1, plugins: [null, { ...valid, script: 'bad' }, valid, valid] });
  assert.deepEqual((await createPluginCatalogue({ readBundle })()).plugins, [valid]);
  const read = createPluginCatalogue({
    readBundle,
    pin,
    request: async () => Response.json({ schema: 1, plugins: [{ ...valid, name: 'changed' }] }),
  });
  assert.deepEqual((await read()).plugins, [valid]);
});

test('author can scaffold, validate and preview a service without publishing', async (t) => {
  const { mkdtemp, cp, rm, readFile, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const cwd = await mkdtemp(join(tmpdir(), 'plugin-contributor-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const file of [
    'plugins',
    'docker/setup/system-plugins.mjs',
    'docker/setup/system-plugins.v1.json',
    'scripts/lib/system-plugin-fixtures.mjs',
  ]) {
    await cp(new URL('../' + file, import.meta.url), join(cwd, file), { recursive: true });
  }
  const author = (...args) => execFileSync(process.execPath, ['plugins/author.mjs', ...args], { cwd, stdio: 'pipe' });
  author('service', 'example');
  const file = join(cwd, 'plugins/example/plugin.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  manifest.description = 'Preview a local dashboard.';
  await writeFile(file, JSON.stringify(manifest));
  assert.throws(() => author('service', 'example'), /EEXIST/);
  assert.throws(() => author('check'), /Stale index/);
  author('build');
  author('check');
  const { pathToFileURL } = await import('node:url');
  const { preview } = await import(pathToFileURL(join(cwd, 'scripts/lib/system-plugin-fixtures.mjs')));
  const { body } = await preview([]).respond(new URL('http://localhost/__setup/system-plugins'));
  assert.deepEqual(
    body.plugins.find((p) => p.id === 'example'),
    { id: 'example', ...manifest },
  );
});
