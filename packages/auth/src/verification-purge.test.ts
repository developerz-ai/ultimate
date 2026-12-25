// The sweep of `x_verifications` on PGlite, through the real doors that write and read the table:
// what goes, what must stay, and that nobody is let in or told anything else because a row is gone.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { frozenClock } from '@ultimat3/core';
import { pgliteClient, raw } from '@ultimat3/db';
import type { AuthAdapter, AuthVerification } from './adapter';
import { defineAuth } from './auth';
import { adapterWith, caught } from './auth-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import { signInWithLink } from './link-login';
import { flow, freshName, mailbox } from './member-invite-fixture';
import { AUTH_TABLES } from './tables';
import { sha256Hex } from './tokens';
import { VERIFICATION_RETENTION_MS, verificationsPurgeTarget } from './verification-purge';
import { consumeVerification, defineVerificationPurpose, emailVerification } from './verify';

const PGLITE_BOOT_MS = 30_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MONTH_AGO = Date.now() - 30 * DAY;
const client = pgliteClient();
const executor: PgExecutor = {
  query: (text, values) => client.query({ text, values: [...values] }),
};
const clock = frozenClock(MONTH_AGO);
const auth = defineAuth({ adapter: postgresAuthAdapter(client, clock), clock });
/** An app's adapter over the framework's: the token's hash is hashed once more before it is stored. */
const digesting = defineAuth({
  adapter: adapterWith(auth.adapter, {
    putVerification: (record: AuthVerification) =>
      auth.adapter.putVerification({ ...record, tokenHash: sha256Hex(record.tokenHash) }),
    takeVerification: async (purpose: string, identifier: string, tokenHash: string) => {
      const taken = await auth.adapter.takeVerification(purpose, identifier, sha256Hex(tokenHash));
      return taken === null ? null : { ...taken, tokenHash };
    },
  }),
  clock,
});
const ORG = '00000000-0000-7000-8000-0000000000aa';
const ADA = '00000000-0000-7000-8000-000000000a01';

const sweep = (retentionMs?: number): Promise<number> =>
  verificationsPurgeTarget({ executor, retentionMs }).purgeExpired(clock.now().getTime());
const left = async (): Promise<readonly string[]> =>
  (await client.query<{ id: string }>(raw('select id from x_verifications order by id'))).map(
    (row) => row.id,
  );
const row = (id: string, expiresAt: number, consumed = false): Promise<unknown> =>
  executor.query(
    `insert into x_verifications (id, purpose, identifier, token_hash, expires_at, consumed_at)
     values ($1, 'sign-in', $1, 'h', $2::timestamptz, $3::timestamptz)`,
    [id, new Date(expiresAt).toISOString(), consumed ? new Date(expiresAt).toISOString() : null],
  );

beforeAll(async () => {
  for (const entry of AUTH_TABLES) {
    for (const statement of entry.split(';')) {
      if (statement.trim() !== '') await client.execute(raw(statement));
    }
  }
}, PGLITE_BOOT_MS);

beforeEach(async () => {
  clock.set(MONTH_AGO);
  await client.execute(raw('truncate x_users, x_verifications cascade'));
  await auth.adapter.createUser({
    id: ADA,
    email: 'ada@corp.test',
    passwordHash: null,
    orgId: null,
    roles: [],
    emailVerifiedAt: clock.now(),
    createdAt: clock.now(),
  });
});

afterAll(async () => {
  await client.close();
});

describe('what goes and what stays', () => {
  test('a row goes a day after its expiry, used or not, and not before', async () => {
    const now = clock.now().getTime();
    await row('a-live', now + HOUR);
    await row('b-just-expired', now - HOUR);
    await row('c-used-yesterday', now - DAY + HOUR, true);
    await row('d-old', now - DAY - HOUR);
    await row('e-old-and-used', now - DAY - HOUR, true);
    // Used the moment it came, and still not past its own expiry: the row says so until then.
    await row('f-used-and-live', now + HOUR, true);
    expect(await sweep()).toBe(2);
    expect(await left()).toEqual([
      'a-live',
      'b-just-expired',
      'c-used-yesterday',
      'f-used-and-live',
    ]);
    expect(VERIFICATION_RETENTION_MS).toBe(DAY);
  });

  test('the setting moves it, and under an hour is an hour', async () => {
    const now = clock.now().getTime();
    await row('a', now - 3 * HOUR);
    await row('b', now - HOUR / 2);
    expect(await sweep(4 * HOUR)).toBe(0);
    expect(await sweep(2 * HOUR)).toBe(1);
    expect(await sweep(0)).toBe(0);
    expect(await left()).toEqual(['b']);
    // `never`, as anybody would write it: no instant is that long ago, and none is out of range.
    expect(await sweep(Number.MAX_SAFE_INTEGER)).toBe(0);
    for (const wrong of [Number.NaN, -1, 1.5])
      expect(() => verificationsPurgeTarget({ executor, retentionMs: wrong })).toThrow(
        'retentionMs',
      );
  });

  test('a sweep by a server whose clock is a year ahead takes no link that still opens', async () => {
    clock.set(Date.now());
    await row('a-live', Date.now() + HOUR);
    clock.advance(365 * DAY);
    expect(await sweep()).toBe(0);
    expect(await left()).toEqual(['a-live']);
  });

  test('a backlog goes in batches, all of it in one pass while it is under fifty', async () => {
    await client.execute(
      raw(`insert into x_verifications (id, purpose, identifier, token_hash, expires_at)
           select g::text, 'sign-in', g::text, 'h', now() - interval '60 days' from generate_series(1, 2500) g`),
    );
    const sent: (readonly unknown[])[] = [];
    const counted: PgExecutor = {
      query: (text, values) => {
        sent.push(values);
        return executor.query(text, values);
      },
    };
    const target = verificationsPurgeTarget({ executor: counted });
    expect(target.name).toBe('x_verifications');
    expect(await target.purgeExpired(clock.now().getTime())).toBe(2500);
    expect(sent).toHaveLength(3);
  });
});

