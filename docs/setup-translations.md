# Setup translations

Setup speaks the language T3 Code is set to. It supports the same languages as
T3 Code: English, Deutsch, Español, Français, 日本語, 한국어, Polski,
Português (Brasil), Русский, Svenska and 中文（简体）.

## How the language is chosen and kept in sync

T3 Code saves its language in this browser's client settings
(`localStorage["t3code:client-settings:v1"].language`): a language code,
`"system"`, or nothing, which means English. Setup is served from the same
origin, so it reads and writes that same setting:

- **Changing it in T3 Code** (Settings → General → Language) writes the setting.
  Setup, open in T3's Settings or in another tab, gets a `storage` event and
  reloads in the new language. A Setup dialog that is open waits until it closes.
- **Changing it in Setup** (Server → This console → Language, or More →
  Appearance on a phone) writes the same setting, keeping every other T3
  setting. T3 Code gets a `storage` event and switches live, and Setup reloads.
- **System default** follows the browser's languages, matched the way T3 Code
  matches them (Traditional Chinese does not fall back to Simplified).

The server draws the first paint in the right language from a cookie: T3 Code's
own `generaltranslation.locale`, or Setup's `t3-setup-locale`, which outlives a
browser restart. After loading, the page checks the cookie against the setting
and corrects it with one reload if they disagree. The bridge that adds Setup to
T3 Code's Settings asks `/hello?locale=` in T3's current language, so the Setup
entry, its pages and its palette rows follow T3 without a reload.

## Writing text in Setup

Every word a person can read or hear goes through the message functions in
`docker/setup/client/i18n.js`: visible text, `aria-label`, `title`,
`placeholder`, `alt`, toasts, dialog text, palette rows, status lines and
client-side error messages. English is the source text and the catalog key.

| Function | Use |
| --- | --- |
| `t('Save changes')` | Plain text. The result is a string; Kit's `html` escapes it. |
| `t('Saved {name}', { name })` | Placeholders in braces, filled from the second argument. |
| `tn(count, '{count} file', '{count} files')` | Plurals. `{count}` is formatted for the language. Other placeholders work too. |
| `th('Read the {guide} first.', { guide: html`<a href="…">${t('guide')}</a>` })` | A sentence with markup inside. Returns parts for `html`: the text stays escaped, the vars are inserted as given. |
| `tc('verb', 'Close')` | A context, when one English text has two meanings. |
| `tm('Storage')` | Marks text that is translated later with `t(value)`, for tables built before display. |
| `T3I18n.number(n)`, `.dateTime(date, options)`, `.relative(-3, 'hour')`, `.list(['a', 'b'])` | Numbers, dates, relative times and lists in the language's own format. |

Rules:

1. **The first argument is a literal.** `scripts/setup-i18n.mjs` extracts the
   messages from the source, so `t(variable)` only works for text marked with
   `tm()` elsewhere.
2. **Whole sentences, never pieces.** Write `t('Install {tool}', { tool: name })`,
   not `'Install ' + name`. Word order differs between languages, so a
   translator must see the whole sentence. The same goes for joining clauses
   with `' · '`, `', '` or `' and '`: give each complete message to `t()`, and
   use `T3I18n.list()` for lists.
3. **Plurals use `tn()`.** Every form is a full message with `{count}`. Do not
   pluralise by adding `s`; Polish and Russian have more than two forms.
4. **Names stay as placeholders.** Product, agent and tool names, commands,
   paths, environment variables, versions, hostnames, user data and anything
   from the API go in as `{placeholders}`, never inside the message.
5. **Identifiers are not text.** Do not translate values compared in code,
   used as keys, classes, data attributes, routes, storage keys or API fields.
   If code compares displayed text, compare an id instead.
6. **English stays byte-identical.** The English result of every call must be
   exactly the text it replaces, so tests, audits and screenshots in English
   keep passing. When a refactor would change English wording, keep the old
   wording.
7. **Text from the server is shown as it came.** Error and detail messages in
   API responses are not wrapped. Text the client writes itself is.
8. **Don't shadow the functions.** A local variable named `t`, `tn`, `th`,
   `tc` or `tm` hides the function in its scope; name it something else.
9. **Give translators context.** A short or ambiguous message (`'Open'`,
   `'Free'`, `'Running'`) that could be read two ways gets `tc()` with a
   one-word context such as `'button'`, `'status'` or `'disk'`.

Tests that run a page script in their own `vm` context load the message
functions first: `withI18n(vm.createContext({...}))` from `tests/lib/i18n.mjs`.
`runClassic()` in `docker/setup/page.mjs` does this already.

## Catalogs

`docker/setup/i18n/en.json` lists every message and is generated:

```bash
node scripts/setup-i18n.mjs extract   # after changing any message
node scripts/setup-i18n.mjs check     # en.json current, catalogs well-formed
node scripts/setup-i18n.mjs check --strict   # also: every language complete
node scripts/setup-i18n.mjs missing de > /tmp/de-todo.json   # what German lacks
node scripts/setup-i18n.mjs merge de /tmp/de-done.json        # add translations
```

Each other language has `docker/setup/i18n/<code>.json` with the same keys. A
plural's value lists that language's plural forms (`one`, `few`, `many`,
`other`, as `Intl.PluralRules` names them). A translation keeps every
placeholder of its source and adds no markup. Missing messages show in English.

Use T3 Code's own words for shared terms (Settings, Threads, Projects, Provider,
Model and so on), so Setup and T3 read as one product. T3's catalogs are in its
source at `apps/web/src/i18n/translations/`.

## Checking a page

```bash
node scripts/setup-i18n-audit.mjs --route files        # desktop
node scripts/setup-i18n-audit.mjs --route files --phone
```

The audit opens the fixture console in a pseudo-language whose messages read
`⟦Líké thís⟧` and lists visible text and accessible names without the marks.
Text the fixture API sent is listed apart as data. Dialogs and menus are not
opened automatically: open them in `scripts/console-preview.mjs` with the
cookie `generaltranslation.locale=qps` and `T3_SETUP_PSEUDO_LOCALE=1` set, or
add them to the audit.
