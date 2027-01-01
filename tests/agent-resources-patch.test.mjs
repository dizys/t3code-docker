import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs/promises';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import { stripTypeScriptTypes } from './lib/strip-types.mjs';
import { pathToFileURL } from 'node:url';
import { files, creates, patchAgentResources } from '../docker/runtime/patches/agent-resources.mjs';
import { patches } from '../docker/runtime/patches/index.mjs';

// Run the production bridge modules with only type syntax erased.
async function moduleFor(t, name) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 't3-resource-bridge-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const text = await fs.readFile(new URL('../docker/runtime/patches/' + name + '.ts', import.meta.url), 'utf8');
  const file = path.join(directory, name + '.mjs');
  await fs.writeFile(file, stripTypeScriptTypes(text, { mode: 'transform' }));
  return { ...(await import(pathToFileURL(file).href)), directory };
}
const put = async (file, content) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content); };

test('Antigravity profiles load instruction files, modular rules and MCP without sharing auth or hooks', async t => {
  const { linkAntigravityUserResources, directory } = await moduleFor(t, 'antigravity-user-resources');
  const home = path.join(directory, 'home'), profile = path.join(directory, 'private-profile'), root = path.join(home, '.gemini');
  await put(path.join(root, 'config/AGENTS.md'), '# Shared instructions');
  await put(path.join(root, 'GEMINI.md'), '# Additional native guidance');
  await put(path.join(root, 'config/rules/team.md'), '---\ntrigger: always_on\n---\n# Team');
  await put(path.join(root, 'config/mcp_config.json'), JSON.stringify({mcpServers:{fixture:{command:'server'},remote:{serverUrl:'https://example.test/mcp',headers:{Authorization:'private'}},off:{command:'must-not-run',disabled:true}}}));
  await put(path.join(root, 'antigravity-acp/acp_token.json'), 'must-not-be-linked');
  await put(path.join(root, 'antigravity-acp/settings.json'), 'must-not-be-linked');
  await put(path.join(root, 'config/hooks.json'), 'must-not-be-linked');
  await put(path.join(profile, 'antigravity-acp/settings.json'), 'private-auth-selection');
  await linkAntigravityUserResources(profile, home);
  assert.equal(await fs.readFile(path.join(profile, 'config/AGENTS.md'), 'utf8'), '# Shared instructions');
  assert.equal(await fs.readFile(path.join(profile, 'config/rules/team.md'), 'utf8'), '---\ntrigger: always_on\n---\n# Team');
  const mcp = JSON.parse(await fs.readFile(path.join(profile, 'config/mcp_config.json'), 'utf8'));
  assert.equal(mcp.mcpServers.fixture.command, 'server');
  assert.equal(mcp.mcpServers.remote.url, 'https://example.test/mcp');
  assert.equal(mcp.mcpServers.remote.headers.Authorization, 'private');
  assert.equal(mcp.mcpServers.off, undefined);
  assert.equal((await fs.stat(path.join(profile, 'config/mcp_config.json'))).mode & 0o777, 0o600);
  await put(path.join(root, 'config/mcp_config.json'), JSON.stringify({mcpServers:{changed:{command:'new-server'}}}));
  await linkAntigravityUserResources(profile, home);
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(path.join(profile, 'config/mcp_config.json'), 'utf8')).mcpServers), ['changed']);
  assert.equal(await fs.readFile(path.join(profile, 'antigravity-acp/settings.json'), 'utf8'), 'private-auth-selection');
  for (const file of ['config/hooks.json', 'antigravity-acp/acp_token.json']) await assert.rejects(fs.lstat(path.join(profile, file)), { code: 'ENOENT' });
  // Atomic source saves remain visible through the profile link.
  await put(path.join(root, 'config/next.md'), '# New instructions');
  await fs.rename(path.join(root, 'config/next.md'), path.join(root, 'config/AGENTS.md'));
  assert.equal(await fs.readFile(path.join(profile, 'config/AGENTS.md'), 'utf8'), '# New instructions');
  await fs.unlink(path.join(root, 'config/AGENTS.md'));
  await linkAntigravityUserResources(profile, home);
  await assert.rejects(fs.lstat(path.join(profile, 'config/AGENTS.md')), { code: 'ENOENT' });
});

