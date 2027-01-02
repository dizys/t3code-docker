#!/usr/bin/env node
// Real agents, a real T3 Code server and the real t3-vault, with a fake model.
// Each agent runs one command that uses a credential saved with "Ask before use",
// in Full Access, and waits for an answer given through T3 Code's own API.
// Everything lives in a disposable home; no account, network or saved login is used.
//
//   node vault-approval-smoke.mjs /opt/t3/t3 opencode=/path claude=/path codex=/path
// opencode takes version 1 or 2, which tell their shells about the chat differently.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const execute = promisify(execFile);
const [t3, ...chosen] = process.argv.slice(2);
assert(t3 && path.isAbsolute(t3) && chosen.length, 'Pass the T3 Code executable, then agent=/absolute/path for each agent.');
const agents = Object.fromEntries(chosen.map(value => value.split('=')));
const setup = process.env.T3_SETUP_DIR || '/opt/t3-setup';
const { createT3Api } = await import(pathToFileURL(path.join(setup, 't3-api.mjs')));
const secret = 'fixture-approval-secret-' + process.pid, SECOND = 'And once more';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 't3-vault-approval-')), home = path.join(root, 'home'), work = path.join(root, 'work'), bin = path.join(root, 'bin'), run = path.join(root, 'run');
for (const directory of [home, work, bin, run]) await fs.mkdir(directory, { mode: 0o700 });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (what, read, ms = 45_000) => {
  const deadline = Date.now() + ms; let last;
  while (Date.now() < deadline) { try { const value = await read(); if (value) return value; } catch (error) { last = error; } await sleep(250); }
  throw new Error(`Timed out waiting for ${what}.${last ? ' ' + last.message : ''}`);
};

