// A first provider sign-in cut part-way — a pod killed, a pool timeout, a second tab — and the
// retry after it. The person must end up signed in as themselves, and an account whose address was
// never verified must never be claimed this way, however unused it looks.

import { beforeEach, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import type { AuthAccount, AuthUser, CreateUserInput } from './adapter';
import { type Auth, defineAuth, logout } from './auth';
import { AuthError } from './errors';
import { UNVERIFIED_ACCOUNT_RECOVERY_FIX } from './link-login';
import { MemoryAuthAdapter } from './memory-adapter';
import { type OAuthGrants, signInWithOAuth } from './oauth-login';
import { codeOf, NOW, profile, tokens } from './oauth-login-fixture';
import { createSession } from './session';
import { passwordReset } from './verify';

const clock = frozenClock(NOW);
const authOver = (adapter: MemoryAuthAdapter, link?: 'never'): Auth =>
  defineAuth({
    adapter,
    clock,
    providers: ['github', 'google'],
    ...(link === undefined ? {} : { link }),
  });
const signIn = (auth: Auth, grants?: OAuthGrants) =>
  signInWithOAuth(auth, {
    profile: profile(),
    tokens: tokens(),
    ...(grants === undefined ? {} : { grants }),
  });

/** Every write counted; the `cutAfter`th is the last one that lands before the process dies. */
class CuttingAdapter extends MemoryAuthAdapter {
  writes = 0;
  cutAfter = Number.POSITIVE_INFINITY;
  readonly #cut = new TypeError('connection reset');
  #next(): void {
    this.writes += 1;
    if (this.writes > this.cutAfter) throw this.#cut;
  }
  override async createUser(input: CreateUserInput): Promise<AuthUser> {
    this.#next();
    return await super.createUser(input);
  }
  override async updateUser(id: string, patch: Parameters<MemoryAuthAdapter['updateUser']>[1]) {
    this.#next();
    return await super.updateUser(id, patch);
  }
  override async linkAccount(account: AuthAccount): Promise<AuthAccount> {
    this.#next();
    return await super.linkAccount(account);
  }
}

/** An app's own adapter that predates `CreateUserInput.emailVerifiedAt` and `.account`. */
class OlderAdapter extends CuttingAdapter {
  override async createUser(input: CreateUserInput): Promise<AuthUser> {
    const { emailVerifiedAt: _stamp, account: _account, ...known } = input;
    return await super.createUser(known);
  }
}

let adapter: MemoryAuthAdapter;

beforeEach(() => {
  adapter = new MemoryAuthAdapter(clock);
});

/** An account with no verified address and no credential: a door of the app's own signs it in. */
const unverified = (overrides: Partial<CreateUserInput> = {}): Promise<AuthUser> =>
  adapter.createUser({
    id: 'ada',
    email: 'ada@example.com',
    passwordHash: null,
    orgId: null,
    roles: [],
    createdAt: NOW,
    ...overrides,
  });

describe('unit · a first sign-in cut after any one of its writes', () => {
  /** Cut after `cutAfter` writes, then the same person tries again on a healthy database. */
  const retryAfter = async (cutting: CuttingAdapter, cutAfter: number, link?: 'never') => {
    cutting.cutAfter = cutAfter;
    await expect(signIn(authOver(cutting, link))).rejects.toThrow('connection reset');
    cutting.cutAfter = Number.POSITIVE_INFINITY;
    return await signIn(authOver(cutting, link));
  };

  for (const [name, link, cutting, cutAfter] of [
    ['a shipped adapter', undefined, new CuttingAdapter(clock), 1],
    ['a shipped adapter', 'never', new CuttingAdapter(clock), 1],
    ["an app's older adapter, stamped but not linked", undefined, new OlderAdapter(clock), 2],
  ] as const) {
    test(`${name}, link ${link ?? 'default'}: the retry signs in`, async () => {
      const retried = await retryAfter(cutting, cutAfter, link);
      const row = await cutting.findUserByEmail('ada@example.com');
      expect(row?.id).toBe(retried.actor.id);
      expect(row?.emailVerifiedAt).toEqual(NOW);
      expect((await cutting.findAccount('github', '583231'))?.userId).toBe(retried.actor.id);
    });
  }

  test("an app's older adapter, not even stamped: refused, never guessed at", async () => {
    expect(await codeOf(retryAfter(new OlderAdapter(clock), 1))).toBe('X_UNAUTHENTICATED');
  });

  test('the row, its stamp and its link are one write', async () => {
    const counting = new CuttingAdapter(clock);
    counting.cutAfter = 1;
    await signIn(authOver(counting)).catch(() => undefined);
    const row = await counting.findUserByEmail('ada@example.com');
    expect(row?.emailVerifiedAt).toEqual(NOW);
    expect((await counting.findAccount('github', '583231'))?.userId).toBe(row?.id ?? '');
  });
});