test('Antigravity bridge reports private conflicts, preserves their files and replaces only empty placeholders', async t => {
  const { linkAntigravityUserResources, directory } = await moduleFor(t, 'antigravity-user-resources');
  const home = path.join(directory, 'home'), profile = path.join(directory, 'private-profile');
  await put(path.join(home, '.gemini/config/AGENTS.md'), '# Global');
  await put(path.join(home, '.gemini/config/mcp_config.json'), '{}');
  await put(path.join(home, '.gemini/config/rules/team.md'), '# Native');
  await put(path.join(profile, 'config/AGENTS.md'), '# Profile-owned');
  const foreign = path.join(directory, 'foreign.json'); await put(foreign, '{"foreign":true}');
  await fs.symlink(foreign, path.join(profile, 'config/mcp_config.json'));
  await fs.mkdir(path.join(profile, 'config/rules'));
  await assert.rejects(linkAntigravityUserResources(profile, home), /private settings.*AGENTS.md/);
  assert.equal(await fs.readFile(path.join(profile, 'config/AGENTS.md'), 'utf8'), '# Profile-owned');
  await fs.unlink(path.join(profile, 'config/AGENTS.md'));
  await assert.rejects(linkAntigravityUserResources(profile, home), /private settings.*mcp_config.json/);
  assert.equal(await fs.readlink(path.join(profile, 'config/mcp_config.json')), foreign);
  await fs.unlink(path.join(profile, 'config/mcp_config.json'));
  await linkAntigravityUserResources(profile, home);
  assert.equal((await fs.lstat(path.join(profile, 'config/rules'))).isSymbolicLink(), true);
});

test('Antigravity snapshots serialize concurrent starts, track removals and preserve manual edits', async t => {
  const { linkAntigravityUserResources, directory } = await moduleFor(t, 'antigravity-user-resources');
  const home = path.join(directory, 'home'), profile = path.join(directory, 'profile');
  const source = path.join(home, '.gemini/config/mcp_config.json'), target = path.join(profile, 'config/mcp_config.json');
  await put(source, '{"mcpServers":{"probe":{"command":"fixture"}}}');
  await Promise.all(Array.from({ length: 8 }, () => linkAntigravityUserResources(profile, home)));
  assert.equal((await fs.lstat(target)).isSymbolicLink(), true);
  assert.equal((await fs.readdir(path.dirname(target))).filter(name => name.startsWith('.t3-user-mcp-')).length, 1);
  await fs.unlink(source); await linkAntigravityUserResources(profile, home);
  await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.dirname(target)), []);
  await put(source, '{"mcpServers":{}}'); await linkAntigravityUserResources(profile, home);
  await fs.writeFile(target, '{"mcpServers":{"private":{"command":"keep"}}}');
  await assert.rejects(linkAntigravityUserResources(profile, home), /private settings/);
  assert.equal(JSON.parse(await fs.readFile(target, 'utf8')).mcpServers.private.command, 'keep');
});

