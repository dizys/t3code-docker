import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { imageJobs, imageMatrices } from '../scripts/ci-images.mjs';

const expected = [
  'auto-update', 'console-editor', 'context', 'credentials', 'files', 'files-change',
  'files-space', 'form-drafts', 'gateways', 'layers', 'mcp', 'row', 'skills',
  'skills-hooks', 'skills-update',
].map(name => name + '-ui-audit.' + (name === 'credentials' ? 'mjs' : 'js')).sort();

test('each native runner covers both variants and the complete browser workload', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 't3-console-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const archive = execFileSync('scripts/console-audits.sh', ['archive'], { maxBuffer: 8 << 20 });
  execFileSync('tar', ['-xf', '-', '-C', root], { input: archive });
  await fs.writeFile(path.join(root, 'node'), `#!/bin/bash
set -eu
echo "$1\${T3_SKILLS_UI_THEMES:+:$T3_SKILLS_UI_THEMES}"
test -f "$1"
test "$T3_UI_AUDIT_SCREENSHOTS" = failures
case "$1" in
  skills-update-ui-audit.js) test "$T3_UI_AUDIT_WORKERS" = 1 ;;
  credentials-ui-audit.mjs) test "$T3_CREDENTIALS_UI_WIDTHS" = 390,640,1280 ;;
  *) test "$T3_UI_AUDIT_WORKERS" = 2 ;;
esac
test "$1" != "$FAIL"
`, { mode: 0o755 });
  const run = (suite, FAIL = '') => {
    const result = spawnSync('bash', [path.join(root, 'scripts/console-audits.sh'), suite, 'fixture'], {
      encoding: 'utf8', env: { ...process.env, PATH: root + ':' + process.env.PATH, FAIL },
    });
    assert.equal(result.status, FAIL ? 1 : 0, suite + ' ' + FAIL + result.stderr);
    return result.stdout.trim().split('\n').sort();
  };
  assert.deepEqual(run('all'), expected);
  assert.deepEqual(run('parallel'), expected);
  const jobs = imageJobs();
  for (const [platform, runner] of [['amd64', 'ubuntu-latest'], ['arm64', 'ubuntu-24.04-arm']]) {
    const native = jobs.filter(job => job.platform === platform);
    assert.ok(native.every(job => job.runner === runner));
    const targets = suite => native.filter(job => job.suite === suite).map(job => job.target).sort();
    assert.deepEqual(targets('smoke'), ['browser', 'core']);
    assert.deepEqual(targets('lifecycle'), platform === 'amd64' ? ['browser', 'core'] : []);
    const shards = native.filter(job => !['smoke', 'lifecycle'].includes(job.suite));
    assert.deepEqual(shards.flatMap(job => {
      assert.equal(job.target, 'browser');
      const entries = run(job.suite);
      for (const entry of entries) assert.deepEqual(run(job.suite, entry), entries);
      return entries;
    }).sort(), expected);
  }
  const pr = imageMatrices('branch', 'pull_request').matrix.include;
  assert.equal(new Set(pr.map(job => job.name + job.platform)).size, pr.length);
  for (const platform of ['amd64', 'arm64']) {
    const native = pr.filter(job => job.platform === platform);
    for (const target of ['core', 'browser']) {
      const parts = native.filter(job => job.target === target && job.suite === 'smoke');
      assert.deepEqual(parts.map(job => job.part ?? 'system').sort(), ['agents', 'providers', 'system']);
    }
    assert.deepEqual(native.filter(job => job.suite === 'lifecycle'),
      jobs.filter(job => job.platform === platform && job.suite === 'lifecycle'));
    const audits = native.filter(job => !['smoke', 'lifecycle'].includes(job.suite));
    assert.deepEqual(audits.flatMap(job => {
      assert.equal(job.target, 'browser');
      const entries = run(job.suite);
      for (const entry of entries) assert.deepEqual(run(job.suite, entry.split(':')[0]), entries);
      return entries;
    }).sort(), expected.flatMap(file => file === 'skills-ui-audit.js' ? [file + ':dark', file + ':light'] : [file]).sort());
  }
  for (const entry of expected) {
    assert.deepEqual(run('all', entry), expected);
    assert.deepEqual(run('parallel', entry), expected);
  }
  assert.deepEqual(imageMatrices('branch').matrix.include, jobs);
  const { matrix, checks } = imageMatrices('tag');
  assert.deepEqual(checks.include, jobs);
  assert.equal(matrix.include.length, 4);
  for (const check of checks.include) {
    const sources = matrix.include.filter(job => job.platform === check.platform && job.target === check.target);
    assert.equal(sources.length, 1);
    assert.equal(sources[0].suite, 'publish');
    assert.equal(sources[0].runner, check.runner);
  }
});

test('parallel skill probes join both groups and propagate either failure', async () => {
  const source = await fs.readFile('scripts/smoke-test.sh', 'utf8');
  const probes = source.match(/^native_skill_controls_work\(\) \{[\s\S]*?^\}/m)[0];
  for (const fail of ['', 'opencode', 'claude codex']) {
    const result = spawnSync('bash', ['-c', `set -eu
NAME=test
docker() { return 0; }
skill_probes() { echo "$*"; [[ "$*" != "$FAIL" ]]; }
${probes}
native_skill_controls_work`], { encoding: 'utf8', env: { ...process.env, FAIL: fail } });
    assert.deepEqual(result.stdout.trim().split('\n').sort(), ['claude codex', 'opencode']);
    assert.equal(result.status, fail ? 1 : 0, result.stderr);
  }
});
