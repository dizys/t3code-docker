#!/usr/bin/env node
// Finds Setup text that never passes through the message functions.
//
//   node scripts/setup-i18n-audit.mjs [--route agents,files] [--phone] [--json] [--strict]
//
// Runs the fixture console (scripts/console-preview.mjs) in a pseudo-language
// whose every message reads ⟦Líké thís⟧, opens each page, and lists visible
// text and accessible names without those marks. Text the fixture API sent is
// data or a server message, shown as it came, and is listed apart: it is not
// a missed message. --strict exits non-zero on any missed message.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('playwright-core')); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : null; };
const only = option('--route')?.split(',').filter(Boolean) || null;
const phone = args.includes('--phone');
const asJson = args.includes('--json');
const strict = args.includes('--strict');

const freePort = () => new Promise((resolve) => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const port = await freePort();
const preview = spawn(process.execPath, [path.join(ROOT, 'scripts/console-preview.mjs'), '--port', String(port)], {
  cwd: ROOT, env: { ...process.env, T3_SETUP_PSEUDO_LOCALE: '1' }, stdio: ['ignore', 'pipe', 'inherit'],
});
// The preview never outlives the audit, however the audit ends.
const stopPreview = () => { try { preview.kill(); } catch { /* already gone */ } };
process.on('exit', stopPreview);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { stopPreview(); process.exit(130); });
process.on('uncaughtException', (error) => { console.error(error); stopPreview(); process.exit(1); });
process.on('unhandledRejection', (error) => { console.error(error); stopPreview(); process.exit(1); });
await new Promise((resolve, reject) => {
  preview.stdout.on('data', (chunk) => { if (String(chunk).includes('Fixture console')) resolve(); });
  preview.on('exit', (code) => reject(new Error('preview exited ' + code)));
});
const BASE = `http://127.0.0.1:${port}`;

// Names that are the same in every language.
const PROPER = new Set(['T3 Code', 'T3', 'T3 Connect', 'Claude', 'Claude Code', 'Codex', 'OpenCode', 'Gemini', 'Antigravity', 'Pi', 'Grok', 'Grok Build', 'Muse', 'Kiro', 'Cursor',
  'GitHub', 'GitLab', 'Forgejo', 'Gitea', 'Azure DevOps', 'Codeberg', 'Tailscale', 'Cloudflare', 'Cloudflare Tunnel', 'SSH', 'MCP', 'Docker', 'mise', 'Mise',
  'Go', 'Rust', 'Bun', 'Deno', 'uv', 'Node.js', 'Python', 'Chromium', 'Playwright MCP', 'Chrome DevTools MCP', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md',
  'English', 'Deutsch', 'Español', 'Français', '日本語', '한국어', 'Polski', 'Português (Brasil)', 'Русский', 'Svenska', '中文（简体）', 'Stable', 'Nightly',
  'Code', '⌘K', 'Ctrl K', 'OK', 'URL', 'API', 'HTTPS', 'JSON', 'TOML', 'YAML', 'CLI', 'CLIProxyAPI', 'LiteLLM', 'OpenRouter', 'TrustedRouter', 'MartLLM', 'OpenAI', 'Anthropic', 'Google']);

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
const context = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 }, isMobile: phone, hasTouch: phone });
await context.addCookies([{ name: 'generaltranslation.locale', value: 'qps', url: BASE }]);
const page = await context.newPage();
const apiText = new Set();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('response', async (response) => {
  if (!(response.headers()['content-type'] || '').includes('json')) return;
  try {
    const walk = (value) => {
      if (typeof value === 'string') { const text = value.trim(); if (text) { apiText.add(text); for (const line of text.split('\n')) if (line.trim()) apiText.add(line.trim()); } }
      else if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') Object.values(value).forEach(walk);
    };
    walk(await response.json());
  } catch { /* not JSON after all */ }
});

await page.goto(BASE + '/__setup/#overview');
// The page's globals are top-level consts, visible to page scripts but not as window properties.
await page.waitForFunction(() => typeof T3I18n === 'object' && typeof T3Routes === 'object', null, { timeout: 30_000 });
if (!(await page.evaluate(() => T3I18n.pseudo))) throw new Error('The preview did not serve the pseudo-language; is T3_SETUP_PSEUDO_LOCALE honoured?');
const hashes = await page.evaluate(() => [...T3Routes.PAGES.map((p) => p.route), 'more', ...T3Routes.DESTINATIONS.map((d) => d.hash)]);
const routes = only ? hashes.filter((hash) => only.some((name) => hash === name || hash.startsWith(name + '/'))) : hashes;