test('Antigravity takes over T3 0.1.14 raw MCP links and empty CLI placeholders', async t => {
  const { linkAntigravityUserResources, directory } = await moduleFor(t, 'antigravity-user-resources');
  const home = path.join(directory, 'home'), profile = path.join(directory, 'profile'), root = path.join(home, '.gemini');
  const source = path.join(root, 'config/mcp_config.json'), target = path.join(profile, 'config/mcp_config.json');
  // The profile state #171 reports: an older snapshot plus upstream's links.
  await put(source, JSON.stringify({ mcpServers: { on: { command: 'server' }, off: { command: 'must-not-run', disabled: true } } }));
  await put(path.join(root, 'AGENTS.md'), '# Global');
  await linkAntigravityUserResources(profile, home);
  const stale = await fs.readlink(target);
  await fs.unlink(target); await fs.symlink(source, target);
  await fs.unlink(path.join(profile, 'AGENTS.md')); await fs.symlink(path.join(root, 'AGENTS.md'), path.join(profile, 'AGENTS.md'));
  await put(source, JSON.stringify({ mcpServers: { next: { command: 'server' }, off: { command: 'must-not-run', disabled: true } } }));
  await linkAntigravityUserResources(profile, home);
  assert.match(await fs.readlink(target), /^\.t3-user-mcp-[a-f0-9]{64}\.json$/);
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(target, 'utf8')).mcpServers), ['next']);
  // The earlier snapshot stays; only a file the bridge is replacing is removed.
  assert.notEqual(await fs.readlink(target), stale);
  assert.equal((await fs.lstat(path.join(path.dirname(target), stale))).isFile(), true);
  assert.equal(await fs.readFile(path.join(profile, 'AGENTS.md'), 'utf8'), '# Global');
  // A raw link to a removed source is dangling, and goes with it.
  await fs.unlink(target); await fs.symlink(source, target); await fs.unlink(source);
  await linkAntigravityUserResources(profile, home);
  await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
  // The CLI's 0-byte placeholder stays until a global config appears.
  await fs.writeFile(target, '');
  await linkAntigravityUserResources(profile, home);
  assert.equal((await fs.lstat(target)).isFile(), true);
  await put(source, '{"mcpServers":{"later":{"command":"server"}}}');
  await linkAntigravityUserResources(profile, home);
  assert.equal((await fs.lstat(target)).isSymbolicLink(), true);
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(target, 'utf8')).mcpServers), ['later']);
  assert.deepEqual((await fs.readdir(path.dirname(target))).filter(name => name.includes('.placeholder.') || name.includes('.tmp.')), []);
  // A link elsewhere, or a placeholder with content, is still private.
  await fs.unlink(target); await fs.writeFile(target, '{}');
  await assert.rejects(linkAntigravityUserResources(profile, home), /private settings.*mcp_config.json/);
  await fs.unlink(target); await fs.symlink(path.join(root, 'config/other.json'), target);
  await assert.rejects(linkAntigravityUserResources(profile, home), /private settings.*mcp_config.json/);
});

test('Antigravity reports a placeholder saved during takeover instead of replacing it', async t => {
  const { linkAntigravityUserResources, directory } = await moduleFor(t, 'antigravity-user-resources');
  const home = path.join(directory, 'home'), profile = path.join(directory, 'profile');
  const target = path.join(profile, 'config/mcp_config.json');
  await put(path.join(home, '.gemini/config/mcp_config.json'), '{"mcpServers":{"global":{"command":"server"}}}');
  await put(target, '');
  // An editor saves over the placeholder after the bridge last checked it.
  const rename = fsp.rename;
  t.after(() => { fsp.rename = rename; syncBuiltinESMExports(); });
  fsp.rename = async (from, to) => {
    if (from === target) { fsp.rename = rename; syncBuiltinESMExports(); await rename(path.join(directory, 'saved.json'), target); }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  await put(path.join(directory, 'saved.json'), '{"mcpServers":{"private":{"command":"keep"}}}');
  await assert.rejects(linkAntigravityUserResources(profile, home), /private settings.*mcp_config.json/);
  assert.equal(JSON.parse(await fs.readFile(target, 'utf8')).mcpServers.private.command, 'keep');
  assert.deepEqual((await fs.readdir(path.dirname(target))).filter(name => name !== 'mcp_config.json'), []);
});

test('Antigravity refuses a snapshot it would not recognize on the next start', async t => {
  const { linkAntigravityUserResources, directory } = await moduleFor(t, 'antigravity-user-resources');
  const home = path.join(directory, 'home'), profile = path.join(directory, 'profile');
  // About 600 KB of serverUrl entries, which the snapshot also writes as url.
  const servers = Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [`s${i}`, { serverUrl: 'https://example.test/' + 'x'.repeat(80) }]));
  await put(path.join(home, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: servers }));
  await assert.rejects(linkAntigravityUserResources(profile, home), /exceeds 1 MiB once formatted/);
  await assert.rejects(fs.lstat(path.join(profile, 'config/mcp_config.json')), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.join(profile, 'config')).catch(() => []), []);
});

