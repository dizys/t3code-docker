import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';

export async function until(label, check, timeout = 90000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const value = await check(); if (value) return value; } catch {}
    await pause(200);
  }
  throw new Error('Timed out: ' + label);
}

export async function connected(tail, boot, afterRun = null, wait = until) {
  let last;
  return wait('full networking and MagicDNS', async () => {
    last = await tail();
    const observed = last?.observation, run = observed?.run;
    return observed?.networking?.state === 'ready' && observed.networking.dns === 'ready'
      && observed.process?.up === true && ['ready', 'running'].includes(observed.state)
      && typeof run?.runId === 'string' && run.runId !== afterRun
      && run.boot === boot && run.revision === last.revision
      && (!afterRun || observed.exit?.runId === afterRun) && last;
  }).catch(error => {
    const { state, process, connection, networking, run, exit } = last?.observation ?? {};
    // Snapshots can contain authentication data. Only report readiness fields.
    error.message += ' ' + JSON.stringify({
      state, up: process?.up, unavailable: process?.unavailable, backend: connection?.state,
      network: networking?.state, dns: networking?.dns, exhausted: last?.restart?.exhausted,
      code: last?.restart?.code, currentBoot: run?.boot === boot, currentRevision: run?.revision === last?.revision,
      newRun: Boolean(run && run.runId !== afterRun), crashRecorded: afterRun ? exit?.runId === afterRun : undefined,
    });
    throw error;
  });
}

export async function peerTCP(tcp, name, address, wait = until) {
  await wait('tailnet peer TCP connectivity', async () => await tcp(name, 9088) === 'tcp-roundtrip');
  assert.equal(await tcp(address, 9088), 'tcp-roundtrip');
}
