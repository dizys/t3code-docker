#!/usr/bin/env node
/*
 * Geometry audit for the setup console.
 *
 * Screenshots prove a page renders; they do not prove it is *square*. A circle
 * whose glyph sits a pixel high, two buttons in a row that differ by half a
 * pixel, a step tracker that wraps and leaves a connector pointing at nothing -
 * all of that reads as "off" long before anyone can say why. This measures the
 * rendered page instead of looking at it, so those are findings rather than
 * opinions.
 *
 *   node scripts/ui-audit.js [url] [key]
 *
 * Every route is measured at every viewport, and so are the overlays a person
 * opens most: a row's menu (a bottom sheet on a phone), the uninstall dialog,
 * the command palette and the pairing ceremony. Then again embedded, as T3
 * Code's settings open the console in a dialog.
 *
 * Exits non-zero when it finds something.
 */
// Runs from a checkout with playwright installed, or inside the browser image,
// which already carries playwright-core and a chromium for the browser MCP.
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  ({ chromium } = require("playwright-core"));
}

const URL = process.argv[2] || "http://127.0.0.1:13775/";
const KEY = process.argv[3] || "k";
// A disposable paired session created by the smoke test. Only this explicit
// fixture is renamed; running the geometry audit alone never edits a device.
const DEVICE_ID = process.env.T3_UI_AUDIT_DEVICE_ID || "";
const DEVICE_LABEL = 'Work phone <not markup> & "desk"';
const DEVICE_LONG_LABEL = 'W'.repeat(64);
const REQUESTED_STATES = process.env.T3_UI_AUDIT_STATES?.split(',').map(name => name.trim()).filter(Boolean);
const CHROME = process.env.CHROME_PATH
  || (require("node:fs").existsSync("/usr/bin/chromium") ? "/usr/bin/chromium"
      : "/opt/pw-browsers/chromium-1194/chrome-linux/chrome");

// Viewports worth checking: the narrowest phone, the split point, and a desktop.
const VIEWPORTS = [[360, 800], [390, 844], [820, 1180], [1100, 1000], [1440, 900]];
// And the console as T3 Code's settings show it, in a dialog: on a phone, where
// the dialog fills the screen, and at the dialog's own size on a desktop.
const EMBEDDED = [[390, 844], [1198, 878]];
const embedded = (url) => { const u = new globalThis.URL(url); u.searchParams.set("embed", "t3"); return u.href; };
const TAB = process.env.T3_UI_AUDIT_TAB === '1';
const RUNS = TAB ? [480,639,640,704,1040].map(width=>{const url=new globalThis.URL(embedded(URL));url.searchParams.set('host','tab');url.searchParams.set('layout',width<640?'compact':'wide');return {url:url.href,viewport:[width,900],tag:' tab'};}) : [
  ...VIEWPORTS.map((viewport) => ({ url: URL, viewport, tag: "" })),
  ...EMBEDDED.map((viewport) => ({ url: embedded(URL), viewport, tag: " embedded" })),
];