test('Cursor keeps its primary project, source layers and tool protocol while adding one global instruction workspace', async t => {
  const { withCursorGlobalInstructions, directory } = await moduleFor(t, 'cursor-global-instructions');
  const options = { apiKey: 'private', local: { cwd: '/project', dirs: ['/other-project'], settingSources: ['user', 'project'], sandboxOptions: { enabled: true } } };
  assert.equal(withCursorGlobalInstructions(options, { HOME: directory }), options);
  const root = path.join(directory, '.cursor/t3-instructions');
  await put(path.join(root, 'AGENTS.md'), '# Global');
  const result = withCursorGlobalInstructions(options, { HOME: directory });
  assert.deepEqual(result.local.dirs, ['/other-project', root]);
  assert.equal(result.local.cwd, '/project'); assert.equal(result.systemPrompt, undefined);
  assert.deepEqual(withCursorGlobalInstructions(result, { HOME: directory }), result);
  assert.deepEqual(options.local.dirs, ['/other-project']);
});

test('the resource bridges are registered and reject source drift and repeated application', () => {
  const source = {
    [files[0]]: 'import * as NodeFSP from "node:fs/promises";\n  yield* linkAntigravityUserConfig({ profileDirectory: geminiHome, userHome, platform });',
    [files[1]]: 'import * as CursorAgentSdk from "./CursorAgentSdk.ts";\n.open({ ...input, options: { ...input.options, apiKey } })',
  };
  const next = patchAgentResources(source);
  assert.match(next[files[0]], /linkAntigravityUserResources\(geminiHome, userHome\)/);
  assert.match(next[files[1]], /withCursorGlobalInstructions/);
  assert.ok(creates.every(file => typeof next[file] === 'string'));
  assert.ok(patches.some(patch => patch.name === 'agent-resources'));
  assert.match(next[files[0]], /Effect\.tryPromise\(\{\n    try: \(\) => linkAntigravityUserResources\(geminiHome, userHome\),\n    catch: \(cause\) => authSupportError\(cause instanceof Error \? cause\.message/);
  assert.throws(() => patchAgentResources(next), /already exists/);
  assert.throws(() => patchAgentResources({ ...source, [files[1]]: '' }), /no longer matches/);
});

test('the bridge stays the only owner of the profile MCP file on T3 0.1.14 and later', () => {
  const list = mcp => `const antigravityUserConfigFiles = [\n  ["AGENTS.md"],\n  ["GEMINI.md"],\n  ["config", "skills.json"],\n${mcp ? '  ["config", "mcp_config.json"],\n' : ''}] as const;\n`;
  const source = mcp => ({
    [files[0]]: 'import * as NodeFSP from "node:fs/promises";\n' + list(mcp) + '  yield* linkAntigravityUserConfig({ profileDirectory: geminiHome, userHome, platform });',
    [files[1]]: 'import * as CursorAgentSdk from "./CursorAgentSdk.ts";\n.open({ ...input, options: { ...input.options, apiKey } })',
  });
  // 0.1.14 links the raw file; the patch drops only that entry.
  assert.ok(patchAgentResources(source(true))[files[0]].includes(list(false)));
  // 0.1.13 never linked it.
  assert.ok(patchAgentResources(source(false))[files[0]].includes(list(false)));
  // A moved entry is reviewed instead of silently kept.
  const moved = source(true); moved[files[0]] = moved[files[0]].replace('  ["config", "mcp_config.json"],\n] as const;', '] as const;\nconst more = [["config", "mcp_config.json"]];');
  assert.throws(() => patchAgentResources(moved), /no longer matches/);
  const quoted = source(true); quoted[files[0]] = quoted[files[0]].replace('["config", "mcp_config.json"]', "['config', 'mcp_config.json']");
  assert.throws(() => patchAgentResources(quoted), /no longer matches/);
  const joined = source(true); joined[files[0]] = joined[files[0]].replace('["config", "mcp_config.json"]', '["config/mcp_config.json"]');
  assert.throws(() => patchAgentResources(joined), /no longer matches/);
  // Releases before 0.1.12 have no list, and pass only without a raw link.
  const early = source(false); early[files[0]] = early[files[0]].replace(list(false), '');
  assert.ok(patchAgentResources(early)[files[0]].includes('linkAntigravityUserResources'));
  early[files[0]] += '\nconst raw = ["config", "mcp_config.json"];';
  assert.throws(() => patchAgentResources(early), /no longer matches/);
});

test('Antigravity keeps newer copied config rules while still dropping the raw MCP link', () => {
  const call = `  yield* linkAntigravityUserConfig({
    profileDirectory: geminiHome,
    userHome,
    platform,
    linkSkillDirectories: skillsSync !== "synced",
  });`;
  const auth = `import * as NodeFSP from "node:fs/promises";
const antigravityUserConfigFiles = [
  ["AGENTS.md"],
  ["GEMINI.md"],
  ["config", "AGENTS.md"],
  ["config", "GEMINI.md"],
  ["config", "mcp_config.json"],
] as const;
${call}`;
  const result = patchAgentResources({
    [files[0]]: auth,
    [files[1]]: 'import * as CursorAgentSdk from "./CursorAgentSdk.ts";\n.open({ ...input, options: { ...input.options, apiKey } })',
  })[files[0]];
  assert.ok(result.includes('  ["GEMINI.md"],\n  ["config", "AGENTS.md"],\n  ["config", "GEMINI.md"],\n] as const;'));
  assert.doesNotMatch(result, /mcp_config\.json/);
  assert.throws(() => patchAgentResources({
    [files[0]]: auth.replace('  ["config", "mcp_config.json"],\n', '  ["config", "mcp_config.json"],\n  ["config", "mcp_config.json"],\n'),
    [files[1]]: 'import * as CursorAgentSdk from "./CursorAgentSdk.ts";\n.open({ ...input, options: { ...input.options, apiKey } })',
  }), /no longer matches/);
});

test('Antigravity keeps the nightly skill directory fallback and filters the raw MCP link', () => {
  const call = `  yield* linkAntigravityUserConfig({
    profileDirectory: geminiHome,
    userHome,
    platform,
    linkSkillDirectories: skillsSync !== "synced",
  });`;
  const auth = `import * as NodeFSP from "node:fs/promises";
const antigravityUserConfigFiles = [
  ["AGENTS.md"],
  ["GEMINI.md"],
  ["config", "mcp_config.json"],
] as const;
${call}`;
  const patch = text => patchAgentResources({
    [files[0]]: text,
    [files[1]]: 'import * as CursorAgentSdk from "./CursorAgentSdk.ts";\n.open({ ...input, options: { ...input.options, apiKey } })',
  })[files[0]];
  const result = patch(auth);
  assert.ok(result.includes(call + '\n  yield* Effect.tryPromise({'));
  assert.ok(result.includes('  ["GEMINI.md"],\n] as const;'));
  assert.doesNotMatch(result, /mcp_config\.json/);
  assert.throws(() => patch(auth.replace('!== "synced"', '=== "failed"')), /no longer matches/);
  assert.throws(() => patch(auth + '\n' + call), /no longer matches/);
  assert.throws(() => patch(auth + '\nconst extra = "mcp_config.json";'), /no longer matches/);
});
