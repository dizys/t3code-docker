import { createRequire } from 'node:module';
import { startConsolePreview } from './lib/console-preview.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright-core');
const output = process.env.PLUGIN_SHOTS || '/tmp/system-plugin-screenshots';
mkdirSync(output, { recursive: true });
import assert from 'node:assert/strict';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox'] });
const preview = await startConsolePreview();
const errors = [];
const page = await browser.newPage({
  viewport: { width: 1540, height: 1050 },
  colorScheme: 'dark',
  reducedMotion: 'reduce',
});
try {
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(9000);
  await page.addInitScript(() => localStorage.setItem('t3-console-theme', 'dark'));
  const base = preview.url + '#services';
  await page.goto(base + '/available');
  const shot = (name) => page.screenshot({ path: join(output, name + '.png') });
  const open = async (name) =>
    page.locator('article').filter({ hasText: name }).getByRole('button', { name: 'Install', exact: true }).click();
  const btn = (name) => page.getByRole('button', { name, exact: true });
  const tab = (name) => page.getByRole('tab', { name, exact: true }).click();
  await page.locator('.tc-system-plugin-card').first().waitFor();
  const search = page.locator('#service-search');
  const searchX = (await search.boundingBox()).x;
  await shot('discover');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await shot('mobile');
  await page.setViewportSize({ width: 1540, height: 1050 });
  for (const name of ['Folder preview', 'Tailscale', 'SSH', 'Cloudflare Tunnel']) {
    await open(name);
    if (name === 'Folder preview') {
      await page.locator('[name=cwd]').fill('/workspace/public');
      await page.locator('[name=port]').fill('9090');
      await shot('settings');
    }
    if (name === 'SSH') {
      const type = Buffer.from('ssh-ed25519'),
        blob = Buffer.concat([
          Buffer.from([0, 0, 0, type.length]),
          type,
          Buffer.from([0, 0, 0, 32]),
          Buffer.alloc(32, 11),
        ]);
      await page.locator('#svc-keys').fill('ssh-ed25519 ' + blob.toString('base64') + ' test client');
    }
    if (name === 'Cloudflare Tunnel') {
      const box = await page.locator('.tc-service-editor').boundingBox();
      assert.ok(Math.abs(box.x * 2 + box.width - page.viewportSize().width) < 2);
      assert.ok(box.height < page.viewportSize().height * 0.75);
      await page.locator('#svc-token').fill('x'.repeat(100));
    }
    await btn('Review changes').click();
    await btn(name === 'Folder preview' ? 'Add and enable' : 'Install and enable').click();
    await btn(name).waitFor();
    console.log('installed', name);
    await tab('Discover');
    assert.equal(await page.locator('article').filter({ hasText: name }).count(), 0);
  }
  await open('Mailpit');
  await page.locator('[data-key=tool-install]').click();
  await page.locator('[name=version]').waitFor();
  await shot('mailpit-settings');
  await page.locator('[name=smtp]').fill('8025');
  await btn('Review changes').click();
  await page.getByRole('alert').filter({ hasText: 'different port' }).waitFor();
  await page.locator('[name=smtp]').fill('2525');
  await btn('Review changes').click();
  await btn('Add and enable').click();
  await btn('Mailpit').waitFor();
  await page.waitForTimeout(4700);
  assert.ok(Math.abs((await search.boundingBox()).x - searchX) < 2);
  await shot('installed');
  await tab('Discover');
  for (const name of ['Mailpit', 'Tailscale', 'Cloudflare Tunnel', 'SSH', 'Folder preview'])
    assert.equal(await page.locator('article').filter({ hasText: name }).count(), 0);
  await tab('Installed');
  await btn('Mailpit').click();
  await page.locator('[data-service-inspect=edit]').click();
  await page.locator('[name=smtp]').waitFor();
  assert.equal(await page.locator('[name=smtp]').inputValue(), '2525');
  await page.keyboard.press('Escape');
  await page.route('**/services/inventory', route => route.fulfill({
    json: { tools: [{ tool: 'mailpit', version: '9.9.9' }] },
  }), { times: 1 });
  await btn('Mailpit').click();
  await page.locator('[data-service-inspect=edit]').click();
  const version = page.locator('select[name=version]');
  assert.equal(await version.inputValue(), '');
  assert.equal(await version.evaluate(select => select.validity.valueMissing), true);
  await version.selectOption('9.9.9');
  assert.equal(await version.evaluate(select => select.checkValidity()), true);
  await page.keyboard.press('Escape');
  await btn('Folder preview').click();
  await page.locator('[data-service-inspect=edit]').click();
  assert.equal(await page.locator('[name=port]').inputValue(), '9090');
  await page.keyboard.press('Escape');
  // A contributor's plugin has no hardcoded name, flags or port fields in Setup.
  const extra = {
    schema: 1,
    id: 'example',
    tool: 'example',
    name: 'Event dashboard',
    description: 'Inspect local events.',
    adapter: 'service',
    ports: {
      port: { flag: '--bind', label: 'Dashboard', protocol: 'http', default: 18080 },
      events: { flag: '--events', label: 'Event stream', protocol: 'tcp', default: 18081 },
    },
  };
  await page.route('**/system-plugins', async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, plugins: [...data.plugins, extra] } });
  });
  await page.reload();
  await tab('Discover');
  await open(extra.name);
  await page.locator('[data-key=tool-install]').click();
  await page.locator('[name=events]').fill('19000');
  const plan = page.waitForRequest((req) => req.url().endsWith('/services/plan'));
  await btn('Review changes').click();
  const { configuration } = (await plan).postDataJSON();
  assert.equal(configuration.executable, extra.tool);
  assert.deepEqual(configuration.argv, ['--bind', '127.0.0.1:18080', '--events', '127.0.0.1:19000']);
  await btn('Add and enable').click();
  await btn(extra.name).waitFor();
  assert.deepEqual(errors, []);
  console.log('All five starters and a contributor-defined service passed');
} catch (e) {
  console.log((await page.locator('body').innerText()).slice(-1000));
  throw e;
} finally {
  await browser.close();
  await preview.close();
}