const audit = () => {
  const findings = [];
  const add = (kind, detail, el) =>
    findings.push({ kind, detail, where: el ? path(el) : "" });

  const path = (el) => {
    const bits = [];
    for (let n = el; n && n.nodeType === 1 && bits.length < 4; n = n.parentElement) {
      const cls = (n.className || "").toString().trim().split(/\s+/).filter(Boolean);
      bits.unshift(n.id ? "#" + n.id : cls.length ? "." + cls[0] : n.tagName.toLowerCase());
    }
    return bits.join(" > ");
  };
  const box = (el) => el.getBoundingClientRect();
  const visible = (el) => {
    const r = box(el);
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  };

  // -- 1. content clipped by its own box -----------------------------------
  // The empty state's icon fans two cards out behind it (its wrapper's
  // pseudo-elements, drawn outside the box by design), which reads as overflow here.
  const DRAWN_OUTSIDE = ".tc-empty-media";
  for (const el of document.querySelectorAll("body *")) {
    if (!visible(el) || el.matches(DRAWN_OUTSIDE)) continue;
    // Native text controls scroll a long value inside their editing viewport.
    // scrollWidth measures that value, not content painted outside the field;
    // the surrounding layout and the field's actual box are still measured.
    if (el.matches("input, textarea")) continue;
    const style = getComputedStyle(el);
    if (style.overflowX !== "visible" && style.overflowX !== "clip") continue;
    if (el.scrollWidth - el.clientWidth > 1 && el.clientWidth > 0) {
      add("clipped", `scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}`, el);
    }
  }

  // -- 2. a wrapped row that still draws its connectors ---------------------
  // A separator only means something between two items on the same line.
  for (const row of document.querySelectorAll(".tc-steps, .tc-cluster, .tc-copyrow")) {
    if (!visible(row)) continue;
    const kids = [...row.children].filter(visible);
    if (kids.length < 2) continue;
    // Compare vertical centres, not tops: a 1px connector centred against an
    // 18px step has a different top while sitting on the same visual line.
    const rows = [];
    for (const k of kids) {
      const b = box(k), mid = b.top + b.height / 2;
      const line = rows.find((r) => Math.abs(r - mid) <= 4);
      if (line === undefined) rows.push(mid);
    }
    const lineOf = (el) => {
      const b = box(el), mid = b.top + b.height / 2;
      return rows.findIndex((r) => Math.abs(r - mid) <= 4);
    };
    const seps = kids.filter((k) => k.classList.contains("tc-step-line"));
    if (rows.length === 1) continue;
    for (const sep of seps) {
      const i = kids.indexOf(sep);
      const before = kids[i - 1], after = kids[i + 1];
      if (before && after && lineOf(before) !== lineOf(after)) {
        add("dangling-separator",
            "a connector spans a line break, so it points at nothing", sep);
      }
    }
    // Wrapping is only a defect while the connectors are still drawn. Below the
    // container-query threshold they are hidden and the steps wrap as a group,
    // which is the intended narrow layout rather than a broken wide one.
    if (row.classList.contains("tc-steps") && seps.some(visible)) {
      add("wrapped-tracker",
          `step tracker wrapped onto ${rows.length} lines with connectors still drawn`
          + ` at ${Math.round(box(row).width)}px`, row);
    }
  }

  // -- 3. glyphs that are not optically centred in a fixed box --------------
  for (const el of document.querySelectorAll(".tc-step-mark, .tc-check-mark, .tc-tile:not(.tc-tile--icon)")) {
    if (!visible(el)) continue;
    const node = [...el.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
    if (!node) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const ink = range.getBoundingClientRect();
    const b = box(el);
    if (!ink.width || !ink.height) continue;
    const dx = (ink.left + ink.width / 2) - (b.left + b.width / 2);
    const dy = (ink.top + ink.height / 2) - (b.top + b.height / 2);
    if (Math.abs(dx) > 0.75 || Math.abs(dy) > 0.75) {
      add("off-centre",
          `"${node.textContent.trim()}" sits ${dx.toFixed(2)}px x / ${dy.toFixed(2)}px y off centre`,
          el);
    }
  }

  // -- 4. siblings that should match but do not ----------------------------
  const groups = [
    [".tc-step-mark", "step marks"],
    [".tc-check-mark", "checklist marks"],
    [".tc-tile:not(.tc-tile--port)", "tiles"],
    [".tc-btn--icon", "icon buttons"],
  ];
  for (const [sel, label] of groups) {
    // Compare only within a shared parent: a 22px copy affordance in the status
    // strip and a 28px control in the chrome are different jobs, not a defect.
    const byParent = new Map();
    for (const e of [...document.querySelectorAll(sel)].filter(visible)) {
      const key = e.parentElement;
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(e);
    }
    for (const els of byParent.values()) {
    if (els.length < 2) continue;
    const dims = els.map((e) => [Math.round(box(e).width * 100) / 100,
                                 Math.round(box(e).height * 100) / 100]);
    const ws = new Set(dims.map((d) => d[0])), hs = new Set(dims.map((d) => d[1]));
    if (ws.size > 1 || hs.size > 1) {
      add("uneven-siblings",
          `${label} differ: ${[...new Set(dims.map((d) => d.join("x")))].join(", ")}`, els[0]);
    }
    // A circle that is not round reads as a mistake even at 1px.
    for (const e of els) {
      const r = box(e);
      if (getComputedStyle(e).borderRadius === "50%" && Math.abs(r.width - r.height) > 0.5) {
        add("not-round", `${r.width.toFixed(2)}x${r.height.toFixed(2)}`, e);
      }
    }
    }
  }

  // -- 4b. same-class siblings in one list with different padding ----------
  // "The padding around X is off" is usually one element in a list disagreeing
  // with its neighbours rather than the whole scale being wrong.
  for (const list of document.querySelectorAll(".tc-list, .tc-checklist, .tc-readouts, .tc-sheet-actions")) {
    const kids = [...list.children].filter(visible);
    if (kids.length < 2) continue;
    const pad = (e) => {
      const c = getComputedStyle(e);
      return [c.paddingTop, c.paddingRight, c.paddingBottom, c.paddingLeft].join("/");
    };
    // Group by class so a heading and a row are not compared with each other.
    const byClass = new Map();
    for (const k of kids) {
      const key = k.className.toString();
      if (!byClass.has(key)) byClass.set(key, []);
      byClass.get(key).push(k);
    }
    for (const [cls, group] of byClass) {
      if (group.length < 2) continue;
      const pads = new Set(group.map(pad));
      if (pads.size > 1) {
        add("uneven-padding", `"${cls}" siblings differ: ${[...pads].join(" vs ")}`, group[0]);
      }
    }
  }

  // -- 5. buttons in one action group with different heights ---------------
  for (const group of document.querySelectorAll(".tc-row-actions, .tc-dialog-foot, .tc-sheet-foot, .tc-page-head-actions")) {
    const btns = [...group.querySelectorAll(".tc-btn")].filter(visible);
    if (btns.length < 2) continue;
    const hs = new Set(btns.map((b) => Math.round(box(b).height * 100) / 100));
    if (hs.size > 1) {
      add("uneven-buttons", `heights ${[...hs].join(", ")} in one group`, group);
    }
    // Groups that opt into wrapping (the Agents card says so in its class, and
    // its comment says wrapping beats squeezing the name column) are measured
    // per visual line: buttons that share a line must share a top, and a
    // button on the next line is the intended layout rather than a defect.
    // Every other group must still stay on one line.
    // A group laid out as a column stacks its buttons on purpose (a dialog's
    // foot on a phone): they must line up down the left and share a width.
    if (/^column/.test(getComputedStyle(group).flexDirection)) {
      const lefts = new Set(btns.map((b) => Math.round(box(b).left)));
      const widths = new Set(btns.map((b) => Math.round(box(b).width)));
      if (lefts.size > 1 || widths.size > 1) {
        add("uneven-stack", `lefts ${[...lefts].join(", ")} / widths ${[...widths].join(", ")}`, group);
      }
    } else if (group.classList.contains("tc-row-actions--wrap")) {
      const lines = [];
      for (const b of btns) {
        const top = box(b).top;
        const line = lines.find((l) => Math.abs(l.top - top) <= 2);
        if (line) line.btns.push(b);
        else lines.push({ top, btns: [b] });
      }
      for (const line of lines) {
        const tops = new Set(line.btns.map((b) => Math.round(box(b).top)));
        if (tops.size > 1) add("unaligned-buttons", `tops ${[...tops].join(", ")} in one line`, group);
      }
    } else {
      const tops = new Set(btns.map((b) => Math.round(box(b).top)));
      if (tops.size > 1) add("unaligned-buttons", `tops ${[...tops].join(", ")}`, group);
    }
  }

  // -- 6. a row's text baseline vs its badge ---------------------------------
  for (const line of document.querySelectorAll(".tc-row-title")) {
    const name = line.querySelector(".tc-row-name");
    const chip = line.querySelector(".tc-badge");
    if (!name || !chip || !visible(name) || !visible(chip)) continue;
    const a = box(name), c = box(chip);
    // A nameline that wrapped puts the chip on its own line on purpose; only
    // compare things the layout actually placed side by side.
    if (Math.abs(c.top - a.top) > a.height) continue;
    const dy = (c.top + c.height / 2) - (a.top + a.height / 2);
    if (Math.abs(dy) > 1.5) {
      add("chip-misaligned", `badge centre is ${dy.toFixed(2)}px off the name centre`, line);
    }
  }

  // -- 7. nothing wider than the screen -------------------------------------
  // A page that scrolls sideways on a phone is broken whatever else is right.
  if (document.documentElement.scrollWidth > window.innerWidth + 1) {
    add("horizontal-scroll", `page is ${document.documentElement.scrollWidth}px wide in a ${window.innerWidth}px viewport`, document.body);
  }

  // -- 8. overlays inside the viewport ---------------------------------------
  for (const panel of document.querySelectorAll(".tc-layer > :not(.tc-backdrop)")) {
    if (!visible(panel)) continue;
    const r = box(panel);
    if (r.left < -0.5 || r.top < -0.5 || r.right > window.innerWidth + 0.5 || r.bottom > window.innerHeight + 0.5) {
      add("overlay-offscreen", `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)} in ${window.innerWidth}x${window.innerHeight}`, panel);
    }
  }

  // -- 9. row text follows its icon, or the padding of an iconless row -------
  // An accidental two-column grid can leave the icon at the left and the
  // description far across the card without overflowing anything.
  for (const row of document.querySelectorAll(".tc-row")) {
    const main = row.querySelector(":scope > .tc-row-main");
    if (!main || !visible(row)) continue;
    const lead = row.querySelector(":scope > .tc-tile, :scope > .tc-row-lead");
    const style = getComputedStyle(row);
    const left = lead && visible(lead)
      ? box(lead).right + parseFloat(style.columnGap)
      : box(row).left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    if (Math.abs(box(main).left - left) > 1) {
      add("detached-row-text", "text does not follow the leading icon or row padding", main);
    }
    // The final control ends at the row's normal inset. Reserving a menu's
    // width when there is no menu leaves an unexplained blank strip beside it.
    // Phone rows that put actions below the text are intentionally left aligned.
    const actions = row.querySelector(":scope > .tc-row-actions");
    if (!actions || !visible(actions) || getComputedStyle(actions).justifyContent !== "flex-end") continue;
    const controls = [...actions.children].filter((el) => visible(el) && el.matches("button, a, input, select, label, [role=group]"));
    if (!controls.length) continue;
    const right = Math.max(...controls.map((el) => box(el).right));
    const inset = box(row).right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
    if (Math.abs(right - inset) > 1) {
      add("trailing-row-space", `final control is ${(inset - right).toFixed(2)}px from the row's right inset`, actions);
    }
  }

  return findings;
};

(async () => {
  const browser = await chromium.launch({
    executablePath: CHROME,
    args: ["--no-sandbox"],   // there is no user namespace inside the image
  });
  let total = 0;

  // What to measure at each size: every route, then the overlays.
  // Every page the running console serves, read from its own document: the
  // smoke test copies this file into the container alone, without the source.
  const ROUTES = await (async () => {
    const response = await fetch(URL, { headers: { "x-t3-setup-key": KEY } });
    const document = await response.text();
    const routes = [...document.matchAll(/<section class="tc-page(?: [^"]*)?" id="page-([a-z]+)"/g)].map((m) => m[1]);
    if (!routes.length) throw new Error("the console's document lists no pages; is the key right?");
    return routes;
  })();
  /** A host page on the console's origin holding the console in a frame; the frame, with the page's keyboard. */
  const framed = async (page, url) => {
    const host = new globalThis.URL("/__ui-audit-host", url).href;
    await page.route(host, (route) => route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><style>html,body{margin:0;height:100%}iframe{display:block;border:0;width:100%;height:100%}</style><iframe src="${url}"></iframe>`,
    }));
    await page.goto(host, { waitUntil: "domcontentloaded" });
    const frame = await (await page.waitForSelector("iframe")).contentFrame();
    await frame.waitForSelector("input[type=password], #app", { timeout: 60000 });
    return new Proxy(frame, {
      get: (f, key) => (key === "keyboard" ? page.keyboard : typeof f[key] === "function" ? f[key].bind(f) : f[key]),
    });
  };

  const settle = async (page, pending) => {
    // A visible section can still be waiting for rows. Bound the wait for background polls.
    const deadline = performance.now() + 300;
    while (true) {
      // If a response arrives during these frames, give its render a fresh pair.
      const loading = pending.size > 0;
      await page.evaluate(() => new Promise((resolve, reject) => {
        let frames = 0;
        let frame;
        const timeout = setTimeout(() => {
          cancelAnimationFrame(frame);
          reject(new Error("Layout did not settle within 5 seconds"));
        }, 5000);
        const check = () => {
          const moving = document.getAnimations().some(animation =>
            animation.playState === "running" && animation.effect?.getComputedTiming().endTime !== Infinity);
          frames = !moving && document.fonts.status === "loaded" ? frames + 1 : 0;
          if (frames < 2) {
            frame = requestAnimationFrame(check);
            return;
          }
          clearTimeout(timeout);
          resolve();
        };
        frame = requestAnimationFrame(check);
      }));
      if ((!loading && !pending.size) || performance.now() >= deadline) return;
    }
  };
  // Renaming is in a device's menu: a popover at a desk, a bottom sheet on a phone.
  const openRename = async (page) => {
    await page.click(`[data-cmd="device.menu"][data-id="${DEVICE_ID}"]`);
    await page.click(".tc-layer .tc-menu-item:has-text('Rename')");
  };
  const STATES = [
    ['MCP servers', async (page) => {
      await page.evaluate(() => { location.hash = 'mcp'; });
      await page.waitForSelector('#mcp-library .tc-mcp-table:visible, #mcp-library .tc-sk-phone-list:visible, #mcp-library .tc-empty:visible');
    }],
    ...ROUTES.filter(route => route !== 'mcp' && (!TAB || route !== 'more')).map((route) => [route, async (page) => {
      await page.evaluate((r) => { location.hash = r; }, route);
      // Visible: a page can hold a desktop table and a phone list, and only one of them shows.
      await page.locator(`#page-${route}:not([hidden]) :is(.tc-section, .tc-group)`).locator('visible=true').first().waitFor({ timeout: 60000 });
    }]),
    ["rename device", async (page) => {
      if (!DEVICE_ID) return;
      await page.evaluate(() => { location.hash = "access"; });
      await openRename(page);
      await page.waitForSelector(".tc-layer #device-label");
      const layout = await page.evaluate(() => {
        const form = document.querySelector('.tc-device-rename');
        const box = form.getBoundingClientRect();
        const field = form.querySelector('#device-label');
        const actions = [...form.querySelectorAll('.tc-device-rename-foot .tc-btn')];
        return { width: innerWidth, height: innerHeight, x: box.x, y: box.y, w: box.width, h: box.height,
          input: field.getBoundingClientRect().height, actions: actions.map(b => b.getBoundingClientRect().height),
          saveDisabled: form.querySelector('[data-key="device-save"]').disabled, focused: document.activeElement === field };
      });
      if (!layout.saveDisabled || !layout.focused) throw new Error('Renaming should focus the label and wait for a change before saving');
      if (layout.width >= 1024) {
        if (layout.w > 480 || layout.h > 420 || Math.abs(layout.x + layout.w / 2 - layout.width / 2) > 2
          || Math.abs(layout.y + layout.h / 2 - layout.height / 2) > 2) throw new Error('Desktop renaming should use a compact, centred dialog');
      } else if (Math.abs(layout.y + layout.h - layout.height) > 2 || layout.input < 44 || layout.actions.some(h => h < 44)) {
        throw new Error('Touch renaming should use a bottom sheet with comfortable input and action targets');
      }
    }],
    ["renamed device", async (page) => {
      if (!DEVICE_ID) return;
      await page.fill(".tc-layer #device-label", DEVICE_LABEL);
      await page.click('.tc-layer [data-key="device-save"]');
      await page.waitForSelector(".tc-layer", { state: "detached" });
      await page.waitForFunction(([id, label]) => document.querySelector(`[data-key="dev-${id}"] .tc-row-name`)?.textContent === label, [DEVICE_ID, DEVICE_LABEL]);
    }],
    ["long device label", async (page) => {
      if (!DEVICE_ID) return;
      await openRename(page);
      await page.waitForSelector(".tc-layer #device-label");
      if (await page.inputValue(".tc-layer #device-label") !== DEVICE_LABEL) throw new Error("The rename field lost the saved label");
      await page.fill(".tc-layer #device-label", DEVICE_LONG_LABEL);
      await page.click('.tc-layer [data-key="device-save"]');
      await page.waitForSelector(".tc-layer", { state: "detached" });
      await page.waitForFunction(([id, label]) => document.querySelector(`[data-key="dev-${id}"] .tc-row-name`)?.textContent === label, [DEVICE_ID, DEVICE_LONG_LABEL]);
    }],
    ["rename long label", async (page) => {
      if (!DEVICE_ID) return;
      await openRename(page);
      await page.waitForSelector(".tc-layer #device-label");
      if (await page.inputValue(".tc-layer #device-label") !== DEVICE_LONG_LABEL) throw new Error("The rename field lost a maximum-length label");
    }],
    ["restored device", async (page) => {
      if (!DEVICE_ID) return;
      await page.fill(".tc-layer #device-label", "");
      await page.click('.tc-layer [data-key="device-save"]');
      await page.waitForSelector(".tc-layer", { state: "detached" });
      await page.waitForFunction(([id, label]) => {
        const row = document.querySelector(`[data-key="dev-${id}"] .tc-row-name`);
        return row && row.textContent !== label;
      }, [DEVICE_ID, DEVICE_LONG_LABEL]);
    }],
    ["row menu", async (page) => {
      await page.evaluate(() => { location.hash = "agents"; });
      await page.waitForSelector("#page-agents [data-cmd='row.menu']", { timeout: 60000 });
      // The first installed agent's menu: a missing one has no Uninstall to
      // open the dialog with.
      for (const trigger of await page.$$("#page-agents [data-cmd='row.menu']")) {
        await trigger.click();
        await page.waitForSelector(".tc-layer .tc-menu, .tc-layer .tc-sheet");
        if (await page.$(".tc-layer .tc-menu-item--danger")) return;
        await page.keyboard.press("Escape");
        await page.waitForSelector(".tc-layer", { state: "detached" });
      }
    }],
    ["uninstall dialog", async (page) => {
      const uninstall = await page.$(".tc-layer .tc-menu-item--danger");
      if (!uninstall) return;
      await uninstall.click();
      await page.waitForSelector(".tc-layer .tc-dialog");
    }],
    ["palette", async (page) => {
      await page.keyboard.press("Escape");
      await page.keyboard.press("Control+k");
      await page.waitForSelector(".tc-layer .tc-palette");
      await page.keyboard.type("pub");
    }],
    ["add a tool", async (page) => {
      await page.keyboard.press("Escape");
      await page.evaluate(() => { location.hash = "toolchains"; });
      await page.click("#page-toolchains [data-cmd='package.add'] >> nth=0");
      await page.waitForSelector(".tc-layer #tool-list .tc-option, .tc-layer .tc-combobox-note", { timeout: 30000 });
      await page.keyboard.type("kube");
    }],
    ["tool spec hint", async (page) => {
      await page.fill(".tc-layer #tool-q", "npm:");
      await page.waitForSelector(".tc-layer .tc-combobox-note--stack", { timeout: 30000 });
    }],
    ["agent release", async (page) => {
      await page.keyboard.press("Escape");
      await page.evaluate(() => { location.hash = "agents"; });
      await page.waitForSelector("#page-agents [data-cmd='row.menu']", { timeout: 60000 });
      await page.click("#page-agents [data-cmd='row.menu'] >> nth=0");
      await page.waitForSelector(".tc-layer .tc-menu-item");
      await page.click(".tc-layer .tc-menu-item:has-text('specific version')");
      await page.waitForSelector(".tc-layer #ver-list .tc-option, .tc-layer .tc-combobox-note", { timeout: 30000 });
    }],
    ["pairing", async (page) => {
      await page.keyboard.press("Escape");
      await page.evaluate(() => { location.hash = "access"; });
      await page.click("#page-access [data-cmd='pair.start']");
      await page.waitForSelector("#page-access .tc-steps, #page-access .tc-hint--err", { timeout: 30000 });
    }],
  ];

  const states = REQUESTED_STATES ? STATES.filter(([name]) => REQUESTED_STATES.includes(name)) : STATES;
  if (!states.length || REQUESTED_STATES?.some(name => !STATES.some(([state]) => state === name))) {
    throw new Error('T3_UI_AUDIT_STATES must name existing routes or overlay states.');
  }
  for (const { url, viewport: [width, height], tag } of RUNS) {
    // Measure a settled page: reduced motion disables the transitions and
    // animations the stylesheet already gates behind that preference, so a
    // background poll cannot repaint a row mid-measurement and leave
    // half-updated geometry behind.
    const ctx = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 2,
      reducedMotion: "reduce",
    });
    const page = await ctx.newPage();
    const pending = new Set();
    page.on("request", request => {
      if (["fetch", "xhr"].includes(request.resourceType())) pending.add(request);
    });
    page.on("requestfinished", request => pending.delete(request));
    page.on("requestfailed", request => pending.delete(request));
    // Embedded, the console is in a frame, as in T3 Code's dialog: a host page
    // on its own origin holds it, and the states below drive the frame (keys
    // still go through the page, to whichever frame has focus).
    const target = tag ? await framed(page, url) : page;
    if (!tag) await page.goto(url, { waitUntil: "domcontentloaded" });
    if (await target.locator("input[type=password]").count()) {
      await target.fill("input[type=password]", KEY);
      await target.click("button[type=submit]");
    }
    await target.waitForSelector("#page-overview .tc-check, #page-overview .tc-ready-line", { timeout: 60000 });

    const label = `${width}x${height}${tag}`;
    let found = 0;
    // Make sure the frame really is the embedded console, not the plain page.
    if (tag && !(await target.evaluate(() => document.documentElement.getAttribute("data-embed") === "t3"
      && [...document.querySelectorAll('[data-cmd="embed.close"]')].some((b) => b.getClientRects().length)))) {
      console.log(`  ${label.padEnd(19)} the console in the frame is not embedded, or has no visible close button`);
      found += 1;
    }
    for (const [state, reach] of states) {
      await reach(target);
      await settle(target, pending);
      const findings = await target.evaluate(audit);
      if (!findings.length) continue;
      found += findings.length;
      console.log(`  ${label.padEnd(19)} ${state}: ${findings.length} finding(s)`);
      for (const f of findings) {
        console.log(`      ${f.kind}: ${f.detail}`);
        if (f.where) console.log(`        at ${f.where}`);
      }
    }
    if (!found) console.log(`  ${label.padEnd(19)} clean (${states.length} state${states.length === 1 ? '' : 's'})`);
    total += found;
    // Only the pairing state creates a disposable link. A focused read-only
    // run must never revoke a link that already belonged to someone else.
    if (states.some(([name]) => name === 'pairing')) await target.evaluate(async () => {
      const button = document.querySelector("#page-access .tc-card-foot [data-cmd='link.revoke']");
      if (!button) return;
      await fetch((window.__T3_SETUP_BASE__ || "") + "/revoke", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "pairing", id: button.dataset.id }),
      });
    });
    await ctx.close();
  }

  await browser.close();
  console.log(total ? `\n${total} finding(s)` : "\nno findings");
  process.exit(total ? 1 : 0);
})().catch((e) => { console.error("audit failed:", e.message); process.exit(2); });
