// The memory driver's enqueue lands in the turn it is called in, as it always has: a caller that has
// not awaited it yet, and a claim made in the same turn, both see the row. Only a debounce that meets
// a waiting run already claimed reads that run's steps first, and nothing it judged can move meanwhile.

import { describe, expect, test } from 'bun:test';
import { memoryJobDriver } from './driver-memory';

const base = { name: 'edit', queue: 'default', idempotencyKey: 'doc', maxAttempts: 3 };
const ask = { queues: ['default'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w' };

describe('the memory driver enqueue', () => {
  test('a plain enqueue, and a debounce onto a row nobody claimed, land in the calling turn', async () => {
    const driver = memoryJobDriver();
    const inserted = driver.enqueue({ ...base, input: { v: 1 } });
    const replaced = driver.enqueue({ ...base, input: { v: 2 }, onConflict: 'replace' });
    const [row] = await driver.claim(ask);
    expect(row?.input).toEqual({ v: 2 });
    expect((await replaced).id).toBe((await inserted).id);
  });

  test('a claim that takes the retry while a debounce reads its steps keeps the input it took', async () => {
    const driver = memoryJobDriver();
    const { id } = await driver.enqueue({ ...base, input: { v: 1 } });
    const [first] = await driver.claim(ask);
    if (first === undefined) return expect.unreachable('the fresh row was claimable');
    await driver.nack(id, { workerId: 'w', claim: first.claim, delayMs: 0, error: 'boom' });
    const debounce = driver.enqueue({ ...base, input: { v: 2 }, onConflict: 'replace' });
    const [second] = await driver.claim(ask);
    // Running by the time the debounce decides: past replacing, and answered as the dedupe it is.
    expect(await debounce).toEqual({ id, runId: first.runId, deduped: true });
    expect(second).toMatchObject({ runId: first.runId, input: { v: 1 }, attempt: 2 });
    expect((await driver.introspect?.job(id))?.input).toEqual({ v: 1 });
  });
});
