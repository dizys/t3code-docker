// The server half of Setup's translations: which language a request wants, and
// the same message functions the page uses (client/i18n.js run in a sandbox),
// so the shell the server draws and the page scripts always agree.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { cookieValue } from "./request-auth.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const SOURCE = read("client/i18n.js");

const english = vm.runInContext(`${SOURCE};T3I18n`, vm.createContext({}), { filename: "client/i18n.js" });
export const LOCALES = english.LOCALES;
export const DEFAULT_LOCALE = english.DEFAULT;
export const NAMES = english.NAMES;

/** A locale's catalog. English is the source text, so its catalog is empty. */
const catalogs = new Map();
export const catalog = (locale) => {
  if (locale === DEFAULT_LOCALE) return {};
  if (!LOCALES.includes(locale)) throw new Error(`Unsupported locale ${locale}`);
  if (!catalogs.has(locale)) {
    let entries = {};
    try { entries = JSON.parse(read(`i18n/${locale}.json`)); } catch (error) { if (error.code !== "ENOENT") throw error; }
    catalogs.set(locale, Object.freeze(entries));
  }
  return catalogs.get(locale);
};

// Audits only: every message wrapped in markers, so any English left on a
// page is text that was never passed through the message functions.
export const PSEUDO_LOCALE = "qps";
const accents = { a: "á", e: "é", i: "í", o: "ó", u: "ú", A: "Á", E: "É", I: "Í", O: "Ó", U: "Ú", c: "ç", n: "ñ", y: "ý" };
const pseudoText = (text) => "⟦" + text.split(/(\{\w+\})/).map((part, i) => i % 2 ? part : part.replace(/[aeiouAEIOUcny]/g, (c) => accents[c])).join("") + "⟧";
let pseudoCatalog = null;
const pseudo = () => {
  if (!pseudoCatalog) {
    const source = JSON.parse(read("i18n/en.json"));
    pseudoCatalog = Object.fromEntries(Object.entries(source).map(([key, value]) => [key, typeof value === "string"
      ? pseudoText(value) : Object.fromEntries(Object.entries(value).map(([form, text]) => [form, pseudoText(text)]))]));
  }
  return pseudoCatalog;
};
export const pseudoEnabled = () => process.env.T3_SETUP_PSEUDO_LOCALE === "1";

/**
 * The locale for a page request. T3's own cookie wins: T3 rewrites it whenever
 * its language changes. Setup's cookie covers the time after a browser restart
 * clears T3's session cookie. The page corrects either one against the saved
 * setting after it loads.
 */
export const requestLocale = (req) => {
  const header = req.headers.cookie;
  for (const name of [english.T3_COOKIE, english.COOKIE]) {
    const value = cookieValue(header, name);
    if (value === PSEUDO_LOCALE && pseudoEnabled()) return PSEUDO_LOCALE;
    if (LOCALES.includes(value)) return value;
  }
  return DEFAULT_LOCALE;
};

/** What the page inlines before its scripts: the active language and its catalog. */
export const bootData = (locale) => locale === PSEUDO_LOCALE
  ? { locale, catalog: pseudo(), pseudo: true }
  : { locale, catalog: catalog(locale) };

/** Globals for a sandbox that runs page scripts in one language. */
export const i18nGlobals = (locale = DEFAULT_LOCALE) => ({ __T3_I18N__: bootData(locale) });

const translators = new Map();
/** The page's message functions for one locale, for text the server draws. */
export const translator = (locale = DEFAULT_LOCALE) => {
  if (!translators.has(locale)) {
    translators.set(locale, vm.runInContext(`${SOURCE};T3I18n`, vm.createContext(i18nGlobals(locale)), { filename: "client/i18n.js" }));
  }
  return translators.get(locale);
};

/** Inline-safe JSON: catalogs are text, but never let one close the script element. */
export const scriptJson = (value) => JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
