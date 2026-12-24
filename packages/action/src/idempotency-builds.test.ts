// A keyed write retried on another build (`idempotency-builds-fixture.ts`): over the memory store,
// which one process keeps, and the shared store's own statements on the embedded Postgres.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { configureCursorSigning, resetCursorSigning } from '@ultimat3/core';
import type { PgliteClient } from '@ultimat3/db';
import { pgliteClient } from '@ultimat3/db';
import { buildPairs } from './idempotency-builds-fixture';
import { memoryIdempotencyStore } from './idempotency-memory';
import { requestFingerprint, sameRequest } from './idempotency-request';
import { postgresUnderTest } from './idempotency-tx-fixture';

// A WASM compile plus an initdb, against bun's 5s default — a hang detector, not a budget.
const PGLITE_BOOT_MS = 60_000;

describe('a keyed write retried on another build', () => {
  buildPairs('memory', () => Promise.resolve(memoryIdempotencyStore()));

  describe('over the embedded Postgres', () => {
    let client: PgliteClient;
    let under: Awaited<ReturnType<typeof postgresUnderTest>>;
    beforeAll(async () => {
      client = pgliteClient();
      under = await postgresUnderTest(client);
    }, PGLITE_BOOT_MS);
    afterAll(() => client.close());

    buildPairs('pglite', async () => {
      await under.reset();
      return under.store;
    });
  });
});

describe('what the record keeps of a request', () => {
  const parsed = { text: 'hello', visibility: 'public' };
  const sent = { value: { text: 'hello' } };

  test('one form where the parse changed nothing, as every release reads it', () => {
    const one = requestFingerprint({ input: sent.value, sent });
    expect(one).toBe(requestFingerprint({ input: sent.value }));
    expect(one).toMatch(/^h1:[0-9a-f]{8}:[0-9a-f]{32}$/);
  });

  test('both forms otherwise, in no more room than a store may have given it', () => {
    const both = requestFingerprint({ input: parsed, sent });
    expect(both).toMatch(/^r1:[0-9a-f]{8}:[0-9a-f]{48}$/);
    expect(both.length).toBeLessThanOrEqual(64);
  });

  test('a rotated secret is neither a match nor another payload, in either form', () => {
    configureCursorSigning('old-secret');
    const kept = [
      requestFingerprint({ input: parsed, sent }),
      requestFingerprint({ input: parsed }),
    ];
    configureCursorSigning('new-secret');
    try {
      const read = kept.map((stored) => sameRequest(stored, { input: parsed, sent }));
      expect(read).toEqual(['unverifiable', 'unverifiable']);
    } finally {
      resetCursorSigning();
    }
  });

  test('a record of one form is what was sent only where the parse added to it and changed nothing', () => {
    const kept = { to: { name: 'a' }, lines: [{ sku: 'x' }], gone: null };
    const stored = requestFingerprint({ input: kept });
    const asked = (input: unknown) => sameRequest(stored, { input, sent: { value: kept } });
    expect(asked({ ...kept, note: '' })).toBe('match');
    expect(asked({ ...kept, to: { name: 'a', tax: 0 }, lines: [{ sku: 'x', qty: 1 }] })).toBe(
      'match',
    );
    expect(asked({ ...kept, to: { name: 'A' } })).toBe('mismatch');
    expect(asked({ ...kept, lines: [{ sku: 'x' }, { sku: 'x' }] })).toBe('mismatch');
    expect(asked({ ...kept, gone: undefined })).toBe('mismatch');
    expect(asked({ to: kept.to, lines: kept.lines })).toBe('mismatch');
    expect(asked('a')).toBe('mismatch');
  });

  const nested = (levels: number): unknown => {
    let value: unknown = 'x';
    for (let level = 0; level < levels; level += 1) value = [value];
    return value;
  };
  const cyclic: Record<string, unknown> = { to: 'a' };
  cyclic['self'] = [cyclic, cyclic];
  test.each([
    ['a value that holds itself', cyclic],
    ['a value 50,000 levels deep', { to: 'a', junk: nested(50_000) }],
  ])('%s, in a field the schema drops, is kept by its parse alone', (_, value) => {
    const request = { input: { to: 'a' }, sent: { value } };
    const stored = requestFingerprint(request);
    expect(stored).toBe(requestFingerprint({ input: { to: 'a' } }));
    expect(sameRequest(stored, request)).toBe('match');
    expect(sameRequest(stored, { ...request, input: { to: 'b' } })).toBe('mismatch');
  });

  // Two files, two URLs, two of an app's own class print alike, whatever they hold.
  test.each([
    ['a file', new File(['a'], 'a.txt'), new File(['b'], 'b.txt')],
    ['a URL', new URL('https://a.example/'), new URL('https://b.example/')],
    ['a Map', new Map([['k', 1]]), new Map([['k', 2]])],
  ])('%s that cannot be told from another by what was sent is told by its parse', (_, one, two) => {
    const stored = requestFingerprint({ input: { digest: 'a' }, sent: { value: { it: one } } });
    const other = { input: { digest: 'b' }, sent: { value: { it: two } } };
    expect(sameRequest(stored, other)).toBe('mismatch');
    expect(sameRequest(stored, { ...other, input: { digest: 'a' } })).toBe('match');
  });
});