const collect = () => page.evaluate(() => {
  // Every pseudo message has its vowels accented, so text a th() placeholder
  // split from its brackets still reads as translated. English always has one.
  const marked = (text) => /[⟦⟧]/.test(text) || !/[aeiouAEIOU]/.test(text);
  const visible = (el) => { if (!el || !(el instanceof Element)) return false; const style = getComputedStyle(el); if (style.visibility === 'hidden' || style.display === 'none') return false; return el.getClientRects().length > 0; };
  const skip = (el) => el.closest('code, pre, kbd, samp, textarea, [translate="no"], .tc-mono, .cm-editor, svg, script, style, [aria-hidden="true"]');
  const found = [];
  const where = (el) => { const parts = []; for (let node = el; node && node !== document.body && parts.length < 4; node = node.parentElement) parts.unshift(node.id ? '#' + node.id : node.classList[0] ? '.' + node.classList[0] : node.tagName.toLowerCase()); return parts.join(' > '); };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    const text = node.textContent.replace(/\s+/g, ' ').trim();
    const el = node.parentElement;
    if (!text || !/\p{L}{2,}/u.test(text) || marked(text) || !visible(el) || skip(el)) continue;
    // A text part between two marked parts of the same element is a th() part.
    found.push({ kind: 'text', text, where: where(el) });
  }
  for (const el of document.querySelectorAll('[aria-label], [title], [placeholder], [alt]')) {
    if (!visible(el) || skip(el)) continue;
    for (const name of ['aria-label', 'title', 'placeholder', 'alt']) {
      const text = (el.getAttribute(name) || '').trim();
      if (text && /\p{L}{2,}/u.test(text) && !marked(text)) found.push({ kind: name, text, where: where(el) });
    }
  }
  return found;
});

const results = [];
for (const hash of routes) {
  await page.evaluate((h) => { location.hash = '#' + h; }, hash);
  await page.waitForTimeout(700);
  for (const item of await collect()) {
    const known = (text) => apiText.has(text) || PROPER.has(text);
    // Lists the page joins with Intl.ListFormat or " · ", and timestamps from
    // Intl.DateTimeFormat: the pseudo-language formats both as English, and a
    // real language gets its own separators and month names from Intl.
    const parts = item.text.split(/, and |, | and | · /).map((part) => part.trim()).filter(Boolean);
    const timestamp = /^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{2}:\d{2} [AP]M$/.test(item.text);
    // A command line: only command-like words, with a flag or a path among them.
    const words = item.text.split(/\s+/);
    const command = words.length > 1 && words.every((word) => /^[\w@./:+=-]+$/.test(word)) && words.some((word) => /^-|\//.test(word));
    const data = known(item.text) || timestamp || command || (parts.length > 1 && parts.every((part) => known(part) || /^[\w@./:+-]+$/.test(part)));
    // Mixed text: a marked message with data inserted reads ⟦…⟧ around it, so
    // unmarked text here is either data, a proper name, or a missed message.
    const identifier = /^[\w@./:+-]+$/.test(item.text) && /[\d./@:_-]/.test(item.text);
    results.push({ route: hash, ...item, data: data || identifier });
  }
}
await browser.close();
preview.kill();

const unique = (list) => { const seen = new Set(); return list.filter((item) => { const key = item.route + '\u0000' + item.kind + '\u0000' + item.text; if (seen.has(key)) return false; seen.add(key); return true; }); };
const missed = unique(results.filter((item) => !item.data));
const data = unique(results.filter((item) => item.data));
if (asJson) console.log(JSON.stringify({ missed, data, errors }, null, 2));
else {
  const byRoute = new Map();
  for (const item of missed) { if (!byRoute.has(item.route)) byRoute.set(item.route, []); byRoute.get(item.route).push(item); }
  for (const [route, items] of byRoute) {
    console.log(`\n#${route} (${items.length})`);
    for (const item of items) console.log(`  ${item.kind === 'text' ? '' : item.kind + ': '}${JSON.stringify(item.text.slice(0, 140))}  @ ${item.where}`);
  }
  console.log(`\n${missed.length} unmarked UI strings, ${data.length} API or proper-name strings shown as data, ${routes.length} routes${phone ? ' (phone)' : ''}${errors.length ? ', page errors: ' + errors.join(' | ') : ''}`);
}
if (errors.length || (strict && missed.length)) process.exit(1);
