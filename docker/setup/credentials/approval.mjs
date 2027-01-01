// Asks the person in the chat before a command uses a credential saved with
// "Ask before use". T3 Code shows the card itself (runtime/patches/
// container-approvals), so this works for every agent and in every access mode.
// Anything but a clear yes stops the command.
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { CredentialError } from './errors.mjs';
import { REDACTED, maskValues } from './redact.mjs';
import { secretValues } from './deliver.mjs';
import { callerThread } from './state.mjs';
import { TYPES } from './types.mjs';

// Agents' shells often stop a command after two minutes, so end before that and
// say what to do. Running the same command again picks up the same card.
const WAIT_MS = 100_000;
// Nothing can come back to a card that no later command matches, so wait longer.
const WAIT_ONCE_MS = 10 * 60_000;
const SHOWN = 6000;
// Agents that share one process between chats can't name the chat, only their own session.
const SESSIONS = [['opencode', 'OPENCODE_SESSION_ID'], ['cursor', 'CURSOR_CONVERSATION_ID']];
const callerSession = env => {
  const found = SESSIONS.find(([, name]) => /^[\w:.-]{1,128}$/.test(env[name] ?? ''));
  return found ? { driver: found[0], id: env[found[1]] } : null;
};
export const approvalSocket = (env = process.env) => path.join(env.T3_RUN_DIR || path.join(env.T3CODE_HOME || path.join(env.HOME || '/home/t3', '.t3'), 'run'), 'approvals.sock');

// The card is the only thing someone reads before saying yes. Characters that
// could hide or reorder part of a command are spelled out.
const HIDDEN = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb]|[\u{e0000}-\u{e0fff}]/gu;
const plain = text => text.toWellFormed().replace(HIDDEN, character => `\\u{${character.codePointAt(0).toString(16)}}`);
const quote = word => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
export const commandText = words => words.map(quote).join(' ');
export function shownText(text) {
  const shown = plain(text);
  if (shown.length <= SHOWN) return shown;
  return `[Too long to show in full: ${shown.length - SHOWN} characters are left out]\n${shown.slice(0, SHOWN - 1500)}\n[…]\n${shown.slice(-1500)}`;
}
const listed = names => new Intl.ListFormat('en').format(names);

/** Whether T3 Code is listening for these questions. */
export const canAsk = (env = process.env) => new Promise(resolve => {
  const probe = net.connect(approvalSocket(env));
  const done = value => { probe.destroy(); resolve(value); };
  probe.once('connect', () => done(true)); probe.once('error', () => done(false)); probe.setTimeout(1000, () => done(false));
});

/** Sends one question and resolves to T3 Code's answer, or null when nothing is listening. */
function send(body, { socketPath, signal }) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, method: 'POST', path: '/', headers: { 'content-type': 'application/json' }, signal }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', () => resolve({ status: 'ended' }));
      response.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve({ status: 'failed' }); } });
    });
    request.on('error', error => {
      if (signal?.aborted) reject(error);
      // A connection that drops after it was made means T3 Code stopped while waiting.
      else resolve(['ENOENT', 'ECONNREFUSED', 'EACCES'].includes(error.code) ? null : { status: 'ended' });
    });
    request.end(JSON.stringify(body));
  });
}

/**
 * Returns once every credential may be used for `action`, and throws otherwise.
 *
 * `action.show` writes what the card says, given a function that hides saved values.
 * `action.exact` holds everything about the command, because the card may shorten or
 * hide parts: an answer only counts for a command that matches all of it. Without
 * `exact`, no other command matches, not even the same one again.
 */
export async function requireApproval(credentials, action, { env = process.env, notify = text => process.stderr.write(text + '\n'), ask = send, signal } = {}) {
  const asking = [...new Map(credentials.filter(credential => credential.ask).map(credential => [credential.id, credential])).values()];
  if (!asking.length) return;
  const names = listed(asking.map(credential => credential.id)), one = asking.length === 1;
  const threadId = callerThread(env), session = callerSession(env);
  const nobody = () => new CredentialError(`${names} ${one ? 'asks' : 'ask'} before each use, and there's no running chat to ask in. Use ${one ? 'it' : 'them'} from an agent's chat, or ask the user to turn off Ask before use in Setup → Vault.`, 409, 'approval-unavailable');
  if (!threadId && !session) throw nobody();
  // Values are hidden before the text is put together, where quoting would disguise them.
  // Short ones count here too: a card is kept in the thread.
  const masks = maskValues(credentials.flatMap(secretValues), { minimumLength: 3 });
  const mask = text => masks.reduce((shown, value) => shown.replaceAll(value, REDACTED), String(text));
  const where = action.directory ? ` in ${shownText(mask(action.directory))}` : '';
  const body = {
    ...(threadId ? { threadId } : {}), ...(session ? { session } : {}),
    uses: asking.map(credential => ({ name: credential.id, revision: credential.revision })),
    prompt: shownText(action.show(mask)),
    operation: action.exact === undefined ? randomUUID() : createHash('sha256').update(JSON.stringify(action.exact)).digest('hex'),
    repeatable: action.exact !== undefined,
    reason: `Uses ${listed(asking.map(credential => `${credential.id} (${TYPES[credential.type].label})${action.names?.[credential.id] ? ` as ${mask(action.names[credential.id])}` : ''}`))}${where}. To stop asking, change ${one ? 'it' : 'them'} in Setup → Vault.`.slice(0, 2000),
    waitMs: action.exact === undefined ? WAIT_ONCE_MS : WAIT_MS,
  };
  // Said only if there is a wait, so a use that was already allowed stays quiet.
  const waiting = setTimeout(() => notify(`Waiting for the user to allow ${names} in the chat.`), 1500);
  let answer;
  try { answer = await ask(body, { socketPath: approvalSocket(env), signal }); }
  finally { clearTimeout(waiting); }
  if (answer === null) throw new CredentialError(`${names} ${one ? 'asks' : 'ask'} before each use, but this version of T3 Code can't ask. Tell the user to update it in Setup → Updates.`, 409, 'approval-unavailable');
  if (answer.status === 'allowed') return;
  if (answer.status === 'denied') throw new CredentialError(`The user didn't allow ${names} for this. Don't try again or get the secret another way. Ask them what to do instead.`, 403, 'approval-denied');
  if (answer.status === 'waiting') throw new CredentialError(`The user hasn't answered yet. Tell them you need ${names}, and ${body.repeatable ? 'run this same command again to keep waiting. The card stays open until your turn ends' : 'run this again to ask again'}.`, 409, 'approval-waiting');
  if (answer.status === 'unavailable') throw nobody();
  throw new CredentialError(`T3 Code stopped asking before the user answered, so nothing ran. Run this again if it's still needed.`, 409, 'approval-ended');
}
