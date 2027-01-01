// `VerificationStore`, `AccountStore` and `ApiKeyStore`, for `authAdapterConformance`: a token is
// consumed only on a hash match, in one step, stamped from the adapter's clock; a relinked
// provider account keeps its owner; api keys list newest first and revoke once.

import { expect } from 'bun:test';
import type { AuthAccount, AuthApiKeyRecord, AuthVerification } from '@ultimat3/auth';
import type { AuthAdapterCheck } from './auth-adapter-conformance-support';
import { emailOf, idOf, refusal, seedUser } from './auth-adapter-conformance-support';

const verification = (identifier: string, issuedAt: Date, tokenHash: string): AuthVerification => ({
  id: idOf('verification'),
  purpose: 'password-reset',
  identifier,
  tokenHash,
  expiresAt: new Date(issuedAt.getTime() + 3_600_000),
  consumedAt: null,
  createdAt: issuedAt,
});

const apiKey = (id: string, owner: string | null, createdAt: string): AuthApiKeyRecord => ({
  id,
  prefix: `ult_dev_${id}`,
  keyHash: 'hash',
  userId: owner,
  orgId: null,
  scopes: [],
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
  createdAt: new Date(createdAt),
});

export const AUTH_ADAPTER_CREDENTIAL_CHECKS: readonly AuthAdapterCheck[] = [
  {
    name: 'a verification is consumed once, on a hash match only, stamped from the adapter’s clock',
    async run({ adapter, clock }) {
      const identifier = emailOf('reset');
      // Issued an hour ago: the redemption stamp must be NOW, never the issue time.
      const issuedAt = new Date(clock.now().getTime() - 3_600_000);
      await adapter.putVerification(verification(identifier, issuedAt, 'digest'));
      expect(await adapter.takeVerification('password-reset', identifier, 'wrong')).toBeNull();
      const taken = await adapter.takeVerification('password-reset', identifier, 'digest');
      expect([taken?.consumedAt?.getTime(), taken?.createdAt.getTime()]).toEqual([
        clock.now().getTime(),
        issuedAt.getTime(),
      ]);
      expect(await adapter.takeVerification('password-reset', identifier, 'digest')).toBeNull();
    },
  },
  {
    name: 'findVerification answers the row takeVerification would take, and takes nothing',
    async run({ adapter, clock }) {
      // Optional: an adapter written before it still binds.
      if (adapter.findVerification === undefined) return;
      const identifier = emailOf('find');
      await adapter.putVerification(verification(identifier, clock.now(), 'digest'));
      const find = (hash: string) =>
        adapter.findVerification?.('password-reset', identifier, hash) ??
        expect.unreachable('kept');
      expect(await find('wrong')).toBeNull();
      expect((await find('digest'))?.tokenHash).toBe('digest');
      const taken = await adapter.takeVerification('password-reset', identifier, 'digest');
      expect(taken?.tokenHash).toBe('digest');
      expect(await find('digest')).toBeNull();
    },
  },
  {
    name: 'issuing a new token for one purpose and address invalidates the previous one',
    async run({ adapter, clock }) {
      const identifier = emailOf('reissue');
      await adapter.putVerification(verification(identifier, clock.now(), 'first'));
      await adapter.putVerification(verification(identifier, clock.now(), 'second'));
      expect(await adapter.takeVerification('password-reset', identifier, 'first')).toBeNull();
      expect(
        (await adapter.takeVerification('password-reset', identifier, 'second'))?.tokenHash,
      ).toBe('second');
    },
  },
  {
    name: 'relinking a linked provider account keeps its owner, id and age, and moves the tokens',
    async run({ adapter }) {
      const [owner, taker] = [await seedUser(adapter), await seedUser(adapter)];
      const providerAccountId = idOf('gh');
      const first: AuthAccount = {
        id: crypto.randomUUID(),
        userId: owner,
        provider: 'github',
        providerAccountId,
        accessToken: 'gho_first',
        refreshToken: null,
        expiresAt: null,
        createdAt: new Date('2026-08-09T12:00:00.000Z'),
      };
      await adapter.linkAccount(first);
      const answered = await adapter.linkAccount({
        ...first,
        id: crypto.randomUUID(),
        userId: taker,
        accessToken: 'gho_second',
        createdAt: new Date('2026-09-01T12:00:00.000Z'),
      });
      const stored = await adapter.findAccount('github', providerAccountId);
      for (const account of [answered, stored]) {
        expect([account?.id, account?.userId, account?.createdAt.getTime()]).toEqual([
          first.id,
          owner,
          first.createdAt.getTime(),
        ]);
        expect(account?.accessToken).toBe('gho_second');
      }
      expect((await adapter.listAccounts(owner)).map((row) => row.id)).toEqual([first.id]);
      expect(await adapter.listAccounts(taker)).toEqual([]);
    },
  },
  {
    // `unprovenEmail` is optional on the seam: an adapter that drops it is judged by the issuer's
    // configuration. One that keeps it must also move and clear it, or an address proven since
    // stays closed to its owner.
    name: 'a linked account keeps the address its issuer never proved until a relink clears it',
    async run({ adapter }) {
      const [id, email] = [crypto.randomUUID(), emailOf('unproven')];
      const account: AuthAccount = {
        id: crypto.randomUUID(),
        userId: id,
        provider: 'corp',
        providerAccountId: idOf('sub'),
        accessToken: null,
        refreshToken: null,
        expiresAt: null,
        createdAt: new Date('2026-08-09T12:00:00.000Z'),
      };
      const marked = { ...account, unprovenEmail: email };
      const { createdAt } = account;
      await adapter.createUser({
        id,
        email,
        passwordHash: null,
        orgId: null,
        roles: [],
        createdAt,
        account: marked,
      });
      await adapter.linkAccount(marked);
      const stored = async () => (await adapter.listAccounts(id)).map((row) => row.unprovenEmail);
      const [kept] = await stored();
      if (kept === undefined) return;
      expect(kept).toBe(email);
      expect((await adapter.findAccount('corp', account.providerAccountId))?.unprovenEmail).toBe(
        email,
      );
      expect((await adapter.linkAccount(account)).unprovenEmail).toBeUndefined();
      expect(await stored()).toEqual([undefined]);
      expect((await adapter.linkAccount(marked)).unprovenEmail).toBe(email);
    },
  },
  {
    name: 'listApiKeys answers newest first, then by id descending',
    async run({ adapter }) {
      const owner = crypto.randomUUID();
      const [a1, b2, c3] = [idOf('a1'), idOf('b2'), idOf('c3')];
      await adapter.putApiKey(apiKey(a1, owner, '2026-08-01T00:00:00.000Z'));
      await adapter.putApiKey(apiKey(c3, owner, '2026-09-01T00:00:00.000Z'));
      await adapter.putApiKey(apiKey(b2, owner, '2026-09-01T00:00:00.000Z'));
      // `conformance-c3-…` sorts after `conformance-b2-…`: the tie on created_at is broken by id.
      expect((await adapter.listApiKeys(owner)).map((key) => key.id)).toEqual([c3, b2, a1]);
    },
  },
  {
    // `name` and `listApiKeysByOrg` are optional on the seam: an adapter written before
    // them is refused per call (`X_NOT_IMPLEMENTED`), so nothing here is asked of it at all.
    name: 'an org’s keys are paged newest first, named, ended ones included, no hash and no other org',
    async run({ adapter, clock }) {
      if (adapter.listApiKeysByOrg === undefined) return;
      const [org, other] = [crypto.randomUUID(), crypto.randomUUID()];
      const at = (id: string, day: string, over: Partial<AuthApiKeyRecord> = {}) =>
        adapter.putApiKey({
          ...apiKey(id, crypto.randomUUID(), `2026-08-0${day}T00:00:00.000Z`),
          orgId: org,
          ...over,
        });
      const [a, b, c, d] = [idOf('a'), idOf('b'), idOf('c'), idOf('d')];
      await at(a, '1', { name: '  CI deploys ' });
      // Three of one instant: a page that seeks by time alone skips or repeats one of them.
      for (const id of [c, d, b]) await at(id, '2');
      await at(idOf('elsewhere'), '3', { orgId: other });
      await adapter.revokeApiKey(c, clock.now());
      const page = (after: string | null, limit = 2) =>
        adapter.listApiKeysByOrg?.(org, { after, limit }) ??
        expect.unreachable('the member went away between two calls');

      const first = await page(null);
      expect(first.rows.map((key) => key.id)).toEqual([d, c]);
      expect(first.hasMore).toBe(true);
      expect(first.rows[1]?.revokedAt?.getTime()).toBe(clock.now().getTime());
      // Issued while somebody reads: a page already turned does not move under them.
      await at(idOf('newer'), '4');
      const second = await page(first.nextCursor);
      expect(second.rows.map((key) => key.id)).toEqual([b, a]);
      expect([second.hasMore, second.nextCursor]).toEqual([false, null]);
      expect(second.rows[1]?.name).toBe('CI deploys');
      expect(second.rows.every((key) => !('keyHash' in key))).toBe(true);
      expect((await adapter.findApiKeyById(a))?.name).toBe('CI deploys');
      const [newest] = (await page(null, 50)).rows;
      expect(newest !== undefined && 'name' in newest).toBe(false);

      // A cursor belongs to the org it was minted for, and a made-up one to nobody.
      const foreign = adapter.listApiKeysByOrg(other, { after: first.nextCursor, limit: 2 });
      expect(await refusal(foreign)).toStartWith('X_CURSOR_INVALID');
      expect(await refusal(page('made-up'))).toStartWith('X_CURSOR_INVALID');
      expect((await page(null, 4)).hasMore).toBe(true);
      expect((await page(null, 5)).hasMore).toBe(false);
    },
  },
  {
    name: 'an api key is found, touched, and revoked exactly once',
    async run({ adapter, clock }) {
      const id = idOf('key');
      await adapter.putApiKey(apiKey(id, crypto.randomUUID(), '2026-08-01T00:00:00.000Z'));
      await adapter.touchApiKey(id, clock.now());
      expect((await adapter.findApiKeyById(id))?.lastUsedAt?.getTime()).toBe(clock.now().getTime());
      expect(await adapter.revokeApiKey(id, clock.now())).toBe(true);
      expect(await adapter.revokeApiKey(id, clock.now())).toBe(false);
      expect((await adapter.findApiKeyById(id))?.revokedAt?.getTime()).toBe(clock.now().getTime());
      expect(await adapter.findApiKeyById(idOf('nobody'))).toBeNull();
      expect(await adapter.revokeApiKey(idOf('nobody'), clock.now())).toBe(false);
    },
  },
  {
    // Optional on the seam, and nothing is asked of an adapter without it. The instant is long past,
    // so a store that already holds keys of its own loses none a test of it counts on.
    name: 'ended api keys go a batch at a time, by when they ended, and no key that works',
    async run({ adapter }) {
      if (adapter.deleteEndedApiKeys === undefined) return;
      const before = new Date('2001-01-01T00:00:00.000Z');
      const earlier = new Date(before.getTime() - 1);
      const put = async (name: string, over: Partial<AuthApiKeyRecord> = {}) => {
        const { id } = await adapter.putApiKey({
          ...apiKey(idOf(name), crypto.randomUUID(), '2000-01-01T00:00:00.000Z'),
          ...over,
        });
        return id;
      };
      const live = await put('live');
      const later = await put('later', { expiresAt: new Date('2999-01-01T00:00:00.000Z') });
      const atTheInstant = await put('at', { expiresAt: before });
      const expired = await put('expired', { expiresAt: earlier });
      const [first, second] = [await put('first'), await put('second')];
      for (const id of [first, second]) await adapter.revokeApiKey(id, earlier);

      expect(await adapter.deleteEndedApiKeys(before, 2)).toBe(2);
      expect(await adapter.deleteEndedApiKeys(before, 2)).toBe(1);
      expect(await adapter.deleteEndedApiKeys(before, 2)).toBe(0);
      const found = async (id: string) => (await adapter.findApiKeyById(id)) !== null;
      for (const id of [expired, first, second]) expect(await found(id)).toBe(false);
      for (const id of [live, later, atTheInstant]) expect(await found(id)).toBe(true);
    },
  },
];
