#!/usr/bin/env node
// Setup's message catalogs.
//
//   node scripts/setup-i18n.mjs extract          rewrite docker/setup/i18n/en.json from the source
//   node scripts/setup-i18n.mjs check [--strict] fail on stale English or malformed catalogs;
//                                                --strict also fails on untranslated messages
//   node scripts/setup-i18n.mjs missing <locale> print the English entries <locale> lacks, as JSON
//   node scripts/setup-i18n.mjs merge <locale> <file.json>  add translated entries to <locale>
//
// Messages are the literal first arguments of t(), th(), tm(), tc(context, …)
// and tn(count, one, other) in the console's scripts (client/i18n.js explains
// each). The English catalog maps every message to itself; a plural maps its
// "other" text to { one, other }. Other catalogs hold the same keys.
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SETUP = path.join(ROOT, 'docker/setup');
const CATALOGS = path.join(SETUP, 'i18n');
const CONTEXT = '\u0004';
const PLACEHOLDER = /\{(\w+)\}/g;

/** The files whose messages Setup shows. client/i18n.js only documents the calls. */
export const sourceFiles = () => [
  'page.mjs', 'server.mjs', 'app.js',
  ...readdirSync(path.join(SETUP, 'client')).filter((name) => name.endsWith('.js') && name !== 'i18n.js').sort().map((name) => 'client/' + name),
];

// ------------------------------------------------------------------ parse --
// A call's arguments are read with a small scanner rather than a JavaScript
// parser: it skips strings, templates, comments and nested brackets, which is
// all an argument list needs. Messages must be plain literals; a template
// literal counts only without ${} substitutions.
const readLiteral = (code, at) => {
  const quote = code[at];
  if (!["'", '"', '`'].includes(quote)) return null;
  let out = '';
  for (let i = at + 1; i < code.length; i++) {
    const c = code[i];
    if (c === '\\') {
      const next = code[++i];
      const simple = { n: '\n', t: '\t', r: '\r', '0': '\0', b: '\b', f: '\f', v: '\v' };
      if (next === 'u') {
        if (code[i + 1] === '{') { const end = code.indexOf('}', i); out += String.fromCodePoint(parseInt(code.slice(i + 2, end), 16)); i = end; }
        else { out += String.fromCharCode(parseInt(code.slice(i + 1, i + 5), 16)); i += 4; }
      } else if (next === 'x') { out += String.fromCharCode(parseInt(code.slice(i + 1, i + 3), 16)); i += 2; }
      else if (next === '\n') { /* line continuation */ }
      else out += simple[next] ?? next;
      continue;
    }
    if (quote === '`' && c === '$' && code[i + 1] === '{') return { dynamic: true, end: i };
    if (c === quote) return { value: out, end: i + 1 };
    if (c === '\n' && quote !== '`') return null;
    out += c;
  }
  return null;
};

/** Index just past one argument expression starting at `at`, or -1. */
const skipArgument = (code, at) => {
  let depth = 0;
  for (let i = at; i < code.length; i++) {
    const c = code[i];
    if (["'", '"', '`'].includes(c)) {
      if (c === '`') { // templates may nest expressions
        let j = i + 1, nest = 0;
        for (; j < code.length; j++) {
          if (code[j] === '\\') { j++; continue; }
          if (code[j] === '$' && code[j + 1] === '{') { nest++; j++; continue; }
          if (code[j] === '}' && nest) { nest--; continue; }
          if (code[j] === '`' && !nest) break;
        }
        i = j; continue;
      }
      const literal = readLiteral(code, i);
      if (!literal) return -1;
      i = literal.end - 1; continue;
    }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) { if (depth === 0) return i; depth--; }
    else if (c === ',' && depth === 0) return i;
  }
  return -1;
};

/**
 * The code with comments blanked out (newlines kept, so line numbers hold).
 * Strings, templates and regular expression literals are left alone, since a
 * comment marker inside one is text.
 */
export const stripComments = (code) => {
  const out = code.split('');
  const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; };
  let previous = ''; // last significant character, to tell a regex from division
  const stack = []; // open template literals awaiting their closing brace depth
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '/' && code[i + 1] === '/') { const end = code.indexOf('\n', i); blank(i, end < 0 ? code.length : end); i = (end < 0 ? code.length : end) - 1; continue; }
    if (c === '/' && code[i + 1] === '*') { const end = code.indexOf('*/', i + 2); blank(i, end < 0 ? code.length : end + 2); i = (end < 0 ? code.length : end + 2) - 1; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1;
      for (; j < code.length && code[j] !== c && code[j] !== '\n'; j++) if (code[j] === '\\') j++;
      i = j; previous = c; continue;
    }
    if (c === '`' || (c === '}' && stack.length && stack[stack.length - 1] === depth)) {
      if (c === '}') stack.pop();
      let j = i + 1;
      for (; j < code.length; j++) {
        if (code[j] === '\\') { j++; continue; }
        if (code[j] === '`') break;
        if (code[j] === '$' && code[j + 1] === '{') { stack.push(depth); j++; break; }
      }
      i = j; previous = '`'; continue;
    }
    if (c === '/' && (previous === '' || '(,=:[!&|?{};+-*%<>~^'.includes(previous) || /\b(return|typeof|case|in|of|void|delete|new|throw)$/.test(code.slice(Math.max(0, i - 8), i).trimEnd()))) {
      let j = i + 1, inClass = false;
      for (; j < code.length && code[j] !== '\n'; j++) {
        if (code[j] === '\\') { j++; continue; }
        if (code[j] === '[') inClass = true;
        else if (code[j] === ']') inClass = false;
        else if (code[j] === '/' && !inClass) break;
      }
      i = j; previous = '/'; continue;
    }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    if (!/\s/.test(c)) previous = c;
  }
  return out.join('');
};

