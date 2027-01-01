// "Ask before use": nothing runs without a clear yes from T3 Code.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCredentialStore } from '../docker/setup/credentials.mjs';
import { approvalSocket, canAsk, commandText, requireApproval, shownText } from '../docker/setup/credentials/approval.mjs';

const CLI = fileURLToPath(new URL('../docker/setup/credentials/cli.mjs', import.meta.url));
const secret = 'fixture-approval-secret-123';
const token = { id: 'production-db', type: 'token', ask: true, revision: 'a'.repeat(16), fields: {}, env: {}, secrets: { token: secret } };
const inThread = { T3CODE_THREAD_ID: 'thread:one' };
const quiet = { env: inThread, notify() {} };
const say = (text, exact = [text]) => ({ show: mask => mask(text), exact });

/** A home with a Vault, and a stand-in for the T3 Code patch that gives `answer`. */
async function sandbox(t, answer) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 't3-vault-ask-')), home = path.join(root, 'home'), run = path.join(root, 'run'), asked = [];
  await fs.mkdir(home); await fs.mkdir(run, { mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, T3CODE_HOME: path.join(home, '.t3'), T3_RUN_DIR: run };
  if (answer) {
    const server = http.createServer(async (request, response) => {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      asked.push(JSON.parse(Buffer.concat(chunks))); const status = await answer(asked.length, asked.at(-1));
      if (status === null) return request.socket.destroy();
      response.end(JSON.stringify({ status }));
    });
    await new Promise(resolve => server.listen(approvalSocket(env), resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  }
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cli = (args, { extra = inThread, input } = {}) => new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...env, ...extra }, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let out = '', err = ''; child.stdout.on('data', chunk => { out += chunk; }); child.stderr.on('data', chunk => { err += chunk; });
    child.once('close', code => resolve({ code, out, err })); if (input !== undefined) child.stdin.end(input);
  });
  const directory = path.join(env.T3CODE_HOME, 'server-credentials'), store = createCredentialStore({ directory, home });
  const save = credential => store.save({ credential, create: true }).then(saved => saved.credential);
  return { root, home, env, asked, cli, directory, store, save };
}
const file = s => JSON.parse(s);

test('the setting is saved, kept by edits that do not mention it, and changes the file version only while in use', async t => {
  const s = await sandbox(t), stored = async () => file(await fs.readFile(path.join(s.directory, 'credentials.json'), 'utf8'));
  const plain = await s.save({ ...token, ask: false });
  assert.equal(plain.ask, undefined); assert.equal((await stored()).version, 3);
  const on = (await s.store.save({ credential: { id: token.id, type: 'token', ask: true }, revision: plain.revision })).credential;
  assert.equal(on.ask, true); assert.notEqual(on.revision, plain.revision, 'an earlier answer must not count for the changed credential');
  assert.equal((await stored()).version, 4, 'an image that does not know the setting must refuse, not ignore it');
  const kept = (await s.store.save({ credential: { id: token.id, type: 'token', secrets: { token: 'replaced-secret-value' } }, revision: on.revision })).credential;
  assert.equal(kept.ask, true); assert.equal((await s.store.forUse(token.id)).ask, true);
  await assert.rejects(s.store.save({ credential: { id: token.id, type: 'token', ask: 'no' }, revision: kept.revision }), { code: 'invalid' });
  await s.store.save({ credential: { id: token.id, type: 'token', ask: false }, revision: kept.revision });
  assert.equal((await stored()).version, 3); assert.equal((await s.store.forUse(token.id)).ask, undefined);
});

test('a credential that does not ask is used without a question', async () => {
  await requireApproval([{ ...token, ask: undefined }], say('true'), { ...quiet, ask: () => assert.fail('asked') });
});

