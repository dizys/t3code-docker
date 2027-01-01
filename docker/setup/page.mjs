// The setup console's one HTML document.
//
// Everything the browser runs is inlined into this single response: the design
// system's stylesheets, the page composition, and the client scripts. The page
// makes no other request for code or fonts, because it is often opened over a
// tunnel from a phone, and because a reverse proxy routing only a prefix here
// should not have to know about asset paths.
//
// Every asset is read verbatim from its own file once, at startup, never
// embedded in a template literal: a template literal eats backslashes on the
// way out (`/\s+/` once reached the browser as `/s+/`). The smoke test holds
// each inlined script byte-for-byte to its file.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { DEFAULT_LOCALE, bootData, i18nGlobals, scriptJson, translator } from "./i18n.mjs";

// Order matters: tokens, then components, then the page's own composition.
export const STYLES = ["design/tokens.css", "design/components.css", "console.css"];

// Classic scripts that share one global scope, run in this order. base.js
// resolves where the API lives; ui.js is the design system's behaviour layer
// (window.T3C); routes.js the table of pages (window.T3Routes); model.js the
// console's pure view model (window.T3Model); kit.js the DOM layer (overlays,
// toasts, keyboard); app.js the console itself.
export const CONSOLE_SCRIPTS = [
  "client/base.js",
  "client/i18n.js",
  "design/ui.js",
  "client/appearance.js",
  "client/routes.js",
  "client/model.js",
  "client/kit.js",
  "client/code-text.js",
  "client/code-editor.js",
  "client/access-state.js",
  "client/service-model.js",
  "client/service-editor.js",
  "client/system-plugins.js",
  "client/services.js",
  "client/storage-review.js",
  "client/storage-preferences.js",
  "client/storage-unreadable.js",
  "client/storage-artifacts.js",
  "client/storage.js",
  "client/skill-model.js",
  "client/skill-inspector.js",
  "client/skill-import.js",
  "client/skill-diff.js",
  "client/skill-update.js",
  "client/skill-hooks.js",
  "client/skills.js",
  "client/plugins.js",
  "client/mcp-command.js",
  "client/mcp-model.js",
  "client/mcp-inspector.js",
  "client/mcp-editor.js",
  "client/mcp.js",
  "client/gateway-model.js",
  "client/gateway-editor.js",
  "client/gateway-inspector.js",
  "client/gateways.js",
  "client/credential-model.js",
  "client/credential-inspector.js",
  "client/credential-editor.js",
  "client/credential-dialogs.js",
  "client/credentials.js",
  "client/files-model.js",
  "client/files-editor.js",
  "client/files-dialogs.js",
  "client/files-transfers.js",
  "client/files-archives.js",
  "client/files-space.js",
  "client/files.js",
  "app.js",
];
export const UNLOCK_SCRIPTS = ["client/base.js", "client/i18n.js", "design/ui.js", "client/appearance.js", "client/unlock.js"];

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

/**
 * Run classic scripts (no DOM) in one fresh context and return the globals
 * they define: the server reads the console's own route table and view model
 * this way, so the shell it draws and the counts it reports are the page's.
 */
export const runClassic = (paths, names, locale = DEFAULT_LOCALE) => {
  const context = vm.createContext({ URL, ...i18nGlobals(locale) });
  // Every page script may call the message functions, so they always come first.
  for (const path of paths.includes("client/i18n.js") ? paths : ["client/i18n.js", ...paths]) vm.runInContext(read(path), context, { filename: path });
  return Object.fromEntries(names.map((name) => [name, vm.runInContext(name, context)]));
};

// The route table in each language the server draws, built on first use.
const routeTables = new Map();
const routesFor = (locale) => {
  if (!routeTables.has(locale)) routeTables.set(locale, runClassic(["client/routes.js"], ["T3Routes"], locale).T3Routes);
  return routeTables.get(locale);
};

/**
 * Message functions for markup the server writes. t() escapes the whole
 * message; th() escapes the message text but inserts its vars, which are
 * markup written here, as they are.
 */
