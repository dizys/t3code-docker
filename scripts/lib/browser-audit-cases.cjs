// Run complete browser scenarios with a bounded queue. Each case owns its
// contexts and fixture servers; a failure never prevents the remaining cases.
const fs = require('node:fs/promises');
const path = require('node:path');
const { inspect } = require('node:util');

// Pair themes with distinct layouts on PRs. Preserve cases with dedicated assertions.
const prLayouts = {
  Files: ['light:desktop', 'dark:phone', 'dark:embedded-modal', 'light:embedded-compact', 'dark:embedded-phone'],
  'Files changes': ['light:desktop', 'dark:narrow', 'light:embedded', 'dark:embedded-phone'],
  'Files archives': ['light:desktop', 'dark:phone', 'light:embedded', 'dark:embedded-phone'],
  'Shared editor': ['light:desktop', 'dark:phone', 'light:tab-narrow', 'dark:tab-wide'],
  Skills: ['light:1440', 'dark:390', 'light:820', 'dark:1198'],
  'Skills hooks': ['light:1440', 'dark:360', 'light:1198'],
  'Skills updates': ['light:1440', 'dark:390', 'light:1198'],
  Updates: ['dark:320', 'light:1100', 'dark:390:embedded', 'light:1198:embedded'],
  MCP: ['light:desktop', 'dark:phone', 'light:embedded', 'dark:embedded-phone'],
  Gateways: ['light:desktop', 'dark:phone', 'light:embedded', 'dark:embedded-phone'],
};

function prCases(name, cases) {
  const layouts = prLayouts[name];
  if (!layouts) throw new Error('Missing PR layouts for ' + name);
  return layouts.map(key => {
    const matches = cases.filter(([theme, variant, , embedded]) =>
      key === theme + ':' + variant + (name === 'Updates' && embedded ? ':embedded' : ''));
    if (matches.length !== 1) throw new Error(name + ': expected one case for ' + key);
    return matches[0];
  });
}

async function runCases(cases, work, {
  name = 'Browser audit', output, screenshots = process.env.T3_UI_AUDIT_SCREENSHOTS,
  workers = process.env.T3_UI_AUDIT_WORKERS ?? '1', log = console.log,
} = {}) {
  if (process.env.T3_UI_AUDIT_PROFILE === 'pr') cases = prCases(name, cases);
  workers = Number(workers);
  if (![1, 2].includes(workers)) throw new Error('T3_UI_AUDIT_WORKERS must be 1 or 2');
  if (!cases.length) throw new Error(name + ': no scenarios selected');
  const results = new Array(cases.length), failures = [];
  let next = 0;
  const worker = async () => {
    while (next < cases.length) {
      const index = next++, value = cases[index], started = performance.now();
      const label = `${name} ${index + 1}/${cases.length} ${JSON.stringify(value)}`;
      const cleanups = [], contexts = [], errors = [];
      const scope = {
        screenshot: (target, options) => {
          if (screenshots !== 'failures') return target.screenshot(options);
        },
        cleanup: fn => cleanups.push(fn),
        context: async (browser, options) => {
          const context = await browser.newContext(options);
          contexts.push(context);
          cleanups.push(() => context.close());
          return context;
        },
        page: async (browser, options) => (await scope.context(browser, options)).newPage(),
      };
      log('START ' + label);
      try {
        await work(value, scope);
      } catch (error) {
        errors.push(error);
        // Capture before cleanup, with a distinct name for every failed case.
        if (output) {
          try {
            await fs.mkdir(output, { recursive: true });
            let pageIndex = 0;
            for (const context of contexts) for (const page of context.pages()) {
              await page.screenshot({ path: path.join(output, `failure-case-${index + 1}-page-${++pageIndex}.png`), timeout: 5000 }).catch(() => {});
            }
          } catch { /* Diagnostics must not stop the queue or mask the assertion. */ }
        }
      } finally {
        for (const cleanup of cleanups.reverse()) {
          try { await cleanup(); } catch (error) { errors.push(error); }
        }
      }
      results[index] = { ok: !errors.length, milliseconds: performance.now() - started };
      log(`${errors.length ? 'FAIL' : 'PASS'} ${label} (${(results[index].milliseconds / 1000).toFixed(1)}s)`);
      if (errors.length) {
        for (const error of errors) log(inspect(error, { depth: null, colors: false }));
        failures.push(new AggregateError(errors, label));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(workers, cases.length) }, worker));
  if (failures.length) throw new AggregateError(failures, `${name}: ${failures.length}/${cases.length} scenarios failed; all scenarios finished`);
  return results;
}

module.exports = { runCases, prCases };