describe('nobody is let in, or told anything else, because a row is gone', () => {
  const signIn = defineVerificationPurpose({
    name: freshName('purge-sign-in'),
    template: 'auth.sign-in',
    ttlMs: HOUR,
    signIn: true,
  });

  test('a link that was used, expired or replaced is refused in the same words afterwards', async () => {
    const { mail } = mailbox();
    const runtime = { store: auth.adapter, clock, mail };
    const issue = (identifier: string) =>
      emailVerification.issue(runtime, { identifier, locale: 'en' });
    const used = await issue('used@x.test');
    const expired = await issue('expired@x.test');
    const replaced = await issue('replaced@x.test');
    await issue('replaced@x.test');
    const link = await signIn.issue(runtime, { identifier: 'ada@corp.test', locale: 'en' });
    await emailVerification.consume(runtime, { identifier: 'used@x.test', token: used.token });
    clock.advance(3 * DAY);
    const told = async (): Promise<readonly unknown[]> => {
      const answers: unknown[] = [];
      for (const [identifier, { token }] of [
        ['used@x.test', used],
        ['expired@x.test', expired],
        ['replaced@x.test', replaced],
        ['nobody@x.test', used],
      ] as const) {
        const error = await caught(() =>
          consumeVerification(runtime, { purpose: 'email-verify', identifier, token }),
        );
        answers.push([error?.code, error?.cause, error?.fix]);
      }
      const door = { purpose: signIn.name, identifier: 'ada@corp.test', token: link.token };
      const error = await caught(() => signInWithLink(auth, { ...door, signUp: {} }));
      answers.push([error?.code, error?.cause, error?.fix]);
      return answers;
    };
    const before = await told();
    expect(await sweep()).toBe(4);
    expect(await left()).toEqual([]);
    expect(await told()).toEqual(before);
    expect(new Set(before.map((answer) => JSON.stringify(answer))).size).toBe(2);
    // The address is as good as new: the next request writes its row and its link opens.
    const again = await issue('used@x.test');
    const { identifier } = await emailVerification.consume(runtime, {
      identifier: 'used@x.test',
      token: again.token,
    });
    expect(identifier).toBe('used@x.test');
  });

  for (const [adapter, door] of [
    ['the framework`s adapter', auth],
    ['an adapter that keeps a digest of its own', digesting],
  ] as const) {
    test(`a member who joined by invite long ago can still be removed · ${adapter}`, async () => {
      const invites = flow();
      const { mail } = mailbox();
      const who = { orgId: ORG, email: 'ada@corp.test' };
      const issued = await invites.invite(door, mail, { ...who, locale: 'en' });
      const accept = () => invites.accept(door, { orgId: ORG, userId: ADA, token: issued.token });
      await accept();
      clock.advance(20 * DAY);
      // The spent link goes. What says she joined through it is not a link, and stays.
      expect(await sweep()).toBe(1);
      expect((await invites.revoke(door, { ...who, reason: 'left' })).memberRemoved).toBe(true);
      expect((await auth.adapter.findUserById(ADA))?.orgId).toBeNull();
      // Taken back, it is an old row like any other: no address is kept for its sake.
      clock.advance(3 * DAY);
      expect(await sweep()).toBe(2);
      expect(await left()).toEqual([]);
      expect((await caught(accept))?.code).toBe('X_UNAUTHENTICATED');
    });
  }

  test('a revoke made while an accept is running still wins, whatever the setting', async () => {
    const invites = flow();
    const { mail } = mailbox();
    const who = { orgId: ORG, email: 'ada@corp.test' };
    const issued = await invites.invite(auth, mail, { ...who, locale: 'en' });
    let revoked = false;
    // Between the accept's mark and its grant: the revoke, then the hourly pass.
    const updateUser: AuthAdapter['updateUser'] = async (...change) => {
      if (!revoked) {
        revoked = true;
        await invites.revoke(auth, { ...who, reason: 'a mistake' });
        clock.advance(1_000);
        await sweep(0);
      }
      return await auth.adapter.updateUser(...change);
    };
    const slow = defineAuth({ adapter: adapterWith(auth.adapter, { updateUser }), clock });
    const error = await caught(() =>
      invites.accept(slow, { orgId: ORG, userId: ADA, token: issued.token }),
    );
    expect(revoked).toBe(true);
    expect(error?.code).toBe('X_UNAUTHENTICATED');
    expect((await auth.adapter.findUserById(ADA))?.orgId).toBeNull();
  });
});