test('one question names every credential that asks, and shows the command without secrets', async () => {
  let sent;
  const other = { ...token, id: 'billing-api', revision: 'b'.repeat(16) }, free = { ...token, id: 'free', ask: undefined, secrets: { token: 'another-saved-secret' } };
  await requireApproval([token, free, other, token], say(`curl -H ${secret} -d another-saved-secret`), { ...quiet, env: { ...inThread, OPENCODE_SESSION_ID: 'ses_1' }, ask: async body => { sent = body; return { status: 'allowed' }; } });
  assert.deepEqual(sent.uses, [{ name: 'production-db', revision: 'a'.repeat(16) }, { name: 'billing-api', revision: 'b'.repeat(16) }]);
  assert.equal(sent.threadId, 'thread:one'); assert.deepEqual(sent.session, { driver: 'opencode', id: 'ses_1' });
  assert.equal(sent.prompt, 'curl -H [redacted] -d [redacted]');
  assert.match(sent.reason, /production-db \(API token\) and billing-api \(API token\)/);
  await requireApproval([token], say('true'), { ...quiet, env: { CURSOR_CONVERSATION_ID: 'agent-1' }, ask: async body => { sent = body; return { status: 'allowed' }; } });
  assert.deepEqual(sent.session, { driver: 'cursor', id: 'agent-1' }); assert.equal(sent.threadId, undefined);
});

