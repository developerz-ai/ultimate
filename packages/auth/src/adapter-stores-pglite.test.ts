// The second-factor and passkey members of both adapters at the unit tier: memory, and the
// Postgres adapter on PGlite (real constraints, a real `array_remove`). The contract an adapter
// owes is `@ultimat3/testing`'s `authAdapterConformance`; these are the members `@ultimat3/auth`'s
// own flows lean on, run here because a package cannot borrow coverage from the one above it.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { pgliteClient, raw } from '@ultimat3/db';
import type { AuthAdapter, AuthSession, PasskeyCredential } from './adapter';
import { issueApiKey } from './api-keys';
import { postgresAuthAdapter } from './builtin-adapter';
import { refusal } from './live-database-fixture';
import { memoryAuthAdapter } from './memory-adapter';
import { countUnsealedMfaSecrets, saveTotpSecret } from './mfa-secret';
import { AUTH_TABLES } from './tables';

const PGLITE_BOOT_MS = 30_000;
const NOW = new Date('2026-11-06T12:00:00.000Z');
const clock = frozenClock(NOW.getTime());
const client = pgliteClient();
const ADA = '00000000-0000-7000-8000-000000000c01';
const GRACE = '00000000-0000-7000-8000-000000000c02';
const ORG = '00000000-0000-7000-8000-000000000d01';

beforeAll(async () => {
  for (const entry of AUTH_TABLES) {
    for (const statement of entry.split(';')) {
      if (statement.trim() !== '') await client.execute(raw(statement));
    }
  }
}, PGLITE_BOOT_MS);

afterAll(async () => {
  await client.close();
});

const seeded = async (adapter: AuthAdapter): Promise<AuthAdapter> => {
  for (const [id, email] of [
    [ADA, 'ada@example.com'],
    [GRACE, 'grace@example.com'],
  ] as const) {
    await adapter.createUser({
      id,
      email,
      passwordHash: null,
      orgId: null,
      roles: [],
      createdAt: NOW,
    });
  }
  return adapter;
};

const ADAPTERS: readonly (readonly [string, () => Promise<AuthAdapter>])[] = [
  ['MemoryAuthAdapter', () => seeded(memoryAuthAdapter(clock))],
  [
    'PostgresAuthAdapter on PGlite',
    async () => {
      for (const table of ['x_passkey_evidence', 'x_passkeys', 'x_api_keys', 'x_users']) {
        await client.execute(raw(`delete from ${table}`));
      }
      return seeded(postgresAuthAdapter(client, clock));
    },
  ],
];

const credential = (id: string, createdAt = NOW): PasskeyCredential => ({
  id,
  userId: ADA,
  publicKey: 'pQECAyYgASFYIA',
  algorithm: -7,
  signCount: 3,
  transports: ['internal', 'hybrid'],
  createdAt,
  lastUsedAt: null,
});