describe('unit · two tabs of one first sign-in', () => {
  test('the loser of the create signs in as the winner', async () => {
    const slow = new (class extends MemoryAuthAdapter {
      override async findUserByEmail(email: string): Promise<AuthUser | null> {
        const found = await super.findUserByEmail(email);
        // Both tabs have read "nobody" before either writes.
        await new Promise((resolve) => setImmediate(resolve));
        return found;
      }
    })(clock);
    const both = authOver(slow);
    const [one, two] = await Promise.all([signIn(both), signIn(both)]);
    expect(one.actor.id).toBe(two.actor.id);
    expect(await slow.listAccounts(one.actor.id)).toHaveLength(1);
  });

  test('losing the address to somebody ELSE is still the refused write', async () => {
    const raced = new (class extends MemoryAuthAdapter {
      override async findUserByEmail(): Promise<AuthUser | null> {
        return null;
      }
    })(clock);
    await raced.createUser({
      id: 'other',
      email: 'ada@example.com',
      passwordHash: 'argon2id$…',
      orgId: null,
      roles: [],
      createdAt: NOW,
    });
    expect(await codeOf(signIn(authOver(raced)))).toBe('X_AUTH_WRITE_FAILED');
    expect(await raced.listAccounts('other')).toEqual([]);
  });
});

describe('unit · an account whose address was never verified', () => {
  /** What its owner did with it, each through a door that stamps nothing, and all of it now gone. */
  const used: Readonly<Record<string, (auth: Auth) => Promise<unknown>>> = {
    'signed in, then signed out': async (own) => {
      const { token } = await createSession(own.sessions, { userId: 'ada', mfaSatisfied: true });
      await logout(own, token);
    },
    'signed in, the session expired and was swept': async (own) => {
      await createSession(own.sessions, { userId: 'ada', mfaSatisfied: true });
      await own.adapter.deleteSessionsCreatedBefore(new Date(NOW.getTime() + 1));
    },
    'signed in with a passkey, since removed': async (own) => {
      await own.adapter.putPasskey({
        id: 'p',
        userId: 'ada',
        publicKey: 'AA',
        algorithm: -7,
        signCount: 0,
        transports: [],
        createdAt: NOW,
        lastUsedAt: NOW,
      });
      await own.adapter.deletePasskey('ada', 'p');
    },
    'nothing at all, as a sign-in cut after its first write leaves it': async () => undefined,
  };

  for (const [name, use] of Object.entries(used)) {
    for (const link of [undefined, 'never'] as const) {
      test(`${name}, link ${link ?? 'default'}: no provider may claim it`, async () => {
        await unverified();
        const own = authOver(adapter, link);
        await use(own);
        for (const grants of [undefined, { orgId: null, roles: ['admin'] }]) {
          expect(await codeOf(signIn(own, grants))).toBe('X_UNAUTHENTICATED');
        }
        expect((await adapter.findUserById('ada'))?.emailVerifiedAt).toBeNull();
        expect(await adapter.listAccounts('ada')).toEqual([]);
        expect(await adapter.listSessions('ada')).toEqual([]);
      });
    }
  }

  test('the refusal names the recovery a mailed link names, and an account recovered so links', async () => {
    await unverified();
    const own = authOver(adapter);
    const refused = await signIn(own).catch((error: unknown) => error);
    if (!(refused instanceof AuthError)) return expect.unreachable('the account was claimed');
    // One instruction for one state: stamping the address alone would leave the account open to
    // whoever registered it, beside the person the provider vouched for.
    expect(refused.fix).toBe(UNVERIFIED_ACCOUNT_RECOVERY_FIX);

    const runtime = { store: adapter, clock, mail: { send: async () => undefined } };
    const mailed = { identifier: 'ada@example.com', locale: 'en' };
    const { token } = await passwordReset.issue(runtime, mailed);
    await passwordReset.consume(runtime, { identifier: mailed.identifier, token });
    await adapter.updateUser('ada', { emailVerifiedAt: clock.now() });
    expect((await signIn(own)).actor.id).toBe('ada');
  });

  test('one that holds a password is still told to use it', async () => {
    await unverified({ passwordHash: 'argon2id$…' });
    const refused = await signIn(authOver(adapter)).catch((error: unknown) => error);
    if (!(refused instanceof AuthError)) return expect.unreachable('the account was claimed');
    expect(refused.fix).toStartWith('await login(auth, { email, password })');
  });
});
