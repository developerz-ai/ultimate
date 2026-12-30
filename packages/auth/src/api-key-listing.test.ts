// A key's name and an org's key list: what is stored, what is shown, what is refused. The paging and
// ordering both adapters must share is `authAdapterConformance`'s; real Postgres is the live file's.

import { describe, expect, test } from 'bun:test';
import type { UltimateError } from '@ultimat3/core';
import { frozenClock, isUltimateError } from '@ultimat3/core';
import { listOrgApiKeys, MAX_API_KEY_PAGE } from './api-key-listing';
import { apiKeyActor, describeApiKey, issueApiKey, revokeApiKey, verifyApiKey } from './api-keys';
import { defineAuth } from './auth';
import { API_KEY_NAME_MAX } from './display-name';
import { MemoryAuthAdapter, memoryAuthAdapter } from './memory-adapter';

const START = 1_700_000_000_000;
const SCOPES = ['post:read'];

const refused = async (attempt: () => unknown): Promise<UltimateError> => {
  try {
    await attempt();
  } catch (error) {
    if (isUltimateError(error)) return error;
    throw error;
  }
  return expect.unreachable('expected a refusal');
};

const setup = () => {
  const clock = frozenClock(START);
  const adapter = memoryAuthAdapter(clock);
  return { clock, adapter, auth: defineAuth({ adapter, clock }) };
};

describe('unit · the name on an api key', () => {
  test('is trimmed, stored, read back and shown; a key without one has none', async () => {
    const { adapter, clock } = setup();
    const named = issueApiKey({ env: 'dev', scopes: SCOPES, name: '  CI deploys ', clock });
    const plain = issueApiKey({ env: 'dev', scopes: SCOPES, clock });
    expect(named.record.name).toBe('CI deploys');
    expect('name' in plain.record).toBe(false);
    for (const { record } of [named, plain]) await adapter.putApiKey(record);
    const stored = await adapter.findApiKeyById(named.record.id);
    expect(stored?.name).toBe('CI deploys');
    expect(describeApiKey(named.record).name).toBe('CI deploys');
    expect(describeApiKey(plain.record).name).toBeNull();
    // A listed key, which carries no hash, is described as the whole record is.
    const { keyHash: _hash, ...listed } = named.record;
    expect(describeApiKey(listed)).toEqual(describeApiKey(named.record));
  });

  test('is no part of the credential: not the token, not the hash, not the actor', async () => {
    const { adapter, clock } = setup();
    const { plaintext, record } = issueApiKey({ env: 'dev', scopes: SCOPES, name: 'Zed', clock });
    await adapter.putApiKey(record);
    expect(plaintext).not.toContain('Zed');
    const { name: _name, ...unnamed } = record;
    const verified = await verifyApiKey(adapter, plaintext, clock);
    expect(verified.record.keyHash).toBe(unnamed.keyHash);
    expect(apiKeyActor(verified)).toEqual(apiKeyActor({ record: unnamed, owner: null }));
    expect(JSON.stringify(apiKeyActor(verified))).not.toContain('Zed');
  });

  test('a name nobody could read back is refused, at issue and at the store', async () => {
    const { adapter, clock } = setup();
    const { record } = issueApiKey({ env: 'dev', scopes: SCOPES, clock });
    for (const name of ['', '   ', 'a\nb', '\u001b[31mred', 'x\uD800', 'a'.repeat(101)]) {
      for (const attempt of [
        () => issueApiKey({ env: 'dev', scopes: SCOPES, name, clock }),
        () => adapter.putApiKey({ ...record, name }),
      ]) {
        const error = await refused(attempt);
        expect(error.code).toBe('X_CONFIG_INVALID');
        expect(error.fix).toStartWith('issueApiKey({ env, scopes, name:');
      }
    }
    expect(API_KEY_NAME_MAX).toBe(100);
    // Characters as a person counts them, never UTF-16 code units.
    const emoji = '\u{1F511}'.repeat(API_KEY_NAME_MAX);
    expect(issueApiKey({ env: 'dev', scopes: SCOPES, name: emoji, clock }).record.name).toBe(emoji);
  });
});