describe.each(ADAPTERS)('%s', (_name, make) => {
  test('a user created verified carries the stamp from the creating write; absent is unverified', async () => {
    const adapter = await make();
    const verified = await adapter.createUser({
      id: '00000000-0000-7000-8000-000000000c03',
      email: 'lin@example.com',
      passwordHash: null,
      orgId: null,
      roles: [],
      emailVerifiedAt: NOW,
      createdAt: NOW,
    });
    expect(verified.emailVerifiedAt).toEqual(NOW);
    expect((await adapter.findUserByEmail('lin@example.com'))?.emailVerifiedAt).toEqual(NOW);
    expect((await adapter.findUserById(ADA))?.emailVerifiedAt).toBeNull();
  });

  test('a user created from a provider identity lands with its account, or not at all', async () => {
    const adapter = await make();
    const linId = '00000000-0000-7000-8000-000000000c03';
    const account = {
      id: '00000000-0000-7000-8000-000000000ca1',
      userId: linId,
      provider: 'corp',
      providerAccountId: 'subject-1',
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      createdAt: NOW,
    };
    const lin = {
      id: linId,
      email: 'lin@example.com',
      passwordHash: null,
      orgId: ORG,
      roles: ['member'],
      emailVerifiedAt: NOW,
      createdAt: NOW,
      account,
    };
    const created = await adapter.createUser(lin);
    expect([created.id, created.orgId, created.roles, created.emailVerifiedAt]).toEqual([
      linId,
      ORG,
      ['member'],
      NOW,
    ]);
    expect((await adapter.findAccount('corp', 'subject-1'))?.userId).toBe(linId);

    // The same identity creating a second user: refused, and no user row stays behind.
    const again = adapter.createUser({
      ...lin,
      id: '00000000-0000-7000-8000-000000000c04',
      email: 'lin-again@example.com',
      account: { ...account, id: '00000000-0000-7000-8000-000000000ca2' },
    });
    await expect(again).rejects.toThrow(/provider_account_id/);
    expect(await adapter.findUserByEmail('lin-again@example.com')).toBeNull();
    // A user the table refuses takes its account with it.
    const taken = adapter.createUser({
      ...lin,
      id: '00000000-0000-7000-8000-000000000c05',
      account: {
        ...account,
        id: '00000000-0000-7000-8000-000000000ca3',
        providerAccountId: 'subject-2',
      },
    });
    await expect(taken).rejects.toThrow(/same email/);
    expect(await adapter.findAccount('corp', 'subject-2')).toBeNull();
  });

  test('the second factor: enumerate, compare-and-set, count unsealed, consume once', async () => {
    const adapter = await make();
    await adapter.updateUser(GRACE, { mfaSecret: 'JBSWY3DPEHPK3PXP' });
    await saveTotpSecret({ adapter }, ADA, 'GEZDGNBVGY3TQOJQ');
    expect((await adapter.listUsersWithMfaSecret()).map((row) => row.userId)).toEqual([ADA, GRACE]);
    expect(await countUnsealedMfaSecrets({ adapter })).toBe(1);
    expect(await adapter.replaceMfaSecret(GRACE, 'stale', 'next')).toBe(false);
    expect(await adapter.replaceMfaSecret(GRACE, 'JBSWY3DPEHPK3PXP', 'next')).toBe(true);
    await adapter.updateUser(ADA, { recoveryCodeHashes: ['h1', 'h2'] });
    expect(await adapter.consumeRecoveryCode(ADA, 'h1')).toBe(true);
    expect(await adapter.consumeRecoveryCode(ADA, 'h1')).toBe(false);
    expect((await adapter.findUserById(ADA))?.recoveryCodeHashes).toEqual(['h2']);
  });

  test('the password is replaced only over the hash that was read', async () => {
    const adapter = await make();
    expect(await adapter.replacePasswordHash?.(ADA, 'h1', 'h2')).toBe(false);
    await adapter.updateUser(ADA, { passwordHash: 'h1' });
    expect(await adapter.replacePasswordHash?.(ADA, 'stale', 'h2')).toBe(false);
    expect(await adapter.replacePasswordHash?.(ADA, 'h1', 'h2')).toBe(true);
    expect(await adapter.replacePasswordHash?.(ADA, 'h1', 'h3')).toBe(false);
    expect((await adapter.findUserById(ADA))?.passwordHash).toBe('h2');
  });

  test('a second factor is written, codes and all, only over the one that was read', async () => {
    const adapter = await make();
    const first = { mfaSecret: 'x1.first', recoveryCodeHashes: ['a', 'b'] };
    const second = { mfaSecret: 'x1.second', recoveryCodeHashes: ['c'] };
    const none = { mfaSecret: null, recoveryCodeHashes: [] };
    await adapter.updateUser(ADA, none);
    expect(await adapter.replaceSecondFactor?.(ADA, 'x1.other', first)).toBeNull();
    expect(await adapter.replaceSecondFactor?.(ADA, null, first)).toMatchObject({
      id: ADA,
      ...first,
    });
    // Read before that write: nothing of it lands, and the codes are still the first one's.
    expect(await adapter.replaceSecondFactor?.(ADA, null, second)).toBeNull();
    expect(await adapter.findUserById(ADA)).toMatchObject(first);
    expect(await adapter.replaceSecondFactor?.(ADA, 'x1.first', second)).toMatchObject(second);
    expect(await adapter.replaceSecondFactor?.(ADA, 'x1.second', none)).toMatchObject(none);
    expect(await adapter.replaceSecondFactor?.(crypto.randomUUID(), null, first)).toBeNull();
  });

  test('and ends every session of the user in the same step, but for the one that goes on', async () => {
    const adapter = await make();
    const at = new Date('2026-01-01T00:00:00.000Z');
    const session = (id: string, userId: string): AuthSession => ({
      id,
      userId,
      tokenHash: `hash-${id}`,
      createdAt: at,
      absoluteExpiresAt: new Date('2026-01-31T00:00:00.000Z'),
      lastSeenAt: at,
      ip: '203.0.113.1',
      userAgent: null,
      mfaSatisfied: false,
    });
    const live = async (userId: string) =>
      (await adapter.listSessions(userId)).map(({ id }) => id).sort();
    const factor = (name: string) => ({ mfaSecret: name, recoveryCodeHashes: [`${name}-code`] });
    for (const id of ['mine', 'other']) await adapter.createSession(session(id, ADA));
    await adapter.createSession(session('hers', GRACE));
    await adapter.updateUser(ADA, { mfaSecret: null, recoveryCodeHashes: [] });

    const to = { ...session('next', ADA), mfaSatisfied: true };
    // Not the session of that user, none at all, or not the factor that was read: nothing is written.
    for (const [expected, from] of [
      [null, 'hers'],
      [null, 'gone'],
      ['x1.other', 'mine'],
    ] as const) {
      expect(
        await adapter.replaceSecondFactor?.(ADA, expected, factor('no'), { from, to }),
      ).toBeNull();
    }
    expect((await adapter.findUserById(ADA))?.mfaSecret).toBeNull();
    expect([await live(ADA), await live(GRACE)]).toEqual([['mine', 'other'], ['hers']]);

    // Shown in place of a phone, a recovery code has to be there still when it is taken.
    await adapter.updateUser(ADA, { recoveryCodeHashes: ['held'] });
    const without = { from: 'mine', to, spends: 'gone' };
    expect(await adapter.replaceSecondFactor?.(ADA, null, factor('no'), without)).toBeNull();
    expect(await adapter.findUserById(ADA)).toMatchObject({
      mfaSecret: null,
      recoveryCodeHashes: ['held'],
    });
    expect(await live(ADA)).toEqual(['mine', 'other']);

    const first = factor('x1.first');
    // An id somebody else's session has: their row is the primary key's, and stands.
    const theirs = { from: 'mine', to: { ...to, id: 'hers' } };
    const taken = Promise.resolve(adapter.replaceSecondFactor?.(ADA, null, first, theirs));
    expect(await refusal(taken)).toMatch(/^X_(AUTH_WRITE_FAILED|DB_UNIQUE_VIOLATION)$/);
    expect((await adapter.getSession('hers'))?.userId).toBe(GRACE);
    expect((await adapter.findUserById(ADA))?.mfaSecret).toBeNull();
    expect([await live(ADA), await live(GRACE)]).toEqual([['mine', 'other'], ['hers']]);
    expect(
      await adapter.replaceSecondFactor?.(ADA, null, first, { from: 'mine', to, spends: 'held' }),
    ).toMatchObject(first);
    expect(await live(ADA)).toEqual(['next']);
    expect(await adapter.getSession('next')).toEqual(to);
    // With nobody to go on, none does. Somebody else's are no part of it.
    expect(
      await adapter.replaceSecondFactor?.(ADA, 'x1.first', factor('x1.second')),
    ).not.toBeNull();
    expect([await live(ADA), await live(GRACE)]).toEqual([[], ['hers']]);
  });

  test('a patch decided for one org is not written once the account is in another', async () => {
    const adapter = await make();
    const roles = async () => (await adapter.findUserById(ADA))?.roles;
    expect(await adapter.updateUser(ADA, { roles: ['a'] }, { orgId: ORG })).toBeNull();
    expect((await adapter.updateUser(ADA, { roles: ['b'] }, { orgId: null }))?.roles).toEqual([
      'b',
    ]);
    await adapter.updateUser(ADA, { orgId: ORG });
    expect(await adapter.updateUser(ADA, { roles: ['c'] }, { orgId: null })).toBeNull();
    expect(await roles()).toEqual(['b']);
    expect((await adapter.updateUser(ADA, { roles: ['d'] }, { orgId: ORG }))?.roles).toEqual(['d']);
    expect((await adapter.updateUser(ADA, { roles: ['e'] }))?.roles).toEqual(['e']);
  });

  test('leaving an org clears what was held in it, with the keys of that person for it alone', async () => {
    const adapter = await make();
    const other = '00000000-0000-7000-8000-000000000d02';
    const held = { roles: ['owner'], permissions: ['billing:refund'], scopes: ['export:all'] };
    for (const id of [ADA, GRACE]) await adapter.updateUser(id, { orgId: ORG, ...held });
    const keys = {
      theirs: { userId: ADA, orgId: ORG },
      elsewhere: { userId: ADA, orgId: other },
      personal: { userId: ADA },
      orgs: { orgId: ORG },
      colleague: { userId: GRACE, orgId: ORG },
    };
    const ids = new Map<string, string>();
    for (const [name, of] of Object.entries(keys)) {
      const { record } = issueApiKey({ env: 'prod', scopes: ['a:read'], clock, ...of });
      ids.set(name, (await adapter.putApiKey(record)).id);
    }
    const revoked = async (): Promise<readonly string[]> => {
      const ended: string[] = [];
      for (const [name, id] of ids) {
        if ((await adapter.findApiKeyById(id))?.revokedAt !== null) ended.push(name);
      }
      return ended;
    };
    // Not a member there: nothing of the account moves, and the keys for it end all the same.
    expect(await adapter.removeFromOrg?.(ADA, other, NOW)).toBe(false);
    expect(await adapter.findUserById(ADA)).toMatchObject({ orgId: ORG, ...held });
    expect(await revoked()).toEqual(['elsewhere']);

    expect(await adapter.removeFromOrg?.(ADA, ORG, NOW)).toBe(true);
    const cleared = { orgId: null, roles: [], permissions: [], scopes: [] };
    expect(await adapter.findUserById(ADA)).toMatchObject(cleared);
    expect(await adapter.findUserById(GRACE)).toMatchObject({ orgId: ORG, ...held });
    expect(await revoked()).toEqual(['theirs', 'elsewhere']);
    expect(await adapter.removeFromOrg?.(ADA, ORG, NOW)).toBe(false);
  });

  test('passkeys: one id tie broken by id, a counter moved once, a delete by the owner', async () => {
    const adapter = await make();
    await adapter.putPasskey(credential('cred-b'));
    await adapter.putPasskey(credential('cred-a'));
    expect((await adapter.listPasskeys(ADA)).map((row) => row.id)).toEqual(['cred-a', 'cred-b']);
    expect((await adapter.findPasskey('cred-a'))?.transports).toEqual(['internal', 'hybrid']);
    expect(await adapter.findPasskey('nobody')).toBeNull();
    expect(await adapter.advancePasskeyCounter('cred-a', 3, 4, NOW)).toBe(true);
    expect(await adapter.advancePasskeyCounter('cred-a', 3, 5, NOW)).toBe(false);
    expect(await adapter.advancePasskeyCounter('nobody', 0, 1, NOW)).toBe(false);
    expect((await adapter.findPasskey('cred-a'))?.lastUsedAt?.getTime()).toBe(NOW.getTime());
    expect(await adapter.deletePasskey(GRACE, 'cred-a')).toBe(false);
    expect(await adapter.deletePasskey(ADA, 'cred-a')).toBe(true);
    expect(await adapter.deletePasskey(ADA, 'cred-a')).toBe(false);
  });

  test('passkey evidence lists by digest, oldest first, and one id is stored once', async () => {
    const adapter = await make();
    const evidence = {
      id: 'ev-1',
      userId: ADA,
      credentialId: 'cred-a',
      digest: 'digest-1',
      nonce: 'bm9uY2U',
      authenticatorData: 'YXV0aA',
      clientDataJSON: 'Y2xpZW50',
      signature: 'c2ln',
      publicKey: 'pQECAyYgASFYIA',
      algorithm: -7,
      createdAt: new Date(NOW.getTime() + 1),
    };
    await adapter.putPasskeyEvidence(evidence);
    await adapter.putPasskeyEvidence({ ...evidence, id: 'ev-0', createdAt: NOW });
    expect((await adapter.listPasskeyEvidence('digest-1')).map((row) => row.id)).toEqual([
      'ev-0',
      'ev-1',
    ]);
    await expect(adapter.putPasskeyEvidence(evidence)).rejects.toThrow();
    expect(await adapter.listPasskeyEvidence('other')).toEqual([]);
  });
});
