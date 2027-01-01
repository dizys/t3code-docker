import { createRequire } from 'node:module';
import { startConsolePreview } from './lib/console-preview.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');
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
    if (name === 'Cloudflare Tunnel') await page.locator('#svc-token').fill('x'.repeat(100));
    await btn('Review changes').click();
    await btn(name === 'Folder preview' ? 'Add and enable' : 'Install and enable').click();
    await btn(name).waitFor();
    console.log('installed', name);
    await tab('Discover');
    assert.equal(await page.locator('article').filter({ hasText: name }).count(), 0);
  }
  for (const name of ['Just', 'Watchexec', 'Lazygit']) {
    await open(name);
    await page.locator('[data-key=tool-install]').click();
    await page.locator('.tc-system-plugin-extras .tc-row-name').filter({ hasText: name }).waitFor();
    await tab('Discover');
    assert.equal(await page.locator('article').filter({ hasText: name }).count(), 0);
    console.log('installed', name);
  }
  await open('Mailpit');
  await page.locator('[role=dialog] [data-cmd="package.add"]').click();
  await page.locator('[data-key=tool-install]').click();
  await page.locator('[name=version]').waitFor();
  await shot('mailpit-settings');
  await btn('Review changes').click();
  await btn('Add and enable').click();
  await btn('Mailpit').waitFor();
  await page.waitForTimeout(4700);
  await shot('installed');
  await tab('Discover');
  for (const name of [
    'Mailpit',
    'Tailscale',
    'Cloudflare Tunnel',
    'SSH',
    'Just',
    'Watchexec',
    'Lazygit',
    'Folder preview',
  ])
    assert.equal(await page.locator('article').filter({ hasText: name }).count(), 0);
  await tab('Installed');
  await btn('Folder preview').click();
  await page.locator('[data-service-inspect=edit]').click();
  assert.equal(await page.locator('[name=port]').inputValue(), '9090');
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, []);
  console.log('All eight starter installs passed');
} catch (e) {
  console.log((await page.locator('body').innerText()).slice(-1000));
  throw e;
} finally {
  await browser.close();
  await preview.close();
}
