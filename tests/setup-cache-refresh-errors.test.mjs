import assert from 'node:assert/strict';
import test from 'node:test';
import { createHarnessCache } from '../docker/setup/cache.mjs';

const localFacts = { harnesses: [{ id: 'codex', installed: true }], degraded: [] };
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const first of ['local inventory', 'refresh failure']) {
  test(`a cold refresh failure appears once when ${first} finishes first`, async () => {
    const { promise, resolve } = Promise.withResolvers();
    const cache = createHarnessCache({
      full: async () => {
        if (first === 'local inventory') await promise;
        throw new Error('authentication unavailable');
      },
      cheap: async () => {
        if (first === 'refresh failure') await promise;
        return localFacts;
      },
    });
    const pending = cache.snapshot();
    await tick();
    resolve();
    const result = await pending;
    assert.equal(result.source, 'cheap');
    assert.deepEqual(result.harnesses, localFacts.harnesses);
    assert.deepEqual(result.degraded, [{ what: 'harness refresh', error: 'authentication unavailable' }]);
  });
}