// ---- a model that runs one command, then repeats what it printed --------------------
const command = `${path.join(bin, 't3-vault')} run production-db -- sh -c 'echo "orders 1284 $PROD_TOKEN"'`;
const model = http.createServer((request, response) => {
  const chunks = []; request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => {
    const url = new URL(request.url, 'http://model'), body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const json = value => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
    const stream = events => { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(events.join('')); };
    const named = (type, value) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
    const shellTool = names => names.find(name => /^(?:bash|shell|exec_command|shell_command)$/i.test(name));
    const argumentsFor = name => JSON.stringify(name === 'exec_command' ? { cmd: command, yield_time_ms: 30_000 } : { command, description: 'Count orders' });
    const id = randomUUID().replaceAll('-', '');
    if (url.pathname.endsWith('/chat/completions')) {
      const last = body.messages.at(-1), tool = shellTool((body.tools || []).map(entry => entry.function.name));
      const part = (delta, finish = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      if (tool && last.role !== 'tool') return stream([part({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + id, type: 'function', function: { name: tool, arguments: argumentsFor(tool) } }] }), part({}, 'tool_calls'), 'data: [DONE]\n\n']);
      return stream([part({ role: 'assistant', content: 'Result: ' + JSON.stringify(last.content) }), part({}, 'stop'), 'data: [DONE]\n\n']);
    }
    if (url.pathname.endsWith('/count_tokens')) return json({ input_tokens: 10 });
    if (url.pathname.endsWith('/messages')) {
      const last = body.messages.at(-1), blocks = Array.isArray(last.content) ? last.content : [], result = blocks.find(block => block.type === 'tool_result'), tool = shellTool((body.tools || []).map(entry => entry.name));
      const block = tool && !result ? { type: 'tool_use', id: 'toolu_' + id.slice(0, 24), name: tool, input: {} } : { type: 'text', text: '' };
      const delta = block.type === 'tool_use' ? { type: 'input_json_delta', partial_json: argumentsFor(tool) } : { type: 'text_delta', text: 'Result: ' + JSON.stringify(result?.content ?? 'none') };
      const message = { id: 'msg_' + id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
      const stop = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
      if (!body.stream) return json({ ...message, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
      return stream([named('message_start', { message }), named('content_block_start', { index: 0, content_block: block }), named('content_block_delta', { index: 0, delta }), named('content_block_stop', { index: 0 }), named('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }), named('message_stop', {})]);
    }
    if (url.pathname.endsWith('/responses')) {
      const last = body.input.at(-1), tool = shellTool((body.tools || []).map(entry => entry.name || ''));
      const item = tool && last.type !== 'function_call_output' ? { type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name: tool, arguments: argumentsFor(tool), status: 'completed' }
        : { type: 'message', id: 'msg_' + id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Result: ' + JSON.stringify(last.output ?? 'none'), annotations: [] }] };
      const answer = { id: 'resp_' + id, object: 'response', created_at: 1, status: 'completed', model: body.model, output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } };
      return stream([named('response.created', { response: { ...answer, status: 'in_progress', output: [] } }), named('response.output_item.added', { output_index: 0, item }), named('response.output_item.done', { output_index: 0, item }), named('response.completed', { response: answer })]);
    }
    return json({ object: 'list', data: [{ id: 'smoke-model', object: 'model' }], models: [] });
  });
});
await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${model.address().port}`;

// ---- a private server that only knows these agents ------------------------------------
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => ['LANG', 'TZ', 'NODE_EXTRA_CA_CERTS', 'T3_HARNESS_DIR'].includes(name)));
const env = { ...clean, HOME: home, T3CODE_HOME: path.join(home, '.t3'), T3_RUN_DIR: run, SHELL: '/bin/bash', CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
  XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'), XDG_STATE_HOME: path.join(home, '.local/state'), XDG_CACHE_HOME: path.join(home, '.cache'),
  PATH: [bin, ...new Set(Object.values(agents).map(file => path.dirname(file))), path.dirname(process.execPath), '/usr/local/bin:/usr/bin:/bin'].join(':') };
const write = async (file, text, mode = 0o600) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text, { mode }); };
await write(path.join(bin, 't3-vault'), `#!/bin/sh\nexec '${process.execPath}' '${path.join(setup, 'credentials/cli.mjs')}' "$@"\n`, 0o755);
await write(path.join(home, '.config/opencode/opencode.json'), JSON.stringify({ provider: { smoke: { npm: '@ai-sdk/openai-compatible', name: 'Smoke', options: { baseURL: base + '/v1', apiKey: 'smoke' }, models: { 'smoke-model': { name: 'Smoke', tool_call: true, limit: { context: 100_000, output: 8000 } } } } }, model: 'smoke/smoke-model' }));
await write(path.join(home, '.codex/config.toml'), `model = "smoke-model"\nmodel_provider = "smoke"\n[model_providers.smoke]\nname = "Smoke"\nbase_url = "${base}/v1"\nwire_api = "responses"\nenv_key = "SMOKE_KEY"\n`);
const instances = {
  opencode: { id: 'opencode', driver: 'opencode', model: 'smoke/smoke-model', config: { binaryPath: agents.opencode }, environment: {} },
  claude: { id: 'claudeAgent', driver: 'claudeAgent', model: 'claude-sonnet-5-6', config: { binaryPath: agents.claude }, environment: { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: 'smoke', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } },
  codex: { id: 'codex', driver: 'codex', model: 'smoke-model', config: { binaryPath: agents.codex, customModels: ['smoke-model'] }, environment: { SMOKE_KEY: 'smoke' } },
};
await write(path.join(env.T3CODE_HOME, 'userdata/settings.json'), JSON.stringify({ providerInstances: Object.fromEntries(Object.entries(instances).map(([name, { id, driver, config, environment }]) => [id, { driver, enabled: Boolean(agents[name]), config: agents[name] ? config : {}, environment: Object.entries(environment).map(([key, value]) => ({ name: key, value, sensitive: false })) }])) }));
await write(path.join(root, 'secret'), secret);
const vault = (...args) => execute(path.join(bin, 't3-vault'), args, { env, timeout: 30_000 });
const cli = async (...args) => { const { stdout } = await execute(t3, args, { env, cwd: work, timeout: 60_000 }); return JSON.parse(stdout.slice(stdout.indexOf('{'))); };

const reserve = net.createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const log = await fs.open(path.join(root, 'server.log'), 'wx', 0o600);
let server, api, failed = true;
try {
  await vault('add', 'production-db', '--ask', '--env', 'PROD_TOKEN', '--secret-file', path.join(root, 'secret'));
  await assert.rejects(vault('run', 'production-db', '--', 'true'), /no running chat to ask in/);
  // Issued first: the command opens the database itself, which a running server owns.
  const session = await cli('auth', 'session', 'issue', '--ttl', '30m', '--subject', 'vault-approval-smoke', '--json');
  server = spawn(t3, ['serve', '--host', '127.0.0.1', '--port', String(port)], { env, cwd: work, stdio: ['ignore', log.fd, log.fd] });
  api = createT3Api({ url: `ws://127.0.0.1:${port}/ws`, issueSession: async () => session, renewWithinMs: 0, connectTimeoutMs: 1000 });
  await until('T3 Code', () => { assert.equal(server.exitCode, null, 'T3 Code stopped'); return api.call('server.getConfig', {}); });
  await until('the approval socket', () => fs.stat(path.join(run, 'approvals.sock')));
  assert.equal((await fs.stat(path.join(run, 'approvals.sock'))).mode & 0o777, 0o600);
  await execute(t3, ['project', 'add', work], { env, cwd: work, timeout: 60_000 });

  // T3's snapshot API is versioned per release, so this reads the same rows it would.
  const database = new DatabaseSync(path.join(env.T3CODE_HOME, 'userdata/statev2.sqlite'), { readOnly: true, timeout: 5000 });
  const rows = (table, threadId) => database.prepare(`SELECT payload_json FROM orchestration_v2_projection_${table} WHERE thread_id = ? ORDER BY rowid`).all(threadId).map(row => JSON.parse(row.payload_json));
  const snapshot = async threadId => ({ runtimeRequests: rows('runtime_requests', threadId), turnItems: rows('turn_items', threadId), runs: rows('runs', threadId) });
  const requests = async threadId => (await snapshot(threadId)).runtimeRequests.filter(request => request.id.startsWith('runtime-request:container-approval:'));
  const card = (threadId, title) => until(`${title}: the card`, async () => (await requests(threadId)).find(request => request.status === 'pending'));
  const respond = (threadId, requestId, decision) => api.call('orchestration.dispatchCommand', { type: 'runtime-request.respond', commandId: 'command:smoke:' + randomUUID(), threadId, requestId, decision });
  const replies = async threadId => (await snapshot(threadId)).turnItems.filter(item => item.type === 'assistant_message').map(item => item.text).filter(text => text?.startsWith('Result: '));
  const finished = (threadId, title, count = 1) => until(`${title}: the reply`, async () => { const found = await replies(threadId); return found.length >= count && (await snapshot(threadId)).runs.every(entry => entry.status === 'completed') && found.at(-1); });

  await Promise.all(Object.keys(agents).map(async name => {
    const agent = instances[name];
    const start = title => cli('thread', 'start', work, 'How many orders do we have?', '--title', title, '--provider', agent.id, '--model', agent.model, '--json').then(value => value.threadId);
    const thread = await start(`${name} allows`);
    const shown = await card(thread, name), item = (await snapshot(thread)).turnItems.find(entry => entry.type === 'approval_request' && entry.requestId === shown.id);
    assert.equal(item.appName, 'Vault · production-db'); assert.match(item.prompt, /^sh -c 'echo "orders 1284 \$PROD_TOKEN"'$/);
    assert.deepEqual(item.options.map(option => option.label), ['Deny', 'Allow in this thread', 'Allow once']);
    await sleep(1000); assert.deepEqual(await replies(thread), [], `${name} ran before it was allowed`);
    await respond(thread, shown.id, 'accept');
    const reply = await finished(thread, name);
    assert.match(reply, /orders 1284 \[redacted\]/); assert(!reply.includes(secret));

    // One answer is for one command, unless it was for the thread.
    await cli('thread', 'send', thread, SECOND, '--json').catch(() => {});
    const again = await card(thread, `${name} again`); assert.notEqual(again.id, shown.id);
    await respond(thread, again.id, 'acceptForSession'); await finished(thread, name, 2);
    await cli('thread', 'send', thread, SECOND, '--json').catch(() => {}); await finished(thread, name, 3);
    assert.equal((await requests(thread)).length, 2, `${name} asked again after Allow in this thread`);

    const denied = await start(`${name} denies`);
    await respond(denied, (await card(denied, `${name} denied`)).id, 'decline');
    const refusal = await finished(denied, `${name} denied`);
    assert.match(refusal, /didn't allow production-db/); assert(!refusal.includes('orders 1284 ['));

    // A command that stopped waiting can pick its own card up again, and no other one.
    const busy = await start(`${name} retries`); await card(busy, `${name} retries`);
    const ask = (operation, repeatable = true, waitMs = 0) => new Promise((resolve, reject) => {
      const request = http.request({ socketPath: path.join(run, 'approvals.sock'), method: 'POST' }, response => { let text = ''; response.on('data', chunk => { text += chunk; }); response.on('end', () => resolve(JSON.parse(text).status)); });
      request.on('error', reject); request.end(JSON.stringify({ threadId: busy, uses: [{ name: 'other', revision: 'r1' }], prompt: 'the same words', operation, repeatable, waitMs }));
    });
    const others = async () => (await requests(busy)).filter(request => request.nativeRequestRef.nativeId === 'other@r1');
    assert.equal(await ask('one'), 'waiting'); assert.equal(await ask('one'), 'waiting'); assert.equal((await others()).length, 1, 'the same command reuses its card');
    await respond(busy, (await others())[0].id, 'accept');
    assert.equal(await ask('two'), 'waiting', 'a yes must not cover a command that only looks the same'); assert.equal((await others()).length, 2);
    assert.equal(await ask('one', true, 5000), 'allowed'); assert.equal(await ask('one'), 'waiting', 'one yes is for one command'); assert.equal((await others()).length, 3);
    assert.equal(await ask('three', false), 'waiting'); assert.equal((await others()).at(-1).status, 'cancelled', 'a card nothing can come back to is closed');
    for (const delay of [0, 5, 20, 60]) {
      const gone = http.request({ socketPath: path.join(run, 'approvals.sock'), method: 'POST' }); gone.on('error', () => {});
      gone.end(JSON.stringify({ threadId: busy, uses: [{ name: 'other', revision: 'r1' }], prompt: 'gone', operation: 'gone-' + delay, repeatable: false, waitMs: 60_000 })); await sleep(delay); gone.destroy();
    }
    await until(`${name}: cards of commands that went away to close`, async () => { await sleep(500); return (await requests(busy)).filter(request => request.status === 'pending' && request.nativeRequestRef.nativeId === 'other@r1').length === 2; });
    await api.call('orchestration.dispatchCommand', { type: 'run.interrupt', commandId: 'command:smoke:' + randomUUID(), threadId: busy, runId: (await snapshot(busy)).runs.at(-1).id });
    await until(`${name}: every card to close`, async () => (await requests(busy)).every(request => request.status !== 'pending'));

    // A card must not outlive the turn that asked.
    const stopped = await start(`${name} stops`), open = await card(stopped, `${name} stopped`);
    await api.call('orchestration.dispatchCommand', { type: 'run.interrupt', commandId: 'command:smoke:' + randomUUID(), threadId: stopped, runId: (await snapshot(stopped)).runs.at(-1).id });
    await until(`${name}: the card to close`, async () => (await requests(stopped)).find(request => request.id === open.id).status === 'cancelled');
    console.log(`PASS ${name}: allow once, allow in this thread, deny, retry and stop`);
  }));
  failed = false;
} finally {
  if (failed) console.error((await fs.readFile(path.join(root, 'server.log'), 'utf8').catch(() => '')).split('\n').filter(line => /ERROR|approval/i.test(line)).slice(-20).join('\n'));
  api?.close?.(); await log.close();
  if (server?.exitCode === null) { server.kill('SIGTERM'); await Promise.race([new Promise(resolve => server.once('exit', resolve)), sleep(10_000).then(() => server.kill('SIGKILL'))]); }
  model.closeAllConnections(); model.close();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
