// Setup follows T3 Code's language: the same list, the same matching, the
// same saved setting. These hold the message functions, the catalogs and the
// server's choice of language to that contract.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { withI18n } from './lib/i18n.mjs';
import { checkCatalog, extract, extractFile, locales, stripComments } from '../scripts/setup-i18n.mjs';
import { LOCALES, NAMES, catalog, requestLocale, translator, scriptJson, bootData } from '../docker/setup/i18n.mjs';
import { loadAssets, renderConsole, renderUnlock } from '../docker/setup/page.mjs';

const runtime = (boot) => vm.runInContext('T3I18n', withI18n(vm.createContext(boot ? { __T3_I18N__: boot } : {})), {});
const withCatalog = (locale, entries) => {
  const context = vm.createContext({ __T3_I18N__: { locale, catalog: entries } });
  vm.runInContext(readFileSync(new URL('../docker/setup/client/i18n.js', import.meta.url), 'utf8'), context);
  return vm.runInContext('T3I18n', context);
};

test('the languages are T3 Code’s, named in their own language', () => {
  assert.deepEqual([...LOCALES], ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pl', 'pt-BR', 'ru', 'sv', 'zh']);
  assert.equal(NAMES.zh, '中文（简体）');
  assert.equal(NAMES['pt-BR'], 'Português (Brasil)');
  assert.deepEqual(locales(), [...LOCALES], 'the catalog tool reads the same list');
});

test('a saved language resolves the way T3 Code resolves it', () => {
  const I = runtime();
  assert.equal(I.resolve('de', ['en-US']).locale, 'de');
  assert.equal(I.resolve('system', ['de-AT', 'en']).locale, 'de');
  assert.equal(I.resolve('system', ['de-AT']).formatting, 'de-AT', 'regional formats are kept');
  assert.equal(I.resolve('system', ['pt-PT']).locale, 'en', 'T3 matches its pt-BR catalog only for pt-BR itself');
  assert.equal(I.resolve('system', ['pt-BR']).locale, 'pt-BR');
  assert.equal(I.resolve('system', ['zh-CN']).locale, 'zh');
  assert.equal(I.resolve('system', ['zh-Hans-CN']).locale, 'zh');
  assert.equal(I.resolve('system', ['zh-TW', 'fr']).locale, 'fr', 'Traditional Chinese never falls back to Simplified');
  assert.equal(I.resolve('system', ['nl', 'ja-JP']).locale, 'ja');
  assert.equal(I.resolve('system', ['nl']).locale, 'en');
  assert.equal(I.resolve('xx', ['es-MX']).locale, 'es', 'an unknown saved value follows the system, as T3 does');
  assert.equal(I.resolve('en', ['en-GB']).formatting, 'en-GB', 'English over a regional English system keeps its formats');
  assert.equal(I.resolve('en', ['fr']).formatting, 'en');
});

test('messages fill placeholders, choose plural forms and fall back to English', () => {
  const I = withCatalog('ru', {
    'Saved {name}': 'Сохранено: {name}',
    '{count} files': { one: '{count} файл', few: '{count} файла', many: '{count} файлов', other: '{count} файла' },
    'verb\u0004Close': 'Закрыть',
    'Read the {guide} first.': 'Сначала прочтите {guide}.',
  });
  assert.equal(I.t('Saved {name}', { name: 'a.txt' }), 'Сохранено: a.txt');
  assert.equal(I.t('Not translated {x}', { x: 1 }), 'Not translated 1');
  assert.equal(I.t('Keeps {missing}'), 'Keeps {missing}');
  assert.equal(I.tn(1, '{count} file', '{count} files'), '1 файл');
  assert.equal(I.tn(3, '{count} file', '{count} files'), '3 файла');
  assert.equal(I.tn(5, '{count} file', '{count} files'), '5 файлов');
  assert.equal(I.tn(21, '{count} file', '{count} files'), '21 файл');
  assert.equal(I.tc('verb', 'Close'), 'Закрыть');
  assert.equal(I.tc('noun', 'Close'), 'Close');
  assert.deepEqual([...I.th('Read the {guide} first.', { guide: { markup: true } })], ['Сначала прочтите ', { markup: true }, '.']);
  assert.equal(I.tm('Storage'), 'Storage');
  const en = runtime();
  assert.equal(en.tn(1, '{count} file', '{count} files'), '1 file');
  assert.equal(en.tn(2, '{count} file', '{count} files'), '2 files');
  assert.equal(en.tn(1200, '{count} file', '{count} files'), '1,200 files', 'counts are formatted');
  assert.equal(en.list(['a', 'b', 'c']), 'a, b, and c');
  assert.equal(withCatalog('de', {}).number(1234.5), '1.234,5');
});

test('extraction reads literal messages and skips comments', () => {
  const source = `
    // t('in a comment') is documentation
    const a = t('Plain');
    const b = t("Double {x}", { x });
    const c = tn(items.length, '{count} item', '{count} items');
    const d = tc('verb', 'Close');
    const e = th(\`Template {y}\`, { y });
    const f = t(marked);
    const g = '/* not a comment */' + t('After a string');
    const h = /t\\('in a regex'\\)/.test(x);
  `;
  const { found, problems } = extractFile('x.js', source);
  assert.deepEqual(problems, []);
  assert.deepEqual(found.map((item) => item.key), ['Plain', 'Double {x}', '{count} items', 'verb\u0004Close', 'Template {y}', 'After a string']);
  assert.deepEqual(found[2].entry, { one: '{count} item', other: '{count} items' });
  assert.match(extractFile('y.js', 'th(name)').problems[0], /plain string literal/);
  assert.match(extractFile('z.js', 't(`Hello ${name}`)').problems[0], /plain string literal/);
  assert.equal(stripComments('a /* b */ c // d\ne').split('\n').length, 2, 'line numbers are kept');
});

test('the English catalog is current and every catalog is well formed', () => {
  const { catalog: english, problems } = extract();
  assert.deepEqual(problems, []);
  assert.deepEqual(JSON.parse(readFileSync(new URL('../docker/setup/i18n/en.json', import.meta.url), 'utf8')), english,
    'run node scripts/setup-i18n.mjs extract');
  for (const locale of LOCALES.filter((locale) => locale !== 'en')) {
    assert.deepEqual(checkCatalog(locale, catalog(locale), english).errors, [], locale);
  }
});

test('catalog checks catch lost placeholders, markup and wrong plural forms', () => {
  const english = { 'Saved {name}': 'Saved {name}', '{count} files': { one: '{count} file', other: '{count} files' }, Plain: 'Plain' };
  const { errors, missing } = checkCatalog('ru', {
    'Saved {name}': 'Сохранено',
    '{count} files': { one: '{count} файл', other: '{count} файла' },
    Plain: '<b>Простой</b>',
    Stale: 'x',
  }, english);
  assert.deepEqual(missing, []);
  assert.ok(errors.some((e) => /placeholders \{name\}/.test(e)));
  assert.ok(errors.some((e) => /plural forms one, few, many, other/.test(e)));
  assert.ok(errors.some((e) => /adds markup/.test(e)));
  assert.ok(errors.some((e) => /no longer in the source/.test(e)));
  assert.match(checkCatalog('de', {}, english, { strict: true }).errors[0], /3 messages are not translated/);
});

test('a request’s language comes from T3’s cookie, then Setup’s, then English', () => {
  const req = (cookie) => ({ headers: { cookie } });
  assert.equal(requestLocale(req(undefined)), 'en');
  assert.equal(requestLocale(req('t3-setup-locale=fr')), 'fr');
  assert.equal(requestLocale(req('t3-setup-locale=fr; generaltranslation.locale=ja')), 'ja');
  assert.equal(requestLocale(req('generaltranslation.locale=xx; t3-setup-locale=ko')), 'ko', 'an unknown value is skipped');
  assert.equal(requestLocale(req('generaltranslation.locale=qps')), 'en', 'the audit language needs its switch');
});

test('the page inlines its language and catalog safely and draws the shell in it', () => {
  assert.equal(scriptJson({ a: '</script><script>' }), '{"a":"\\u003c/script>\\u003cscript>"}');
  const assets = loadAssets();
  const english = renderConsole({ assets, nonce: 'n', mount: '/__setup' });
  assert.match(english, /<html lang="en"/);
  assert.match(english, /window\.__T3_I18N__ = \{"locale":"en","catalog":\{\}\}/);
  for (const locale of LOCALES) {
    const html = renderConsole({ assets, nonce: 'n', mount: '/__setup', locale });
    assert.match(html, new RegExp(`<html lang="${locale}"`));
    assert.ok(html.includes(JSON.stringify(locale)), locale);
    const { t } = translator(locale);
    assert.ok(html.includes(`>${t('Search')}<`) || html.includes(`>${t('Search')}<span`), `${locale} search label`);
    const unlock = renderUnlock({ assets, nonce: 'n', mount: '/__setup', locale });
    assert.ok(unlock.includes(t('Unlock the console').replace(/&/g, '&amp;').replace(/'/g, '&#39;')), `${locale} unlock title`);
    assert.ok(unlock.includes('<code>T3_SETUP_KEY</code>'), 'markup in a message survives');
  }
  assert.deepEqual(bootData('qps').pseudo, true);
});

test('the bridge names T3’s language and accepts only well-formed labels', () => {
  // Loaded with no document, the bridge exports its pure helpers instead of starting.
  const context = vm.createContext({});
  vm.runInContext(readFileSync(new URL('../docker/t3-client/setup-bridge.js', import.meta.url), 'utf8'), context);
  const B = context.T3SetupBridge;
  assert.equal(B.t3Locale(null, ['de-DE']), 'en', 'nothing saved means English');
  assert.equal(B.t3Locale('{"language":"system"}', ['de-DE']), 'de');
  assert.equal(B.t3Locale('{"language":"system"}', ['zh-TW', 'ko']), 'ko');
  assert.equal(B.t3Locale('{"language":"pt-BR"}', []), 'pt-BR');
  assert.equal(B.t3Locale('not json', ['fr']), 'en');
  const labels = { setup: 'Einrichtung', entry: '', pages: 'Seiten', frame: 'Einrichtung', needsYou: '', settings: 'Einstellungen', back: 'Zurück' };
  assert.deepEqual({ ...B.readLabels(labels) }, labels);
  assert.equal(B.readLabels({ ...labels, setup: 1 }), null);
  assert.equal(B.readLabels({ ...labels, pages: 'x'.repeat(201) }), null);
  assert.deepEqual({ ...B.readLabels({ setup: 'S', entry: '', pages: 'P', frame: 'F', needsYou: '' }) }, { setup: 'S', entry: '', pages: 'P', frame: 'F', needsYou: '' }, 'labels added later are optional');
  assert.equal(B.readLabels({ ...labels, openTab: 3 }), null, 'an optional label is still checked');
  assert.equal(B.entryLabel(2, labels), 'Einrichtung');
  assert.equal(B.entryLabel(2, { ...labels, entry: 'Einrichtung, 2 Dinge' }), 'Einrichtung, 2 Dinge');
  assert.equal(B.entryLabel(2), 'Setup, 2 things need you');
});
