import test from 'node:test';
import runner from '../scripts/lib/browser-audit-cases.cjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// The loader patches Node's module system, so the child must be Node.
// `process.execPath` is Bun under `bun test`, which hangs on this script.
const nodeBinary = () => {
  if (path.basename(process.execPath) !== 'bun') return process.execPath;
  const infra = '/usr/local/lib/t3-node-runtime/node';
  try { accessSync(infra, constants.X_OK); return infra; } catch { return 'node'; }
};

const both = variants => ['light', 'dark'].flatMap(theme => variants.map(variant => [theme, ...variant]));
const skills = [[1440,900],[1024,900],[390,844],[360,640],[1198,878,true]];
const matrices = {
  'files-ui-audit.js': both([['desktop',1440,1000],['laptop',1280,800],['tablet',834,1112],['phone',390,844],['narrow',320,740],['embedded',1198,878],['embedded-modal',1440,900,1100,740],['embedded-compact',1440,900,800,740],['embedded-phone',390,844]]),
  'files-change-ui-audit.js': both([['desktop',1440,1000],['compact',1280,800],['small-desktop',1100,1000],['tablet',834,1112],['phone',390,844],['narrow',320,740],['embedded',1198,878],['embedded-phone',390,844]]),
  'files-space-ui-audit.js': both([['desktop',1440,900],['compact',1280,800],['tablet',834,1112],['phone',390,844],['narrow',320,740],['embedded',1198,878],['embedded-phone',390,844]]),
  'console-editor-ui-audit.js': both([['desktop',1440,900],['laptop',1280,800],['tablet',820,900],['phone',390,844],['tab-narrow',480,900,true],['tab-medium',704,900,true],['tab-wide',1040,900,true]]),
  'skills-ui-audit.js': both([[1440,900],[1024,900],[390,844],[360,720],[820,900],[1198,878,true]]),
  'skills-hooks-ui-audit.js': both(skills),
  'skills-update-ui-audit.js': both(skills),
  'auto-update-ui-audit.js': [[320,740,false],[360,800,false],[390,844,false],[1100,1000,false],[390,844,true],[1198,878,true]].flatMap(variant => ['light','dark'].map(theme => [theme,...variant])),
  'gateways-ui-audit.js': both([['desktop'],['phone'],['embedded'],['embedded-phone']]),
  'mcp-ui-audit.js': both([['desktop'],['phone'],['embedded'],['embedded-phone']]),
};

const loader = `
const Module = require('node:module'), path = require('node:path');
const original = Module._load;
Module._load = function(request, ...args) {
  if (request.endsWith('/browser-audit-cases.cjs')) return { runCases: async (cases, work, { name }) => console.log('CASES:' + JSON.stringify({ name, cases })) };
  if (request === 'playwright' || request === 'playwright-core') return { chromium: { launch: async () => ({ close: async () => {} }) } };
  return original.call(this, request, ...args);
};
global.fetch = async () => ({ ok: true, json: async () => ({ harnesses: [{ id: 'muse' }], setup: {} }) });
const entry = process.env.AUDIT_ENTRY;
if (entry.endsWith('/skills-ui-audit.js')) require(path.join(path.dirname(entry), 'lib/skills-fixtures.cjs')).createSkillsFixtures();
process.argv = ['node', entry, 'http://fixture.invalid/', 'fixture'];
require(entry);
`;

// Fourteen sequential browser-stub spawns: seconds under Node, longer under
// Bun's slower startup, and over Bun's five-second default test timeout.
test('all ten audit entrypoints retain every original theme, viewport and embed scenario', { timeout: 120_000 }, async t => {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 't3-audit-coverage-'));
  t.after(() => fs.rm(output, { recursive: true, force: true }));
  const archive = execFileSync('bash', ['scripts/console-audits.sh', 'archive'], { cwd: new URL('..', import.meta.url) });
  execFileSync('tar', ['-xf', '-', '-C', output], { input: archive });
  // Run the packaged entrypoint with a failing audit. Later suites must still run.
  await fs.writeFile(path.join(output, 'node'), `#!/bin/bash
echo "$1 $T3_UI_AUDIT_WORKERS $T3_UI_AUDIT_PROFILE $T3_UI_AUDIT_SCREENSHOTS"
[[ "$1" != skills-hooks-ui-audit.js ]]
`, { mode: 0o700 });
  const result = spawnSync('bash', ['console-audits.sh', 'all', 'fixture'], {
    cwd: output, encoding: 'utf8', env: { ...process.env, PATH: output + ':' + process.env.PATH },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n').sort(), Object.keys(matrices).sort().map(entry =>
    entry + (entry === 'skills-update-ui-audit.js' ? ' 1' : ' 2') + ' all failures'));
  let total = 0, pr = 0;
  const capture = (entry, extra = {}) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^T3_.*UI/.test(key)));
    for (const prefix of ['FILES','EDITOR','SKILLS','HOOKS','SKILL_UPDATE','AUTO_UPDATE','GATEWAYS','MCP']) env[`T3_${prefix}_UI_OUTPUT`] = output;
    const result = spawnSync(nodeBinary(), ['-e', loader], {
      env: { ...env, ...extra, AUDIT_ENTRY: path.join(output, entry) },
      encoding: 'utf8', timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.split('\n').filter(line => line.startsWith('CASES:'));
    assert.equal(lines.length, 1, entry + ' registers one complete queue');
    const { name, cases } = JSON.parse(lines[0].slice(6));
    if (!Object.keys(extra).length) {
      const selected = runner.prCases(name, cases);
      total += cases.length;
      pr += selected.length;
      assert.equal(new Set(selected).size, selected.length);
      assert.deepEqual(new Set(selected.map(row => row[0])), new Set(['light', 'dark']));
    }
    return cases;
  };
  for (const [entry, expected] of Object.entries(matrices)) assert.deepEqual(capture(entry), expected, entry);
  t.diagnostic(`Browser scenarios per image: ${total}. PR scenarios across all runners: ${pr}.`);
  for (const entry of ['files-ui-audit.js','mcp-ui-audit.js','gateways-ui-audit.js']) {
    const height = entry === 'gateways-ui-audit.js' ? 820 : 900;
    const expected = entry === 'files-ui-audit.js'
      ? both([480,639,640,704,1040].map(width => ['tab-' + width,width,height]))
      : both([480,639,640,704,1040].map(width => ['tab-' + width]));
    assert.deepEqual(capture(entry, { T3_UI_AUDIT_TAB: '1' }), expected, entry + ' retains all tab breakpoints');
  }
  assert.deepEqual(capture('files-ui-audit.js', { T3_FILES_UI_VARIANTS: 'phone', T3_FILES_UI_THEMES: 'dark' }), [['dark','phone',390,844]]);
});
