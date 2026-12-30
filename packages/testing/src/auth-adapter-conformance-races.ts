// What an account in flight needs of the adapter, for `authAdapterConformance`: a hash or a second factor
// replaced only over the one that was read, and a membership that ends with what was held in it. Each is
// an optional member until the next major; an adapter without one is not asked.

import { expect } from 'bun:test';
import type { AuthSession } from '@ultimat3/auth';
import { issueApiKey } from '@ultimat3/auth';
import type { AuthAdapterCheck } from './auth-adapter-conformance-support';
import { seedUser, userId } from './auth-adapter-conformance-support';

const WRITERS = 10;

export const AUTH_ADAPTER_RACE_CHECKS: readonly AuthAdapterCheck[] = [
  {
    name: `${WRITERS} concurrent replacements of one password hash: exactly one is written`,
    async run({ adapter }) {
      if (adapter.replacePasswordHash === undefined) return;
      const ada = await seedUser(adapter, { passwordHash: 'read' });
      expect(await adapter.replacePasswordHash(ada, 'not-what-is-there', 'next')).toBe(false);
      const next = Array.from({ length: WRITERS }, (_, at) => `next-${at}`);
      const wrote = await Promise.all(
        next.map(async (hash) =>
          (await adapter.replacePasswordHash?.(ada, 'read', hash)) ? hash : null,
        ),
      );
      const landed = wrote.filter((hash) => hash !== null);
      expect(landed).toHaveLength(1);
      expect((await adapter.findUserById(ada))?.passwordHash).toBe(landed[0] ?? '');
    },
  },
  {
    name: `${WRITERS} concurrent enrolments of one account, and of one that has a factor: exactly one is written`,
    async run({ adapter }) {
      if (adapter.replaceSecondFactor === undefined) return;
      const ada = await seedUser(adapter);
      const factor = (name: string) => ({ mfaSecret: name, recoveryCodeHashes: [`${name}-code`] });
      expect(await adapter.replaceSecondFactor(userId(), null, factor('nobody'))).toBeNull();
      let held: string | null = null;
      // The first over none, the second over the one the first left.
      for (const round of ['first', 'second']) {
        expect(
          await adapter.replaceSecondFactor(ada, 'not-what-is-there', factor('no')),
        ).toBeNull();
        const wrote = await Promise.all(
          Array.from({ length: WRITERS }, (_, at) =>
            adapter.replaceSecondFactor?.(ada, held, factor(`${round}-${at}`)),
          ),
        );
        const landed = wrote.filter((user) => user !== null && user !== undefined);
        expect(landed).toHaveLength(1);
        const name = landed[0]?.mfaSecret ?? '';
        // The secret and the codes that open it, of one writer: never one's secret with another's codes.
        expect(landed[0]).toMatchObject(factor(name));
        expect(await adapter.findUserById(ada)).toMatchObject(factor(name));
        held = name;
      }
      // An account that has one is not one that has none.
      expect(await adapter.replaceSecondFactor(ada, null, factor('no'))).toBeNull();
    },
  },
  {
    name: 'replaceSecondFactor ends every session of the user in the same step, but for the one that goes on',
    async run({ adapter }) {
      if (adapter.replaceSecondFactor === undefined) return;
      const [ada, grace] = [await seedUser(adapter), await seedUser(adapter)];
      const session = (userId: string, mfaSatisfied = false): AuthSession => ({
        id: crypto.randomUUID(),
        userId,
        tokenHash: crypto.randomUUID(),
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
        absoluteExpiresAt: new Date('2099-01-01T00:00:00.000Z'),
        lastSeenAt: new Date('2026-08-01T00:00:00.000Z'),
        ip: null,
        userAgent: null,
        mfaSatisfied,
      });
      const [mine, other, hers] = [session(ada), session(ada), session(grace)];
      for (const one of [mine, other, hers]) await adapter.createSession(one);
      const live = async (of: string) =>
        (await adapter.listSessions(of)).map(({ id }) => id).sort();
      const factor = { mfaSecret: 'sealed', recoveryCodeHashes: ['code'] };
      const to = session(ada, true);
      // Not a session of theirs: no factor is written, and nobody is signed out.
      expect(
        await adapter.replaceSecondFactor(ada, null, factor, { from: hers.id, to }),
      ).toBeNull();
      expect((await adapter.findUserById(ada))?.mfaSecret).toBeNull();
      expect(await live(ada)).toEqual([mine.id, other.id].sort());
      const wrote = await adapter.replaceSecondFactor(ada, null, factor, { from: mine.id, to });
      expect(wrote).toMatchObject(factor);
      expect(await adapter.getSession(to.id)).toMatchObject({ userId: ada, mfaSatisfied: true });
      expect([await live(ada), await live(grace)]).toEqual([[to.id], [hers.id]]);
      // A recovery code shown for it: one the row does not hold writes nothing and signs nobody out.
      const [next, then] = [session(ada, true), { mfaSecret: 'next', recoveryCodeHashes: ['new'] }];
      const over = (spends: string) =>
        adapter.replaceSecondFactor?.(ada, 'sealed', then, { from: to.id, to: next, spends });
      expect(await over('not-a-code')).toBeNull();
      expect(await adapter.findUserById(ada)).toMatchObject(factor);
      expect(await live(ada)).toEqual([to.id]);
      expect(await over('code')).toMatchObject(then);
      expect(await live(ada)).toEqual([next.id]);
    },
  },
  {
    name: 'removeFromOrg ends a membership with what was held in it, and their own keys that name an org',
    async run({ adapter, clock }) {
      if (adapter.removeFromOrg === undefined) return;
      const [org, other] = [userId(), userId()];
      const [ada, grace] = [
        await seedUser(adapter, { orgId: org, roles: ['owner'], scopes: ['a:b'] }),
        await seedUser(adapter, { orgId: org, roles: ['owner'] }),
      ];
      await adapter.updateUser(ada, { permissions: ['c:d'] });
      const key = async (of: { userId?: string; orgId?: string }): Promise<string> =>
        (
          await adapter.putApiKey(
            issueApiKey({ env: 'test', scopes: ['a:b'], clock, ...of }).record,
          )
        ).id;
      const [theirs, earlier, personal, orgs, hers] = [
        await key({ userId: ada, orgId: org }),
        await key({ userId: ada, orgId: other }),
        await key({ userId: ada }),
        await key({ orgId: org }),
        await key({ userId: grace, orgId: org }),
      ] as const;
      const revokedAt = async (id: string) => (await adapter.findApiKeyById(id))?.revokedAt;

      const at = clock.now();
      expect(await adapter.removeFromOrg(ada, org, at)).toBe(true);
      expect(await adapter.findUserById(ada)).toMatchObject({
        orgId: null,
        roles: [],
        permissions: [],
        scopes: [],
      });
      // In no org now, where nothing refuses a key of one they were in earlier: that ends too.
      for (const id of [theirs, earlier]) expect(await revokedAt(id)).toEqual(at);
      for (const id of [personal, orgs, hers]) expect(await revokedAt(id)).toBeNull();
      // A member of another org is left as they are, and only their keys for this one end.
      expect(await adapter.removeFromOrg(grace, other, at)).toBe(false);
      expect(await adapter.findUserById(grace)).toMatchObject({ orgId: org, roles: ['owner'] });
      expect(await adapter.removeFromOrg(ada, org, at)).toBe(false);
    },
  },
];