describe("unit · an org's api keys", () => {
  test('revoked and expired keys are marked, not hidden, and no row holds a hash', async () => {
    const { adapter, auth, clock } = setup();
    const issue = async (name: string, over: { userId?: string; expiresAt?: Date } = {}) => {
      clock.advance(1_000);
      const { record } = issueApiKey({
        env: 'dev',
        scopes: SCOPES,
        name,
        orgId: 'org',
        clock,
        ...over,
      });
      await adapter.putApiKey(record);
      return record;
    };
    await issue('live', { userId: 'ada' });
    await issue('expired', { expiresAt: new Date(START + 10_000) });
    const both = await issue('both', { expiresAt: new Date(START + 10_000) });
    const revoked = await issue('revoked');
    for (const { id } of [both, revoked]) await revokeApiKey(adapter, id, clock);
    // The instant it names is the first one it is refused at, as `verifyApiKey` reads it.
    clock.advance(START + 10_000 - clock.now().getTime());

    const { rows, hasMore } = await listOrgApiKeys(auth, 'org');
    expect(hasMore).toBe(false);
    expect(rows.map((key) => [key.name, key.status, key.userId])).toEqual([
      ['revoked', 'revoked', null],
      ['both', 'revoked', null],
      ['expired', 'expired', null],
      ['live', 'active', 'ada'],
    ]);
    expect(JSON.stringify(rows)).not.toContain(both.keyHash);
    for (const row of rows) expect(Object.keys(row)).not.toContain('keyHash');
  });

  test('an adapter that answers whole records still leaks no hash', async () => {
    const { clock } = setup();
    const { record } = issueApiKey({ env: 'dev', scopes: SCOPES, orgId: 'org', clock });
    const generous = new (class extends MemoryAuthAdapter {
      override async listApiKeysByOrg() {
        return { rows: [record], nextCursor: null, hasMore: false } as const;
      }
    })(clock);
    const { rows } = await listOrgApiKeys(defineAuth({ adapter: generous, clock }), 'org');
    expect(JSON.stringify(rows)).not.toContain(record.keyHash);
  });

  test('a page is bounded, and a size that is no size is refused before the read', async () => {
    const { clock } = setup();
    const asked: number[] = [];
    const counting = new (class extends MemoryAuthAdapter {
      override async listApiKeysByOrg(
        ...[orgId, page]: Parameters<MemoryAuthAdapter['listApiKeysByOrg']>
      ) {
        asked.push(page.limit);
        return await super.listApiKeysByOrg(orgId, page);
      }
    })(clock);
    const auth = defineAuth({ adapter: counting, clock });
    await listOrgApiKeys(auth, 'org');
    await listOrgApiKeys(auth, 'org', { limit: 1_000_000 });
    expect(asked).toEqual([50, MAX_API_KEY_PAGE]);
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect((await refused(() => listOrgApiKeys(auth, 'org', { limit }))).code).toBe(
        'X_CONFIG_INVALID',
      );
    }
    expect(asked).toHaveLength(2);
  });

  test('an adapter written before the method lists the same pages, through listApiKeys', async () => {
    const { adapter, auth, clock } = setup();
    const older = new Proxy(adapter, {
      get(target, key) {
        if (key === 'listApiKeysByOrg') return undefined;
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const put = async (over: Partial<Parameters<typeof issueApiKey>[0]>) => {
      const { record } = issueApiKey({ env: 'dev', scopes: SCOPES, clock, ...over });
      await adapter.putApiKey(record);
      return record;
    };
    // Three of one instant, one ended, one of another org, and one owned by a USER of the org's id.
    const [first] = [await put({ orgId: 'org' }), await put({ orgId: 'org', name: 'CI' })];
    await put({ orgId: 'org', userId: 'ada' });
    await put({ orgId: 'other' });
    await put({ userId: 'org', orgId: 'other' });
    await revokeApiKey(adapter, first.id, clock);

    const through = async (of: typeof auth) => {
      const one = await listOrgApiKeys(of, 'org', { limit: 2 });
      const two = await listOrgApiKeys(of, 'org', { limit: 2, after: one.nextCursor });
      return [one, two].map((page) => ({ rows: page.rows, hasMore: page.hasMore }));
    };
    const listed = await through(defineAuth({ adapter: older, clock }));
    expect(listed).toEqual(await through(auth));
    expect(listed.map((page) => [page.rows.length, page.hasMore])).toEqual([
      [2, true],
      [1, false],
    ]);
    expect(JSON.stringify(listed)).not.toContain(first.keyHash);
  });
});