const messages = (locale) => {
  const T = translator(locale);
  // Every attribute here is double-quoted, so an apostrophe stays as written.
  const escape = (value) => String(value ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  return {
    t: (text, vars) => escape(T.t(text, vars)),
    th: (text, vars) => T.th(text, vars).map((part, i) => (i % 2 ? String(part) : escape(part))).join(""),
  };
};

/**
 * Read every asset once. Throws at startup if one could not be inlined safely,
 * rather than shipping a page whose script ends early.
 */
export function loadAssets() {
  // The native client uses Inter Variable. Inline its Latin subset too, keeping
  // the console's single-response delivery and system/CJK fallback fonts.
  const inter = readFileSync(new URL("design/fonts/inter-latin-variable.woff2", import.meta.url)).toString("base64");
  const font = `@font-face{font-family:"Inter Variable";font-style:normal;font-weight:100 900;font-display:swap;src:url(data:font/woff2;base64,${inter}) format("woff2");unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD;}`;
  const css = [font, ...STYLES.map((path) => `/* ${path} */\n${read(path)}`)].join("\n");
  if (/<\/style/i.test(css)) throw new Error("a stylesheet contains </style and cannot be inlined");
  const script = (path) => {
    const code = read(path);
    if (/<\/script/i.test(code)) throw new Error(`${path} contains </script and cannot be inlined`);
    return { path, code };
  };
  return {
    css,
    console: CONSOLE_SCRIPTS.map(script),
    unlock: UNLOCK_SCRIPTS.map(script),
  };
}

export const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Resolve the theme before first paint. Left to the client scripts, the page
// flashes light for as long as it takes them to parse, which on a phone over a
// tunnel is long enough to see. Inside T3 Code the theme is T3's, passed in the
// address (?theme=dark) and kept current by message, never saved here.
const BOOT = `(function(){var r=document.documentElement;try{var m=localStorage.getItem("t3-console-theme")||"system";`
  + `if(r.hasAttribute("data-embed")){var q=new URLSearchParams(location.search),t=q.get("theme");m=t==="dark"||t==="light"?t:"system";if(q.get("host")==="tab"){r.dataset.host="tab";r.dataset.hostLayout=q.get("layout")==="wide"?"wide":"compact";}}`
  + `var d=m==="system"?(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"):m;`
  + `r.setAttribute("data-theme",d);r.setAttribute("data-theme-mode",m);}catch(e){r.setAttribute("data-theme","light");}})();`;
// Touch density lives on .tc-root, which is <body>, so it is set first thing
// inside it rather than from <head>; kit.js keeps it current on resize.
const DENSITY = `try{var c=matchMedia(document.documentElement.dataset.host==="tab"?"(max-width: 639.98px)":"(max-width: 1023.98px)").matches;document.documentElement.toggleAttribute("data-compact",c);if(c)document.body.setAttribute("data-density","touch");}catch(e){}`;

// The console's app icon, as the favicon: the handoff's t3-mark.svg.
const FAVICON = `data:image/svg+xml,${encodeURIComponent(read("design/favicon.svg").trim())}`;

/**
 * The Content-Security-Policy for one response. Scripts run only with this
 * response's nonce; styles are inline by construction (components set hues
 * through style attributes); images are data: URIs and inline SVG; the only
 * network the page itself uses is its own API.
 */
export const contentSecurityPolicy = (nonce) => [
  "default-src 'none'",
  `script-src 'nonce-${nonce}'`,
  "style-src 'unsafe-inline'",
  "font-src data:",
  "img-src data: blob:",
  "frame-src blob:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  // T3 Code's settings open the console in a frame; only this origin may.
  "frame-ancestors 'self'",
].join("; ");

const head = ({ nonce, css, mount, embed, host, layout, locale }) => `<!doctype html>
<html lang="${escapeHtml(locale === "qps" ? "en" : locale)}"${embed ? ' data-embed="t3"' : ""}${embed && host === 'tab' ? ` data-host="tab" data-host-layout="${layout === 'wide' ? 'wide' : 'compact'}"` : ""}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<title>${messages(locale).t("T3 Code setup")}</title>
<link rel="icon" href="${FAVICON}">
<script nonce="${nonce}">${BOOT}</script>
<style>${css}</style>
<script nonce="${nonce}">window.__T3_SETUP_BASE__ = ${JSON.stringify(mount)};window.__T3_I18N__ = ${scriptJson(bootData(locale))};</script>
</head>`;

const scriptParts = (list, nonce) =>
  list.flatMap(({ path, code }, i) => [`${i ? "\n" : ""}<script nonce="${nonce}" data-src="${path}">`, code, "</script>"]);

const skeleton = (rows) => `<div class="tc-group" aria-hidden="true">${
  Array.from({ length: rows }, (_, i) =>
    `<div class="tc-skel-row"><span class="tc-skel tc-skel--tile"></span><span class="tc-skel" style="width:${[38, 52, 30, 44][i % 4]}%"></span></div>`).join("")
}</div>`;

// Inside T3 Code the console is a dialog over the app: it closes rather than
// linking to T3, opens in a tab of its own on request, and leaves the theme to T3.
const closeButton = ({ t }) => `<button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm tc-embed-close" type="button" data-cmd="embed.close" aria-label="${t("Close")}" title="${t("Close (Esc)")}"><i data-icon="x"></i></button>`;
const backButton = ({ t }) => `<button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" data-cmd="embed.back" aria-label="${t("Back to Settings")}" title="${t("Back to Settings")}"><i data-icon="chevron-left"></i></button>`;
const tabHeaders = (locale, unlock = false) => {
  const msg = messages(locale), { t } = msg, ROUTES = routesFor(locale), CLOSE = closeButton(msg), overview = ROUTES.page("overview").title;
  return `
    <header class="tc-topbar tc-console-topbar">
      <nav aria-label="${t("Breadcrumb")}"><ol class="tc-crumbs"><li><button class="tc-crumb-link" type="button" data-cmd="embed.back">${t("Settings")}</button></li><li>${unlock ? t("Setup") : `<a href="#overview">${t("Setup")}</a>`}</li>${unlock ? '' : `<li aria-current="page"><span id="current-page">${escapeHtml(overview)}</span></li>`}</ol></nav>
      <span class="tc-spacer"></span>
      ${unlock ? '' : `<a class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" id="page-guide" href="${ROUTES.docUrl('setup-page.md')}" target="_blank" rel="noopener" aria-label="${t("{page} guide", { page: overview })}"><i data-icon="info"></i></a>`}${CLOSE}
    </header>
    <header class="tc-pagebar">
      ${backButton(msg)}${unlock ? `<strong class="tc-unlock-page-title">${t("Setup")}</strong>` : `<button class="tc-pageswitch" id="setup-pages" type="button" data-cmd="embed.pages" aria-label="${t("Setup, {page}. Choose a page", { page: overview })}" aria-haspopup="menu" aria-expanded="false"><span class="tc-pageswitch-pre">${t("Setup")}</span><span class="tc-pageswitch-sep" aria-hidden="true">/</span><span class="tc-pageswitch-cur" id="current-page-compact">${escapeHtml(overview)}</span><i data-icon="chevrons-up-down" class="tc-pageswitch-chev"></i><span class="tc-pageswitch-dot" id="page-attention" aria-hidden="true" hidden></span></button>`}
      <span class="tc-spacer"></span>${CLOSE}
    </header>`;
};

/**
 * "G A": a page's two-key shortcut, as its sidebar tooltip says it. Not
 * aria-keyshortcuts, which lists alternatives and has no way to say "then".
 */
const shortcut = (page) => (page.key ? `G ${page.key.toUpperCase()}` : "");

const navItem = (page, t) => `<a class="tc-nav-item" href="#${page.route}" data-nav="${page.route}"${page.key ? ` title="${t("{page} · {shortcut}", { page: page.title, shortcut: shortcut(page) })}"` : ""}><i data-icon="${page.icon}"></i><span class="tc-nav-text">${escapeHtml(page.title)}</span><span class="tc-nav-badge" id="nav-${page.route}" hidden></span></a>`;

/** The sidebar's pages in their groups; a group without a label draws no heading. */
const sidebarNav = (ROUTES, t) => ROUTES.grouped().filter((group) => group.pages.length).map((group) =>
  `<div class="tc-nav-group"${group.label ? ` role="group" aria-labelledby="nav-group-${group.id}"` : ""}>${group.label ? `<div class="tc-nav-label" id="nav-group-${group.id}">${escapeHtml(group.label)}</div>` : ""}${group.pages.map((page) => navItem(page, t)).join("")}</div>`).join("");

/**
 * The console once unlocked: the shell, with every page awaiting its first
 * status. `embed` is the variant T3 Code's settings open in a dialog.
 */
function consoleShell({ assets, nonce, mount, embed = false, host, layout, locale = DEFAULT_LOCALE }) {
  const tab = embed && host === 'tab';
  const msg = messages(locale), { t } = msg, ROUTES = routesFor(locale), CLOSE = closeButton(msg);
  const overview = ROUTES.page("overview").title;
  const tabs = ROUTES.TABS.map((tab) =>
    `<a class="tc-tab" href="#${tab.route}" data-nav="${tab.route}"><span class="tc-tab-ico"><i data-icon="${tab.icon}"></i><span class="tc-tab-badge" id="tab-${tab.route}" hidden></span></span>${escapeHtml(tab.title)}</a>`).join("");
  const pages = [...ROUTES.PAGES, ...(tab ? [] : [ROUTES.page("more")])].map((page) =>
    `<section class="tc-page${["instructions", "mcp", "gateways"].includes(page.route) ? " tc-page--wide" : ""}" id="page-${page.route}" data-route="${page.route}" aria-label="${escapeHtml(page.title)}" hidden>${skeleton(page.route === "more" ? 2 : 3)}</section>`).join("\n");
  const foot = embed
    ? `<a class="tc-nav-item" id="open-tab" href="${escapeHtml(mount)}/" target="_blank" rel="noopener" data-open-tab><i data-icon="external-link"></i>${t("Open in a new tab")}</a>`
    : `<a class="tc-nav-item" id="open-t3" href="/" target="_blank" rel="noopener" data-open-t3><i data-icon="external-link"></i>${t("Open T3 Code")}</a>
        <button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--sm" type="button" id="theme-toggle" data-cmd="theme.cycle" aria-label="${t("Switch theme")}"><i data-icon="monitor"></i></button>`;
  return `${head({ nonce, css: assets.css, mount, embed, host, layout, locale })}
<body class="tc-root">
<script nonce="${nonce}">${DENSITY}</script>
<div class="tc-app" id="app">
${tab ? '' : `  <nav class="tc-sidebar" aria-label="${t("Console")}">
    <div class="tc-brand"><span class="tc-wordmark" aria-label="T3 Code"><span>Code</span></span><span class="tc-badge tc-badge--outline tc-badge--sm">${t("Setup")}</span></div>
    <button class="tc-search" type="button" data-cmd="palette" aria-keyshortcuts="Meta+K Control+K"><i data-icon="search"></i>${t("Search")}<span class="tc-kbd" data-mod-key>⌘K</span></button>
    <div class="tc-nav">${sidebarNav(ROUTES, t)}</div>
    <div class="tc-sidebar-foot">
      <div class="tc-server" id="server-card"><div class="tc-server-row"><span class="tc-skel tc-skel--line"></span></div></div>
      <div class="tc-sidebar-row">
        ${foot}
      </div>
    </div>
  </nav>`}
  <main class="tc-main" id="main" tabindex="-1">
${tab ? tabHeaders(locale) : `    <header class="tc-topbar tc-console-topbar">
      <nav aria-label="${t("Breadcrumb")}"><ol class="tc-crumbs"><li><a href="#overview">${t("Setup")}</a></li><li id="current-page" aria-current="page">${escapeHtml(overview)}</li></ol></nav>
      <span class="tc-spacer"></span>
      <a class="tc-btn tc-btn--ghost tc-btn--icon" id="page-guide" href="${ROUTES.docUrl('setup-page.md')}" target="_blank" rel="noopener" aria-label="${t("{page} guide", { page: overview })}"><i data-icon="info"></i></a>
${embed ? `      <div class="tc-embed-corner">${CLOSE}</div>` : ""}
    </header>
    <header class="tc-phonebar">
      <span class="tc-wordmark" aria-label="T3 Code"><span>Code</span></span><span class="tc-badge tc-badge--outline tc-badge--sm">${t("Setup")}</span>
      <span class="tc-spacer"></span>
      <span class="tc-phone-status" id="phone-status"></span>
      <button class="tc-btn tc-btn--ghost tc-btn--icon" type="button" data-cmd="palette" aria-label="${t("Search")}"><i data-icon="search"></i></button>${embed ? CLOSE.replace(" tc-btn--sm", "") : ""}
    </header>`}
${pages}
  </main>
${tab ? '' : `  <nav class="tc-tabbar" aria-label="${t("Console")}">${tabs}</nav>`}
</div>
<div id="layers"></div>
<div class="tc-toaster" id="toaster" role="region" aria-label="${t("Notifications")}" aria-live="polite"></div>
`;
}

const endConsole = "\n</body></html>";

export function renderConsole(options) {
  return consoleShell(options) + scriptParts(options.assets.console, options.nonce).join("") + endConsole;
}

export function renderConsoleBytes(options) {
  // Keep the large static scripts separate until they reach the encoder's UTF-8 input buffer.
  const parts = [consoleShell(options), ...scriptParts(options.assets.console, options.nonce), endConsole];
  const html = Buffer.alloc(parts.reduce((size, part) => size + Buffer.byteLength(part), 0));
  let offset = 0;
  for (const part of parts) offset += html.write(part, offset);
  return html;
}

/**
 * The standalone unlock page. The form posts `key` to `{mount}/login` and works
 * without JavaScript; unlock.js only keeps the user on the page to show a wrong
 * key in place, and reveals the key on request.
 */
export function renderUnlock({ assets, nonce, mount, host, hostname, layout, publicUrl, error, embed = false, locale = DEFAULT_LOCALE }) {
  const msg = messages(locale), { t, th } = msg, CLOSE = closeButton(msg);
  const tab = embed && host === 'tab';
  hostname ??= tab ? '' : host;
  // Inside T3 Code there is no T3 Code to open: the dialog closes instead.
  const t3Url = embed ? "" : publicUrl || (mount ? "/" : "");
  const invalid = error ? ' aria-invalid="true" aria-describedby="key-error"' : "";
  return `${head({ nonce, css: assets.css, mount, embed, host, layout, locale })}
<body class="tc-root">
<script nonce="${nonce}">${DENSITY}</script>
${tab ? tabHeaders(locale, true) + '\n' : ''}<main class="tc-standalone">
  <div class="tc-standalone-card">
    <div class="tc-masthead"><div class="tc-masthead-in"><span class="tc-eyebrow">${t("T3 Code · Setup")}</span>${embed && !tab ? CLOSE : ""}</div></div>
    <div class="tc-standalone-body">
      ${hostname ? `<span class="tc-eyebrow">${escapeHtml(hostname)}</span>` : ""}
      <h1 class="tc-standalone-title">${t("Unlock the console")}</h1>
      <p class="tc-standalone-desc">${th("Pair devices, sign agents in and publish ports on this server. Enter the setup key: the one you set as {variable}, or the one this server generated on its first start.", { variable: "<code>T3_SETUP_KEY</code>" })}</p>

      <form class="tc-unlock-form" method="POST" action="${escapeHtml(mount)}/login" id="loginform" novalidate>${embed ? `
        <input type="hidden" name="embed" value="t3">${tab ? `\n        <input type="hidden" name="host" value="tab"><input type="hidden" name="layout" value="${layout === 'wide' ? 'wide' : 'compact'}">` : ''}` : ""}
        <div class="tc-field">
          <label class="tc-label" for="key">${t("Setup key")}</label>
          <div class="tc-inputwrap">
            <input class="tc-input tc-input--mono tc-input--lg" id="key" name="key" type="password" placeholder="${t("Paste the setup key")}"
              autocomplete="current-password" autocapitalize="off" spellcheck="false" required autofocus${invalid}>
            <button class="tc-btn tc-btn--ghost tc-btn--icon tc-btn--xs tc-reveal" type="button" id="reveal" aria-label="${t("Show the setup key")}" aria-pressed="false" hidden><i data-icon="eye"></i></button>
          </div>
          <p class="tc-hint tc-hint--err" id="key-error" role="alert"${error ? "" : " hidden"}>${t("That key was not accepted. Keys are case-sensitive; paste it rather than typing it.")}</p>
        </div>
        <div class="tc-unlock-actions">
          <button class="tc-btn tc-btn--primary tc-btn--lg" type="submit" id="unlock">${t("Unlock")}</button>
          ${t3Url ? `<a class="tc-btn tc-btn--lg" href="${escapeHtml(t3Url)}" rel="noopener">${t("Open T3 Code")}</a>` : ""}
        </div>
      </form>
      <div class="tc-note">${th("Left {variable} empty? Read the generated key with:", { variable: "<code>T3_SETUP_KEY</code>" })}<br><code>docker compose exec t3code sh -c 'cat "\${T3CODE_HOME:-/home/t3/.t3}/setup-key"'</code><br>${th("Already connected? In a paired T3 Code browser, open Settings → Setup → Server → This console to show the key. Or read {file} in the container (default: {default}). To replace a lost key, set {variable} in the container's settings and recreate it with the same volume.", { file: "<code>$T3CODE_HOME/setup-key</code>", default: "<code>/home/t3/.t3/setup-key</code>", variable: "<code>T3_SETUP_KEY</code>" })}</div>
    </div>
  </div>
</main>
${scriptParts(assets.unlock, nonce).join("")}
</body></html>`;
}
