// Setup speaks T3 Code's language. T3 keeps the choice in its client settings
// (localStorage, shared with this same-origin page), so changing it in either
// place changes both: T3 applies another document's write live, and this page
// reloads into the new language. The server draws the first paint in the
// language named by a cookie and inlines that one catalog before these scripts.
//
// Source text is English and doubles as the catalog key:
//   t('Save')                          plain text, escaped by Kit's html``
//   t('Saved {name}', { name })        {placeholders} filled from vars
//   tc('verb', 'Close')                a context when one English text has two meanings
//   tn(count, '{count} file', '{count} files')   plural forms; {count} is formatted
//   th('Read the {link}.', { link: html`<a>…</a>` })   parts for html``: text stays
//                                      escaped, vars may be Kit markup
//   tm('Storage')                      marks text for extraction, translated later with t(value)
// Every first argument is a literal so scripts/setup-i18n.mjs can extract it.
const T3I18n = (() => {
  'use strict';
  const DEFAULT = 'en';
  const SYSTEM = 'system';
  const LOCALES = Object.freeze(['en', 'de', 'es', 'fr', 'ja', 'ko', 'pl', 'pt-BR', 'ru', 'sv', 'zh']);
  // Shown in their own language so anyone can find theirs from any UI language.
  const NAMES = Object.freeze({
    en: 'English', de: 'Deutsch', es: 'Español', fr: 'Français', ja: '日本語', ko: '한국어',
    pl: 'Polski', 'pt-BR': 'Português (Brasil)', ru: 'Русский', sv: 'Svenska', zh: '中文（简体）',
  });
  const SETTINGS_KEY = 't3code:client-settings:v1';
  // T3's i18n library records the active catalog here; Setup keeps its own too,
  // because T3 writes a session cookie that a browser restart clears.
  const T3_COOKIE = 'generaltranslation.locale';
  const COOKIE = 't3-setup-locale';
  const RELOAD_KEY = 't3-setup-locale-reload';
  const CONTEXT = '\u0004';

  // T3's matching (client-runtime/locales.ts): our zh is Simplified, so
  // Traditional tags only match an exact locale.
  const TRADITIONAL = /^zh-(hant|tw|hk|mo)\b/;
  const match = (tag) => {
    const normalized = String(tag).trim().toLowerCase().replaceAll('_', '-');
    const language = normalized.split('-')[0];
    const base = normalized.split(/-[0-9a-z](?=-|$)/)[0];
    const exact = LOCALES.find((locale) => { const candidate = locale.toLowerCase(); return candidate === normalized || candidate === base; });
    if (exact || TRADITIONAL.test(normalized)) return exact;
    return LOCALES.find((locale) => locale.toLowerCase() === language);
  };
  /** A saved language ("system", a locale, or anything else) to the catalog and formatting locales. */
  const resolve = (language, systemLocales = []) => {
    if (LOCALES.includes(language)) {
      // English over a regional English system keeps that region's formats, as T3 does.
      const first = String(systemLocales[0] ?? '');
      return { locale: language, formatting: language === DEFAULT && /^en(?:-|$)/i.test(first) ? first.replaceAll('_', '-') : language };
    }
    for (const tag of systemLocales) {
      const found = match(tag);
      if (found) return { locale: found, formatting: String(tag).trim().replaceAll('_', '-') };
    }
    return { locale: DEFAULT, formatting: DEFAULT };
  };

  // The page inlines window.__T3_I18N__; the server's sandboxes set the same
  // global. Storage, cookies and events exist only in a real page.
  const boot = typeof globalThis === 'object' ? globalThis.__T3_I18N__ : null;
  const host = typeof window === 'object' && window && typeof window.addEventListener === 'function' && window.document ? window : null;
  const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const pseudo = Boolean(boot && boot.pseudo === true);
  const active = {
    locale: boot && (LOCALES.includes(boot.locale) || pseudo) ? boot.locale : DEFAULT,
    catalog: boot && record(boot.catalog) ? boot.catalog : {},
    formatting: DEFAULT,
  };
  // Formats follow the language until the page knows the system's region (below).
  active.formatting = pseudo ? DEFAULT : active.locale;
  const formattingLocale = () => {
    try { return Intl.getCanonicalLocales(active.formatting)[0] || DEFAULT; } catch { return DEFAULT; }
  };

  // ------------------------------------------------------------ messages --
  const fill = (text, vars) => vars ? text.replace(/\{(\w+)\}/g, (all, name) => Object.hasOwn(vars, name) && vars[name] !== undefined && vars[name] !== null ? String(vars[name]) : all) : text;
  const lookup = (key, fallback) => typeof active.catalog[key] === 'string' ? active.catalog[key] : fallback;
  const t = (text, vars) => fill(lookup(text, text), vars);
  const tc = (context, text, vars) => fill(lookup(context + CONTEXT + text, text), vars);
  const tm = (text) => text;
  const pluralRules = new Map();
  const category = (count) => {
    try {
      let rules = pluralRules.get(active.locale);
      if (!rules) pluralRules.set(active.locale, rules = new Intl.PluralRules(pseudo ? DEFAULT : active.locale));
      return rules.select(count);
    } catch { return count === 1 ? 'one' : 'other'; }
  };
  const tn = (count, one, other, vars) => {
    const entry = active.catalog[other];
    const forms = record(entry) ? entry : { one, other };
    const form = forms[category(count)] ?? forms.other ?? other;
    return fill(form, { ...vars, count: number(count) });
  };
  const th = (text, vars) => {
    const source = lookup(text, text);
    const parts = [];
    let last = 0;
    source.replace(/\{(\w+)\}/g, (all, name, at) => {
      parts.push(source.slice(last, at), vars && Object.hasOwn(vars, name) ? vars[name] : all);
      last = at + all.length;
      return all;
    });
    parts.push(source.slice(last));
    return parts;
  };
  /** Translates a message that arrived at runtime, when the catalog knows it; otherwise unchanged. */
  const known = (text) => typeof text === 'string' ? lookup(text, text) : text;

  // ---------------------------------------------------------- formatting --
  const formatters = new Map();
  const cached = (kind, options, make) => {
    const key = kind + JSON.stringify(options || {}) + formattingLocale();
    let value = formatters.get(key);
    if (!value) formatters.set(key, value = make(formattingLocale(), options));
    return value;
  };
  const number = (value, options) => {
    try { return cached('n', options, (locale, o) => new Intl.NumberFormat(locale, o)).format(value); } catch { return String(value); }
  };
  const dateTime = (value, options) => {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    try { return cached('d', options, (locale, o) => new Intl.DateTimeFormat(locale, o)).format(date); } catch { return date.toISOString(); }
  };
  const relative = (amount, unit, options = { numeric: 'auto' }) => {
    try { return cached('r', options, (locale, o) => new Intl.RelativeTimeFormat(locale, o)).format(amount, unit); } catch { return `${amount} ${unit}`; }
  };
  const list = (items, options = { type: 'conjunction' }) => {
    try { return cached('l', options, (locale, o) => new Intl.ListFormat(locale, o)).format(items.map(String)); } catch { return items.join(', '); }
  };

  // ------------------------------------------------------------- setting --
  const storage = () => { try { return host ? host.localStorage : null; } catch { return null; } };
  const readSettings = () => {
    try { const value = JSON.parse(storage()?.getItem(SETTINGS_KEY) || 'null'); return record(value) ? value : null; } catch { return null; }
  };
  /** The saved language: "system", a locale, or T3's default when nothing is saved. */
  const language = () => {
    const value = readSettings()?.language;
    return typeof value === 'string' && value ? value : DEFAULT;
  };
  const systemLocales = () => {
    try { return [...(host?.navigator?.languages || [])]; } catch { return []; }
  };
  const desired = () => resolve(language(), systemLocales());
  if (host) active.formatting = active.locale === desired().locale ? desired().formatting : active.locale;

  const writeCookies = (locale) => {
    if (!host) return;
    try {
      const secure = host.location.protocol === 'https:' ? ';secure' : '';
      host.document.cookie = `${COOKIE}=${encodeURIComponent(locale)};path=/;max-age=31536000;samesite=lax${secure}`;
      host.document.cookie = `${T3_COOKIE}=${encodeURIComponent(locale)};path=/`;
    } catch { /* cookies blocked: the page still follows the setting after each load */ }
  };

  // A dialog keeps its text until it closes, so a typed form is never lost to
  // a language change made elsewhere. The page reloads once the layers clear.
  let pending = false;
  const busy = () => Boolean(host?.document.querySelector('#layers > *, .tc-sheet[open], dialog[open]'));
  const reload = (locale) => {
    let tried = null;
    try { tried = JSON.parse(host.sessionStorage.getItem(RELOAD_KEY) || 'null'); } catch { /* no session storage */ }
    // The server did not honour the cookie last time (blocked, or a proxy
    // dropped it): stay in this language rather than reload in a loop.
    if (tried && tried.locale === locale && Date.now() - tried.at < 15_000) return false;
    try { host.sessionStorage.setItem(RELOAD_KEY, JSON.stringify({ locale, at: Date.now() })); } catch { /* best effort */ }
    host.location.reload();
    return true;
  };
  const sync = () => {
    if (!host || pseudo) return false;
    const want = desired();
    if (want.locale === active.locale) {
      if (want.formatting !== active.formatting) { active.formatting = want.formatting; formatters.clear(); }
      return false;
    }
    writeCookies(want.locale);
    if (busy()) {
      if (!pending) {
        pending = true;
        const layers = host.document.getElementById('layers');
        const retry = () => { if (busy()) return; observer?.disconnect(); host.removeEventListener('focusin', retry); pending = false; sync(); };
        const observer = layers && typeof MutationObserver === 'function' ? new MutationObserver(retry) : null;
        observer?.observe(layers, { childList: true });
        host.addEventListener('focusin', retry);
      }
      return true;
    }
    return reload(want.locale);
  };

  /** Saves the language in T3's settings (T3 follows it live) and shows Setup in it. */
  const setLanguage = (value) => {
    if (value !== SYSTEM && !LOCALES.includes(value)) throw new Error('Unsupported language: ' + value);
    const store = storage();
    if (!store) return false;
    // Keep every other T3 setting; T3 fills defaults for anything missing.
    store.setItem(SETTINGS_KEY, JSON.stringify({ ...(readSettings() || {}), language: value }));
    try { host.sessionStorage.removeItem(RELOAD_KEY); } catch { /* best effort */ }
    return sync();
  };

  if (host && !pseudo) {
    host.addEventListener('storage', (event) => { if (event.key === SETTINGS_KEY || event.key === null) sync(); });
    host.addEventListener('languagechange', sync);
    // The first paint used the server's cookie. If the setting says otherwise
    // (another browser profile, a cleared cookie), correct it once.
    sync();
  }

  return Object.freeze({
    DEFAULT, SYSTEM, LOCALES, NAMES, SETTINGS_KEY, COOKIE, T3_COOKIE,
    resolve, match, language, setLanguage, sync,
    get locale() { return active.locale; },
    get formattingLocale() { return formattingLocale(); },
    get pseudo() { return pseudo; },
    t, tc, tn, th, tm, known, number, dateTime, relative, list,
  });
})();
const { t, tc, tn, th, tm } = T3I18n;
