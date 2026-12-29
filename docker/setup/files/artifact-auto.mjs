import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../atomic-write.mjs';
import { readCappedFile } from '../bounded-read.mjs';

const kinds = new Set(['builds', 'worktrees', 'fixtures', 'benchmarks']);
const validDays = days => days && typeof days === 'object' && !Array.isArray(days) &&
  Object.entries(days).every(([kind, age]) => kinds.has(kind) && Number.isInteger(age) && age >= 1 && age <= 3650);
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
const failure = (code, error) => ({ ok:false, code, error });
const unavailable = () => failure('unavailable', 'Could not read or save automatic cleanup settings.');

async function readJson(file, fallback) {
  try { return JSON.parse((await readCappedFile(fs, file, 4096)).content); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export function createArtifactAuto({ stateDir, service, recordEvent = () => {}, now = Date.now }) {
  const file = path.join(stateDir, 'setup', 'artifact-auto.json');
  const history = path.join(stateDir, 'setup', 'artifact-auto-last.json');
  let running = false, locked = false;

  async function status() {
    try {
      const policy = await readJson(file, { days:{}, revision:'off' });
      const { days, revision } = policy;
      const last = await readJson(history, null);
      if (Object.keys(policy).length !== 2 || !validDays(days) || typeof revision !== 'string' || !revision ||
          (last !== null && (!nonnegative(last.at) || !nonnegative(last.count) ||
            !nonnegative(last.removedBytes) || typeof last.ok !== 'boolean'))) return unavailable();
      return { ok:true, days, revision, last };
    } catch { return unavailable(); }
  }

  async function save(input) {
    if (!validDays(input?.days) || typeof input.revision !== 'string' || Object.keys(input).length !== 2)
      return failure('invalid-options', 'Choose whole days from 1 to 3650 for supported folders.');
    if (locked) return failure('busy', 'Automatic cleanup is busy. Try again shortly.');
    locked = true;
    try {
      const days = { ...input.days };
      const current = await status();
      if (!current.ok) return current;
      if (current.revision !== input.revision)
        return failure('stale-policy', 'Automatic cleanup settings changed. Reload them and try again.');
      const revision = randomUUID();
      await writeJsonAtomic(fs, file, { days, revision });
      recordEvent('files.artifact-auto-settings', Object.keys(days).length ?
        'Updated automatic folder cleanup' : 'Turned off automatic folder cleanup');
      return { ...current, days, revision };
    } catch { return unavailable(); }
    finally { locked = false; }
  }

  async function review({ days, revision }) {
    const plan = await service.run('preview', { days });
    if (plan.ok !== true || plan.partial || !Array.isArray(plan.items) ||
        typeof plan.token !== 'string' || !plan.token) return { ok:false };
    const ids = plan.items.filter(row => Object.hasOwn(days, row.kind) && row.reason === null && !row.manualOnly &&
      (row.kind !== 'worktrees' || row.wholeWorktree === true)).map(row => row.id);
    if (!ids.length) return { ok:true, count:0, removedBytes:0 };
    if (ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) return { ok:false };
    if (locked) return { ok:false };
    locked = true;
    try {
      const current = await status();
      if (!current.ok || current.revision !== revision ||
          JSON.stringify(current.days) !== JSON.stringify(days)) return { ok:false };
      return await service.run('clean', { token:plan.token, ids });
    } finally { locked = false; }
  }

  async function tick() {
    if (running) return failure('busy', 'Automatic cleanup is already running.');
    running = true;
    try {
      const policy = await status();
      if (!policy.ok || !Object.keys(policy.days).length) return policy;
      const result = await review(policy).catch(() => ({ ok:false }));
      const count = nonnegative(result?.count) ? result.count : 0;
      const removedBytes = nonnegative(result?.removedBytes) ? result.removedBytes : 0;
      const last = { at:now(), count, removedBytes, ok:result?.ok === true };
      await writeJsonAtomic(fs, history, last);
      if (count || !last.ok) recordEvent('files.artifact-auto', last.ok ?
        'Automatic folder cleanup finished' : 'Automatic folder cleanup did not finish',
        count + ' folders, ' + removedBytes + ' bytes removed');
      return last;
    } catch { return unavailable(); }
    finally { running = false; }
  }

  return { status, save, tick };
}