test('anything but yes stops the command, and says what to do next', async () => {
  for (const [status, code, message] of [['denied', 'approval-denied', /Don't try again/], ['waiting', 'approval-waiting', /run this same command again/], ['unavailable', 'approval-unavailable', /no running chat/],
    ['ended', 'approval-ended', /nothing ran/], ['failed', 'approval-ended', /nothing ran/], [undefined, 'approval-ended', /nothing ran/], ['ALLOWED', 'approval-ended', /nothing ran/]]) {
    await assert.rejects(requireApproval([token], say('true'), { ...quiet, ask: async () => ({ status }) }), error => { assert.equal(error.code, code, String(status)); assert.match(error.message, message); return true; });
  }
  await assert.rejects(requireApproval([token], say('true'), { ...quiet, ask: async () => null }), { code: 'approval-unavailable', message: /can't ask.*Setup → Updates/ });
  await assert.rejects(requireApproval([token], say('true'), { ...quiet, env: {}, ask: () => assert.fail('asked outside a chat') }), { code: 'approval-unavailable' });
});

test('the card shows what would run, and nothing in it can hide or reorder text', () => {
  assert.equal(commandText(['psql', '-c', 'select 1', "it's", '']), `psql -c 'select 1' 'it'\\''s' ''`);
  assert.equal(shownText('a\u202eb\u200bc\x1b[2Jd\re\u{e0041}'), 'a\\u{202e}b\\u{200b}c\\u{1b}[2Jd\\u{d}e\\u{e0041}');
  assert.equal(shownText('two\nlines\tkept'), 'two\nlines\tkept');
  const long = shownText('start ' + 'x'.repeat(9000) + ' rm -rf /');
  assert.match(long, /^\[Too long to show in full: \d+ characters are left out\]\nstart /); assert.match(long, / rm -rf \/$/); assert(long.length < 6200);
});

test('run, ssh, http and use-key all ask, and do nothing when the answer is no', async t => {
  const s = await sandbox(t, () => 'denied'), marker = path.join(s.root, 'ran');
  await s.save(token); let calls = 0;
  const api = http.createServer((request, response) => { calls++; response.end('{}'); }); await new Promise(resolve => api.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => api.close(resolve)));
  await s.save({ ...token, id: 'billing-api', fields: { baseUrl: `http://127.0.0.1:${api.address().port}/v1/` } });
  await s.save({ id: 'prod', type: 'ssh', ask: true, fields: { host: '127.0.0.1', port: 1, username: 'deploy', auth: 'password' }, secrets: { password: secret } });
  for (const [args, prompt, input] of [[['run', 'production-db', '--', 'touch', marker], `touch ${marker}`], [['http', 'billing-api', 'POST', 'refunds', '--stdin'], `POST http://127.0.0.1:${api.address().port}/v1/refunds\n\n{"amount":5}`, '{"amount":5}'],
    [['ssh', 'prod', '--', 'systemctl', 'stop', 'app'], 'On deploy@127.0.0.1:1:\nsystemctl stop app'], [['use-key', 'prod'], 'Sign in to 127.0.0.1 with the saved password, add a new key there, then delete the password']]) {
    const before = s.asked.length, answer = await s.cli(args, { input });
    assert.equal(answer.code, 1, args[0]); assert.match(answer.err, /The user didn't allow/); assert.equal((answer.out + answer.err).includes(secret), false);
    assert.equal(s.asked.length, before + 1, args[0]); assert.equal(s.asked.at(-1).prompt, prompt);
  }
  await assert.rejects(fs.access(marker)); assert.equal(calls, 0);
});

test('a yes runs the command once, and a credential changed while deciding needs a new answer', async t => {
  const s = await sandbox(t, async count => {
    if (count === 2) { const current = (await s.store.public(token.id)).revision; await s.store.save({ credential: { id: token.id, type: 'token', secrets: { token: 'changed-during-the-wait' } }, revision: current }); }
    return 'allowed';
  });
  await s.save({ ...token, env: { token: 'PROD_TOKEN' } });
  const args = ['run', 'production-db', '--', process.execPath, '-e', 'process.stdout.write("ran " + process.env.PROD_TOKEN)'];
  assert.deepEqual(await s.cli(args), { code: 0, out: 'ran [redacted]', err: '' });
  const changed = await s.cli(args); assert.equal(changed.code, 1); assert.equal(changed.out, ''); assert.match(changed.err, /changed while the user was deciding/);
});

test('without T3 Code listening, or if it stops while waiting, nothing runs', async t => {
  const s = await sandbox(t); await s.save(token);
  assert.equal(await canAsk(s.env), false);
  const missing = await s.cli(['run', 'production-db', '--', 'echo', 'ran']); assert.equal(missing.code, 1); assert.equal(missing.out, ''); assert.match(missing.err, /this version of T3 Code can't ask/);
  const terminal = await s.cli(['run', 'production-db', '--', 'echo', 'ran'], { extra: {} }); assert.equal(terminal.out, ''); assert.match(terminal.err, /no running chat to ask in/);
  const d = await sandbox(t, () => null); await d.save(token); assert.equal(await canAsk(d.env), true);
  const dropped = await d.cli(['run', 'production-db', '--', 'echo', 'ran']); assert.equal(dropped.out, ''); assert.match(dropped.err, /stopped asking/);
});

test('agents can turn it on and see it, and it takes plain ssh away', async t => {
  const s = await sandbox(t, () => 'allowed'), source = path.join(s.root, 'secret'); await fs.writeFile(source, secret, { mode: 0o600 });
  assert.match((await s.cli(['add', 'production-db', '--ask', '--secret-file', source])).out, /asked in the chat before each use/);
  assert.equal((await s.store.public('production-db')).ask, true);
  const key = { type: 'ssh', fields: { host: '192.0.2.1', port: 22, username: 'deploy', auth: 'key', publicKey: 'ssh-ed25519 AAAA' }, secrets: { privateKey: 'fixture-key\n' } };
  await s.save({ ...key, id: 'asks', ask: true }); await s.save({ ...key, id: 'plain' });
  const config = await fs.readFile(path.join(s.directory, 'ssh_config'), 'utf8'); assert.match(config, /^Host plain$/m); assert.doesNotMatch(config, /asks/);
  assert.deepEqual(await fs.readdir(path.join(s.directory, 'keys')), ['plain']);
  const listed = (await s.cli(['list'])).out; assert.match(listed, /asks .*\(asks the user before each use\)/); assert.match(listed, /use: t3-vault ssh asks -- <command>/); assert.match(listed, /use: ssh plain <command>/);
  assert.match((await s.cli(['show', 'asks'])).out, /asks before use: yes/);
  // An allowed command still gets the name for scp and git, through a config that goes with it.
  const inside = await s.cli(['run', 'asks', '--', 'sh', '-c', 'ssh -G asks | grep -E "^(hostname|user|identityfile) "; dirname "$(command -v ssh)"']);
  assert.match(inside.out, /^user deploy$/m); assert.match(inside.out, /^hostname 192\.0\.2\.1$/m); assert.match(inside.out, /^identityfile .*\/ssh\/keys\/asks$/m);
  await assert.rejects(fs.access(inside.out.trim().split('\n').at(-1)), 'the temporary config is gone');
});

test('input sent to a command is on the card, and still reaches the command whole', async t => {
  const s = await sandbox(t, () => 'allowed'); await s.save(token);
  const script = 'delete from orders;\n' + 'x'.repeat(200_000) + '\n';
  const counted = await s.cli(['run', 'production-db', '--', 'wc', '-c'], { input: script });
  assert.equal(counted.out.trim(), String(script.length)); assert.match(s.asked[0].prompt, /wc -c\n\nInput:\ndelete from orders;/); assert(s.asked[0].prompt.length < 16_000);
  assert.equal((await s.cli(['run', 'production-db', '--', 'cat'], { input: 'short\n' })).out, 'short\n'); assert.equal(s.asked[1].prompt, 'cat\n\nInput:\nshort\n');
  await s.cli(['run', 'production-db', '--', 'true']); assert.equal(s.asked[2].prompt, 'true', 'no input, nothing said about it');
  assert.equal((await s.cli(['run', 'production-db', '--', 'true'], { input: '' })).code, 0); assert.equal(s.asked[3].prompt, 'true');
});

test('an input that stays open is mentioned, and never keeps t3-vault running', async t => {
  const s = await sandbox(t, () => 'allowed'); await s.save(token);
  const child = spawn(process.execPath, [CLI, 'run', 'production-db', '--', 'echo', 'done'], { env: { ...s.env, ...inThread }, stdio: ['pipe', 'pipe', 'inherit'] });
  let out = ''; child.stdout.on('data', chunk => { out += chunk; });
  const code = await new Promise((resolve, reject) => { const timer = setTimeout(() => { child.kill(); reject(new Error('still running')); }, 10_000); child.once('close', value => { clearTimeout(timer); resolve(value); }); });
  assert.equal(code, 0); assert.equal(out, 'done\n'); assert.match(s.asked[0].prompt, /^echo done\n\n\[It can also read input that isn't shown here\]$/);
});

test('a retry only matches the very same operation, however alike the cards look', async t => {
  const s = await sandbox(t, () => 'allowed'); await s.save({ ...token, fields: { baseUrl: 'http://127.0.0.1:9/v1/' } });
  const other = path.join(s.root, 'other'); await fs.mkdir(other);
  const body = amount => JSON.stringify({ pad: 'x'.repeat(5000), amount, tail: 'y'.repeat(5000) });
  const last = async (args, options) => { await s.cli(args, options); return s.asked.at(-1); };
  const http = amount => last(['http', 'production-db', 'POST', 'refunds', '--stdin'], { input: body(amount) });
  const small = await http(5), large = await http(9);
  assert.equal(small.prompt, large.prompt, 'the difference falls in the part that is left out'); assert.notEqual(small.operation, large.operation); assert.equal((await http(5)).operation, small.operation);
  const run = (names, command, options) => last(['run', names, '--', ...command], options);
  const base = await run('production-db', ['echo', 'a b']), seen = [base.operation];
  assert.equal((await run('production-db', ['echo', 'a b'])).operation, base.operation);
  for (const different of [await run('production-db=OTHER', ['echo', 'a b']), await run('production-db', ['echo', 'a', 'b']), await run('production-db', ['echo', 'a b'], { input: 'text' }), await run('production-db', ['echo', 'a b'], { input: 'texT' })]) { assert(!seen.includes(different.operation)); seen.push(different.operation); }
  assert.match((await run('production-db=OTHER', ['true'])).reason, /production-db \(API token\) as OTHER/);
  assert.match(base.reason, new RegExp(`in ${process.cwd().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`));
  const get = await last(['http', 'production-db', 'GET', 'x']), alike = await run('production-db', ['GET', 'http://127.0.0.1:9/v1/x']);
  assert.equal(get.prompt, alike.prompt); assert.notEqual(get.operation, alike.operation);
  // The credential, not only its name, is part of what was asked.
  const before = (await s.store.public(token.id)).revision; await s.store.save({ credential: { id: token.id, type: 'token', description: 'edited' }, revision: before });
  assert.notEqual((await run('production-db', ['echo', 'a b'])).operation, base.operation);
  assert.equal(base.repeatable, true);
});

test('saved values stay off the card through quoting, and short ones too', async t => {
  const s = await sandbox(t, () => 'denied'), value = "it's-a-secret-value";
  await s.save({ ...token, secrets: { token: value } }); await s.save({ ...token, id: 'pin', secrets: { token: 'q7z' } });
  await s.cli(['run', 'production-db', 'pin', '--', 'login', value, '--pin', 'q7z'], { input: `${value}\nq7z\n` });
  await s.cli(['run', 'pin=q7z', '--', 'true']); assert.match(s.asked.at(-1).reason, /pin \(API token\) as \[redacted\]/);
  await s.save({ ...token, id: 'api', fields: { baseUrl: 'http://127.0.0.1:9/' } }); await s.cli(['http', 'api', secret, 'x']); assert.equal(s.asked.at(-1).prompt, '[redacted] http://127.0.0.1:9/x');
  const { prompt } = s.asked[0]; assert.equal(prompt, "login '[redacted]' --pin '[redacted]'\n\nInput:\n[redacted]\n[redacted]\n");
});

test('an SSH credential replaced after the yes never connects', async t => {
  const key = { id: 'prod', type: 'ssh', ask: true, fields: { host: '127.0.0.1', port: 1, username: 'deploy', auth: 'password' }, secrets: { password: secret } };
  const s = await sandbox(t), { createCredentialsService } = await import('../docker/setup/credentials/service.mjs');
  const saved = await s.save(key); const contacted = [];
  const service = createCredentialsService({ store: s.store, usage: { annotate: async credentials => ({ credentials }), invalidate() {} }, ssh: async credential => { contacted.push(credential.id); return { ok: true }; } });
  await s.store.save({ credential: { ...key, fields: { ...key.fields, username: 'root' } }, revision: saved.revision });
  await assert.rejects(service.pinFirstUse('prod', saved.revision), { code: 'changed' });
  await s.store.trust({ id: 'prod', revision: (await s.store.public('prod')).revision, key: (await import('./fixtures/credential-keys.mjs')).credentialKey() });
  await assert.rejects(service.installKey({ id: 'prod', revision: saved.revision }), { code: 'changed' });
  assert.deepEqual(contacted, []);
});

test('turning it on fails, and changes nothing, if plain ssh cannot be taken away', async t => {
  const s = await sandbox(t), { createCredentialIO } = await import('../docker/setup/credentials/io.mjs');
  let broken = false;
  const io = createCredentialIO({ directory: s.directory, effects: { ...fs, rm: async (target, options) => { if (broken && target.endsWith('/keys/prod')) throw new Error('injected'); return fs.rm(target, options); } } });
  const store = createCredentialStore({ directory: s.directory, home: s.home, io });
  const key = { id: 'prod', type: 'ssh', fields: { host: '192.0.2.1', port: 22, username: 'deploy', auth: 'key', publicKey: 'ssh-ed25519 AAAA' }, secrets: { privateKey: 'fixture-key\n' } };
  const { credential } = await store.save({ credential: key, create: true }); broken = true;
  await assert.rejects(store.save({ credential: { ...key, ask: true }, revision: credential.revision }));
  assert.equal((await store.public('prod')).ask, undefined, 'it does not claim to ask while plain ssh still works');
  broken = false; await store.save({ credential: { ...key, ask: true }, revision: credential.revision });
  await assert.rejects(fs.access(path.join(s.directory, 'keys/prod'))); assert.doesNotMatch(await fs.readFile(path.join(s.directory, 'ssh_config'), 'utf8'), /Host prod/);
});

test('a terminal someone can type into never matches an earlier yes', async t => {
  const s = await sandbox(t, () => 'allowed'); await s.save(token);
  const inTerminal = () => new Promise(resolve => { const child = spawn('script', ['-qec', `'${process.execPath}' '${CLI}' run production-db -- echo done`, '/dev/null'], { env: { ...s.env, ...inThread, SHELL: '/bin/sh' }, stdio: ['ignore', 'pipe', 'inherit'] }); let out = ''; child.stdout.on('data', chunk => { out += chunk; }); child.once('close', code => resolve({ code, out })); });
  const first = await inTerminal(); assert.equal(first.code, 0); assert.match(first.out, /done/); await inTerminal(); await s.cli(['run', 'production-db', '--', 'echo', 'done']);
  const [a, b, piped] = s.asked; assert.equal(a.repeatable, false); assert.notEqual(a.operation, b.operation); assert.notEqual(a.operation, piped.operation); assert.equal(piped.repeatable, true);
  assert.match(a.prompt, /can also read input that isn't shown here/); assert(a.waitMs > piped.waitMs);
});