const skipSpace = (code, at) => { while (/\s/.test(code[at] ?? '')) at++; return at; };
const lineOf = (code, at) => code.slice(0, at).split('\n').length;

/** Every message call in one file: { kind, key, entry, file, line } or a problem. */
export const extractFile = (file, source) => {
  const code = stripComments(source);
  const found = [];
  const problems = [];
  const call = /(?<![\w$.'"`])(t|th|tm|tc|tn)\(/g;
  for (let match; (match = call.exec(code));) {
    const kind = match[1];
    const line = lineOf(code, match.index);
    let at = skipSpace(code, call.lastIndex);
    const args = [];
    const want = kind === 'tc' ? 2 : kind === 'tn' ? 3 : 1;
    for (let n = 0; n < want; n++) {
      if (kind === 'tn' && n === 0) { // the count is any expression
        const end = skipArgument(code, at);
        if (end < 0 || code[end] !== ',') { problems.push(`${file}:${line} tn() needs (count, one, other)`); break; }
        at = skipSpace(code, end + 1); continue;
      }
      const literal = readLiteral(code, at);
      // A template with substitutions is a sentence built in code, never a marked value.
      if (literal && literal.dynamic) { args.push('dynamic'); break; }
      if (!literal) { args.push(null); break; }
      args.push(literal.value);
      at = skipSpace(code, literal.end);
      if (n < want - 1) { if (code[at] !== ',') { args.push(null); break; } at = skipSpace(code, at + 1); }
    }
    if (args.includes('dynamic')) { problems.push(`${file}:${line} ${kind}() must name its message as a plain string literal, with {placeholders} instead of \${}`); continue; }
    const literals = args.filter((value) => typeof value === 'string');
    const needed = kind === 'tc' ? 2 : kind === 'tn' ? 2 : 1;
    if (literals.length < needed || args.includes(null)) {
      // t(value) translates a message marked elsewhere with tm(); every other
      // call must name its message literally.
      if (kind === 't' && args[0] === null && want === 1) continue;
      problems.push(`${file}:${line} ${kind}() must name its message as a plain string literal`);
      continue;
    }
    if (literals.some((value) => !value.trim())) { problems.push(`${file}:${line} ${kind}() has an empty message`); continue; }
    if (kind === 'tc') found.push({ kind, key: literals[0] + CONTEXT + literals[1], entry: literals[1], file, line });
    else if (kind === 'tn') found.push({ kind, key: literals[1], entry: { one: literals[0], other: literals[1] }, file, line });
    else found.push({ kind, key: literals[0], entry: literals[0], file, line });
  }
  return { found, problems };
};

/** The English catalog the source implies, and any problems finding it. */
export const extract = () => {
  const entries = new Map();
  const problems = [];
  for (const file of sourceFiles()) {
    const result = extractFile(file, readFileSync(path.join(SETUP, file), 'utf8'));
    problems.push(...result.problems);
    for (const item of result.found) {
      const previous = entries.get(item.key);
      if (previous && JSON.stringify(previous.entry) !== JSON.stringify(item.entry)) {
        problems.push(`${item.file}:${item.line} "${item.key}" is both a plural and a plain message (also ${previous.file}:${previous.line}); give one a context with tc()`);
        continue;
      }
      if (!previous) entries.set(item.key, item);
    }
  }
  const catalog = Object.fromEntries([...entries.keys()].sort().map((key) => [key, entries.get(key).entry]));
  return { catalog, problems, sites: entries };
};

// ------------------------------------------------------------------ check --
const placeholders = (text) => new Set([...String(text).matchAll(PLACEHOLDER)].map((m) => m[1]));
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
const pluralCategories = (locale) => new Intl.PluralRules(locale).resolvedOptions().pluralCategories;

/** Problems with one translated catalog against the English one. */
export const checkCatalog = (locale, translated, english, { strict = false } = {}) => {
  const errors = [];
  const missing = [];
  const categories = pluralCategories(locale);
  for (const [key, source] of Object.entries(english)) {
    if (!Object.hasOwn(translated, key)) { missing.push(key); continue; }
    const value = translated[key];
    const label = `${locale}: "${key.replace(CONTEXT, ' | ')}"`;
    if (typeof source === 'string') {
      if (typeof value !== 'string' || !value.trim()) { errors.push(`${label} needs a non-empty string`); continue; }
      if (!sameSet(placeholders(value), placeholders(source))) errors.push(`${label} must keep exactly the placeholders ${[...placeholders(source)].map((p) => `{${p}}`).join(' ') || '(none)'}`);
      if (/[<>]/.test(value) && !/[<>]/.test(source)) errors.push(`${label} adds markup; messages are text`);
    } else {
      if (!value || typeof value !== 'object' || Array.isArray(value)) { errors.push(`${label} needs plural forms ${categories.join(', ')}`); continue; }
      const forms = Object.keys(value);
      if (!sameSet(new Set(forms), new Set(categories))) errors.push(`${label} needs exactly the plural forms ${categories.join(', ')}; has ${forms.join(', ')}`);
      const allowed = new Set([...placeholders(source.one), ...placeholders(source.other), 'count']);
      for (const [form, text] of Object.entries(value)) {
        if (typeof text !== 'string' || !text.trim()) { errors.push(`${label} plural ${form} is empty`); continue; }
        for (const name of placeholders(text)) if (!allowed.has(name)) errors.push(`${label} plural ${form} uses unknown {${name}}`);
      }
      const needed = [...placeholders(source.other)].filter((name) => name !== 'count');
      for (const [form, text] of Object.entries(value)) for (const name of needed) if (typeof text === 'string' && !placeholders(text).has(name)) errors.push(`${label} plural ${form} drops {${name}}`);
    }
  }
  for (const key of Object.keys(translated)) if (!Object.hasOwn(english, key)) errors.push(`${locale}: "${key.replace(CONTEXT, ' | ')}" is no longer in the source; remove it`);
  if (strict && missing.length) errors.push(`${locale}: ${missing.length} messages are not translated yet (node scripts/setup-i18n.mjs missing ${locale})`);
  return { errors, missing };
};

const readCatalog = (locale) => {
  try { return JSON.parse(readFileSync(path.join(CATALOGS, locale + '.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
};
const writeCatalog = (locale, catalog) => {
  const sorted = Object.fromEntries(Object.keys(catalog).sort().map((key) => [key, catalog[key]]));
  writeFileSync(path.join(CATALOGS, locale + '.json'), JSON.stringify(sorted, null, 2) + '\n');
};
export const locales = () => {
  const source = readFileSync(path.join(SETUP, 'client/i18n.js'), 'utf8');
  return JSON.parse(source.match(/const LOCALES = Object\.freeze\((\[[^\]]+\])\)/)[1].replaceAll("'", '"'));
};

// -------------------------------------------------------------------- CLI --
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const fail = (lines) => { console.error(lines.join('\n')); process.exit(1); };
  if (command === 'extract') {
    const { catalog, problems } = extract();
    if (problems.length) fail(problems);
    writeCatalog('en', catalog);
    console.log(`en.json: ${Object.keys(catalog).length} messages`);
  } else if (command === 'check') {
    const strict = rest.includes('--strict');
    const { catalog, problems } = extract();
    const errors = [...problems];
    if (JSON.stringify(catalog) !== JSON.stringify(readCatalog('en'))) errors.push('en.json is out of date: run node scripts/setup-i18n.mjs extract');
    const summary = [];
    for (const locale of locales().filter((locale) => locale !== 'en')) {
      const result = checkCatalog(locale, readCatalog(locale), catalog, { strict });
      errors.push(...result.errors);
      summary.push(`${locale} ${Object.keys(catalog).length - result.missing.length}/${Object.keys(catalog).length}`);
    }
    console.log(summary.join('  '));
    if (errors.length) fail(errors);
  } else if (command === 'missing') {
    const [locale] = rest;
    if (!locales().includes(locale) || locale === 'en') fail([`Unknown locale ${locale}`]);
    const english = readCatalog('en'), translated = readCatalog(locale);
    console.log(JSON.stringify(Object.fromEntries(Object.entries(english).filter(([key]) => !Object.hasOwn(translated, key))), null, 2));
  } else if (command === 'merge') {
    const [locale, file] = rest;
    if (!locales().includes(locale) || locale === 'en') fail([`Unknown locale ${locale}`]);
    const english = readCatalog('en');
    const incoming = JSON.parse(readFileSync(file, 'utf8'));
    const merged = { ...readCatalog(locale) };
    const unknown = Object.keys(incoming).filter((key) => !Object.hasOwn(english, key));
    if (unknown.length) fail(unknown.map((key) => `${locale}: "${key}" is not an English message`));
    Object.assign(merged, incoming);
    const { errors } = checkCatalog(locale, Object.fromEntries(Object.keys(incoming).map((key) => [key, merged[key]])), Object.fromEntries(Object.keys(incoming).map((key) => [key, english[key]])));
    if (errors.length) fail(errors);
    writeCatalog(locale, merged);
    console.log(`${locale}.json: ${Object.keys(merged).length}/${Object.keys(english).length}`);
  } else {
    fail(['Usage: node scripts/setup-i18n.mjs extract | check [--strict] | missing <locale> | merge <locale> <file.json>']);
  }
}
