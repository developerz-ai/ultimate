// A keyed write saved by one build and retried on another, over one store: the answer was lost, and
// the pod that gave it is gone or the balancer picked its neighbour. Each side is this release's gate
// or 33.2.0's own. Memory and the embedded Postgres in `idempotency-builds.test.ts`, Postgres 17 in
// `.live.test.ts`.

import { expect, test } from 'bun:test';
import { compareFingerprint, ctxOf, keyedFingerprint, timingSafeEqual } from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { action } from './action';
import type { IdempotencyStore } from './idempotency';
import { idempotencyKeyFor } from './idempotency-key';
import { IDEMPOTENCY_FINGERPRINT_PURPOSE } from './idempotency-request';
import { invoke } from './invoke';

const KEY = 'note:0001';
const NAME = 'addNote';

/** The input of three releases. Only `trimmed` changes what `{ text: 'hello' }` or ` hello ` holds. */
const plain = t.object({ text: t.string });
const defaulted = t.object({ text: t.string, visibility: t.string.default('public') });
const twice = t.object({
  text: t.string,
  visibility: t.string.default('public'),
  pinned: t.boolean.default(false),
});
/** Money sent in euros and kept in cents, as a schema with a transform of its own reads it. */
const toCents = (raw: unknown) => {
  const { to, amount } = t.object({ to: t.string, amount: t.number }).parse(raw);
  return { to, amount: amount * 100 };
};
const euros = {
  '~standard': {
    version: 1,
    vendor: 'app',
    validate: (raw: unknown) => ({ value: toCents(raw) }),
  },
  parse: toCents,
} as const;
type Shape = typeof plain | typeof defaulted | typeof twice | typeof euros;

type Said = 'ran' | 'replayed' | 'conflict' | 'in flight';
/** One pod: a framework release serving one build of the app. */
type Pod = (store: IdempotencyStore, raw: unknown) => Promise<Said>;

const saidOf = (error: unknown): Said => {
  const { code, meta } = error as { code?: unknown; meta?: { reason?: unknown } };
  if (code !== 'X_IDEMPOTENCY_CONFLICT') throw error;
  return meta?.reason === 'in-flight' ? 'in flight' : 'conflict';
};

/** This release, through `invoke`, as every surface calls it. */
export const current =
  (input: Shape): Pod =>
  async (store, raw) => {
    let said: Said = 'ran';
    const addNote = action({
      input,
      output: t.object({ ok: t.boolean }),
      policy: allow('public'),
      idempotent: true,
      handle: () => ({ ok: true }),
    }).named(NAME);
    const onReplay = () => {
      said = 'replayed';
    };
    const answer = await invoke(addNote, raw, {
      ctx: ctxOf(),
      store,
      idempotencyKey: KEY,
      onReplay,
    }).catch(saidOf);
    return typeof answer === 'string' ? (answer as Said) : said;
  };

/** 33.2.0's gate, its fingerprint and its comparison as that release has them. */
export const released =
  (input: Shape): Pod =>
  async (store, raw) => {
    const parsed = input.parse(raw);
    const key = idempotencyKeyFor(NAME, KEY, ctxOf().actor);
    const requestHash = keyedFingerprint(parsed, IDEMPOTENCY_FINGERPRINT_PURPOSE);
    const { record, created } = await store.reserve(key, requestHash, 60_000);
    if (!timingSafeEqual(record.requestHash, requestHash)) {
      const verdict = compareFingerprint(
        record.requestHash,
        parsed,
        IDEMPOTENCY_FINGERPRINT_PURPOSE,
      );
      if (verdict === 'mismatch') return 'conflict';
    }
    if (!created) return record.status === 'in-flight' ? 'in flight' : 'replayed';
    await store.settle(key, { ok: true }, record.id, false);
    return 'ran';
  };

const SENT = { text: 'hello' };
const OTHER = { text: 'goodbye' };

export function buildPairs(label: string, open: () => Promise<IdempotencyStore>): void {
  const upgrades: readonly (readonly [string, Shape, Shape])[] = [
    ['the same input', plain, plain],
    ['the same input, with a default', defaulted, defaulted],
    ['a field added with a default', plain, defaulted],
  ];
  for (const [what, older, newer] of upgrades) {
    const pairs = {
      'the new build, then the new': [current(newer), current(newer)],
      'the old build, then the new': [released(older), current(newer)],
      'the new build, then the old': [current(newer), released(older)],
      'the old build, then the old': [released(older), released(older)],
    } as const;
    for (const [order, [first, second]] of Object.entries(pairs)) {
      test(`${label}: ${what}: saved by ${order}: one write, replayed`, async () => {
        const store = await open();
        expect(await first(store, SENT)).toBe('ran');
        expect(await second(store, SENT)).toBe('replayed');
        expect(await second(store, { ...SENT })).toBe('replayed');
      });
      // What 33.2.0 cannot read it does not judge: it replays, there and nowhere else.
      const unread = order === 'the new build, then the old' && newer === defaulted;
      test(`${label}: ${what}: saved by ${order}: another payload is ${unread ? 'not told apart' : 'refused'}`, async () => {
        const store = await open();
        expect(await first(store, SENT)).toBe('ran');
        expect(await second(store, OTHER)).toBe(unread ? 'replayed' : 'conflict');
      });
    }
  }

  test(`${label}: once both serve this release, a field added is one write, forward and back`, async () => {
    for (const [first, second] of [
      [plain, defaulted],
      [defaulted, plain],
      [defaulted, twice],
      [twice, defaulted],
    ] as const) {
      const store = await open();
      expect(await current(first)(store, SENT)).toBe('ran');
      expect(await current(second)(store, SENT)).toBe('replayed');
      expect(await current(second)(store, OTHER)).toBe('conflict');
    }
  });

  test(`${label}: a payment that spells what another was kept as is another, whichever build saved it`, async () => {
    const [ten, thousand] = [10, 1_000].map((amount) => ({ to: 'a', amount }));
    for (const first of [released(euros), current(euros)]) {
      const store = await open();
      expect(await first(store, ten)).toBe('ran');
      expect(await current(euros)(store, thousand)).toBe('conflict');
      expect(await current(euros)(store, ten)).toBe('replayed');
    }
  });

  test(`${label}: a write still running on the other build is waited for, never called another`, async () => {
    for (const [reserve, retry] of [
      [released(plain), current(defaulted)],
      [current(defaulted), released(plain)],
      [current(plain), current(defaulted)],
    ] as const) {
      const key = idempotencyKeyFor(NAME, KEY, ctxOf().actor);
      const saved = await open();
      await reserve(saved, SENT);
      const { requestHash } = (await saved.get(key)) ?? expect.unreachable('the write is saved');
      const store = await open();
      await store.reserve(key, requestHash, 60_000);
      expect(await retry(store, SENT)).toBe('in flight');
    }
  });

  test(`${label}: another value of the added field is another payload`, async () => {
    const store = await open();
    expect(await current(defaulted)(store, { ...SENT, visibility: 'private' })).toBe('ran');
    expect(await current(defaulted)(store, SENT)).toBe('conflict');
    expect(await current(defaulted)(store, { ...SENT, visibility: 'public' })).toBe('conflict');
  });

  test(`${label}: two spellings one parse makes alike are one write, as they were`, async () => {
    const store = await open();
    expect(await current(defaulted)(store, SENT)).toBe('ran');
    expect(await current(defaulted)(store, { visibility: 'public', ...SENT })).toBe('replayed');
  });
}
