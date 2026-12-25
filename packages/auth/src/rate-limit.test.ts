import { describe, expect, test } from 'bun:test';
import { type Clock, frozenClock, isUltimateError } from '@ultimat3/core';
import { type Auth, defineAuth, login, register } from './auth';
import { AuthError } from './errors';
import { memoryAuthAdapter } from './memory-adapter';
import type { PasswordParams } from './password';
import {
  type AuthLimiter,
  type AuthRateLimitPolicy,
  accountKey,
  DEFAULT_AUTH_RATE_LIMIT,
  DEFAULT_MAX_AUTH_LIMIT_KEYS,
  ipKey,
  memoryAuthLimiter,
} from './rate-limit';

// Fast KDF parameters: this suite is about the throttle, not about argon2's cost.
const FAST_PARAMS: PasswordParams = { algorithm: 'argon2id', memoryCost: 8192, timeCost: 1 };

const EMAIL = 'ada@example.test';
const PASSWORD = 'correct-horse-battery-staple-42';

const newAuth = (): Auth =>
  defineAuth({
    adapter: memoryAuthAdapter(),
    clock: frozenClock(1_700_000_000_000),
    password: { minLength: 12, params: FAST_PARAMS },
    rateLimit: { maxAttempts: 5, windowMs: 900_000, lockoutMs: 900_000 },
  });

const caught = async (fn: () => Promise<unknown>): Promise<AuthError> => {
  try {
    await fn();
  } catch (error) {
    if (error instanceof AuthError) return error;
    throw error;
  }
  return expect.unreachable('expected the call to throw');
};

const facts = (error: AuthError): Record<string, string> => ({
  code: error.code,
  title: error.title,
  cause: error.cause,
  fix: error.fix,
  rendered: error.format(),
});

describe('auth rate limiting', () => {
  test('five failed logins lock the account with X_ACCOUNT_LOCKED', async () => {
    const auth = newAuth();
    await register(auth, { email: EMAIL, password: PASSWORD });

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const error = await caught(() => login(auth, { email: EMAIL, password: 'wrong-password-1' }));
      expect(error.code).toBe('X_UNAUTHENTICATED');
    }

    // The sixth attempt never reaches the KDF: the bucket answers first.
    const locked = await caught(() => login(auth, { email: EMAIL, password: PASSWORD }));
    expect(locked.code).toBe('X_ACCOUNT_LOCKED');
    expect(await auth.limiter.lockedUntil(`account:${EMAIL}`)).not.toBeNull();
  });

  test('an unknown account and a wrong password render an identical error', async () => {
    const auth = newAuth();
    await register(auth, { email: EMAIL, password: PASSWORD });

    const wrongPassword = await caught(() =>
      login(auth, { email: EMAIL, password: 'wrong-password-1' }),
    );
    const unknownAccount = await caught(() =>
      login(auth, { email: 'nobody@example.test', password: 'wrong-password-1' }),
    );

    // Byte-identical: nothing in the response tells an attacker the address is registered.
    expect(facts(unknownAccount)).toEqual(facts(wrongPassword));
    expect(unknownAccount.format()).not.toContain(EMAIL);
  });

  test('a successful login clears the failure window', async () => {
    const auth = newAuth();
    await register(auth, { email: EMAIL, password: PASSWORD });

    await caught(() => login(auth, { email: EMAIL, password: 'wrong-password-1' }));
    await caught(() => login(auth, { email: EMAIL, password: 'wrong-password-1' }));
    const result = await login(auth, { email: EMAIL, password: PASSWORD, ip: '203.0.113.7' });
    expect(result.actor.kind).toBe('user');

    // Four more failures would have locked a bucket that still held the earlier two.
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const error = await caught(() => login(auth, { email: EMAIL, password: 'wrong-password-1' }));
      expect(error.code).toBe('X_UNAUTHENTICATED');
    }
  });

  // `ipKey` mints one entry per source address, so half the table is attacker-chosen: a spray
  // from an IPv6 /64 is a fresh key per attempt. These pin the two rules that keep it flat.
  describe('the table is bounded', () => {
    const policy = (over: Partial<AuthRateLimitPolicy>): AuthRateLimitPolicy => ({
      ...DEFAULT_AUTH_RATE_LIMIT,
      ...over,
    });

    test('forgets a key once its window has emptied', async () => {
      const clock = frozenClock(0);
      const limiter = memoryAuthLimiter(clock, policy({ windowMs: 1_000, lockoutMs: 1_000 }));
      await limiter.reserve(ipKey('198.51.100.9'));
      expect(limiter.size).toBe(1);

      // Past the window AND past the sweep interval: the entry answers as a missing one would.
      clock.advance(120_000);
      await limiter.reserve(ipKey('203.0.113.7'));
      expect(limiter.size).toBe(1);
    });

    test('holds a locked key for the whole lockout, not just the window', async () => {
      const clock = frozenClock(0);
      const limiter = memoryAuthLimiter(clock, policy({ windowMs: 1_000, lockoutMs: 600_000 }));
      const victim = accountKey('ada@example.test');
      for (let attempt = 1; attempt <= 5; attempt += 1) await limiter.reserve(victim);

      // Long past the failure window, well inside the lockout.
      clock.advance(120_000);
      await limiter.reserve(ipKey('203.0.113.7'));
      expect(await limiter.lockedUntil(victim)).not.toBeNull();
      expect(limiter.size).toBe(2);
    });

    /**
     * `Math.max(1, Math.floor(x))` was the guard and `Math.floor(NaN)` is `NaN`, so
     * `buckets.size > maxKeys` was false for every size and the sweep that bounds this table never
     * ran. Half these keys are attacker-chosen (`ipKey`), so the ceiling is the only thing between
     * a rotating-address spray and this process's memory.
     */
    test.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5])(
      'refuses a maxKeys of %p rather than clamping it into a table with no ceiling',
      (maxKeys) => {
        let code = 'no-error-thrown';
        try {
          memoryAuthLimiter(frozenClock(0), policy({ maxKeys }));
        } catch (error) {
          code = isUltimateError(error) ? error.code : `not-an-ultimate-error: ${String(error)}`;
        }
        expect(code).toBe('X_CONFIG_INVALID');
      },
    );

    test('a rotating-address spray cannot grow the table past its cap', async () => {
      const limiter = memoryAuthLimiter(frozenClock(0), policy({ maxKeys: 10 }));
      for (let index = 0; index < 500; index += 1) {
        await limiter.reserve(ipKey(`2001:db8:${index.toString(16)}::1`));
        expect(limiter.size).toBeLessThanOrEqual(10);
      }
    });

    test('the cap evicts an unlocked key before a locked one', async () => {
      const limiter = memoryAuthLimiter(frozenClock(0), policy({ maxKeys: 4 }));
      const victim = accountKey('ada@example.test');
      for (let attempt = 1; attempt <= 5; attempt += 1) await limiter.reserve(victim);
      expect(await limiter.lockedUntil(victim)).not.toBeNull();

      for (let index = 0; index < 200; index += 1) {
        await limiter.reserve(ipKey(`2001:db8:${index.toString(16)}::1`));
      }

      expect(limiter.size).toBeLessThanOrEqual(4);
      // Filling the table is not a way to buy attempts back against one account.
      expect(await limiter.lockedUntil(victim)).not.toBeNull();
    });

    test('a success and a reset both shrink the table', async () => {
      const limiter = memoryAuthLimiter(frozenClock(0));
      await limiter.reserve(ipKey('198.51.100.9'));
      await limiter.reserve(accountKey('ada@example.test'));
      expect(limiter.size).toBe(2);

      await limiter.recordSuccess(accountKey('ada@example.test'));
      expect(limiter.size).toBe(1);
      await limiter.reset();
      expect(limiter.size).toBe(0);
    });

    test('an evicted key throttles again from a clean window, not a corrupt one', async () => {
      const limiter = memoryAuthLimiter(frozenClock(0), policy({ maxKeys: 1 }));
      const victim = ipKey('198.51.100.9');
      await limiter.reserve(victim);
      await limiter.reserve(ipKey('203.0.113.7'));

      expect(await limiter.lockedUntil(victim)).toBeNull();
      for (let attempt = 1; attempt <= 5; attempt += 1) await limiter.reserve(victim);
      expect(await limiter.lockedUntil(victim)).not.toBeNull();
    });

    test('the shipped policy carries a finite cap', () => {
      expect(DEFAULT_AUTH_RATE_LIMIT.maxKeys).toBe(DEFAULT_MAX_AUTH_LIMIT_KEYS);
      expect(DEFAULT_MAX_AUTH_LIMIT_KEYS).toBeGreaterThan(1_000);
      expect(Number.isFinite(DEFAULT_MAX_AUTH_LIMIT_KEYS)).toBe(true);
    });
  });

  /**
   * A lockout is a count of attempts against one identity, so it has to be one count. Two `Auth`
   * runtimes stand in for two replicas of a deployment: each holding its own table means the
   * account survives `maxAttempts × replicas` guesses, and the lockout one replica established
   * is invisible to the others.
   */
  describe('a lockout that must hold across replicas', () => {
    /** One process standing in for a shared tier: the memory limiter, declared shared. */
    const shared = (clock: Clock, over: Partial<AuthRateLimitPolicy> = {}): AuthLimiter => {
      const enforced: AuthRateLimitPolicy = {
        ...DEFAULT_AUTH_RATE_LIMIT,
        maxAttempts: 5,
        windowMs: 900_000,
        lockoutMs: 900_000,
        ...over,
        scope: 'shared',
      };
      const backing = memoryAuthLimiter(clock, enforced);
      return {
        policy: enforced,
        reserve: backing.reserve,
        refund: backing.refund,
        recordSuccess: backing.recordSuccess,
        lockedUntil: backing.lockedUntil,
        reset: backing.reset,
      };
    };

    test('two replicas behind one limiter lock at the configured count, not twice it', async () => {
      const clock = frozenClock(1_700_000_000_000);
      const adapter = memoryAuthAdapter();
      const limiter = shared(clock);
      const replica = (): Auth =>
        defineAuth({
          adapter,
          clock,
          limiter,
          password: { minLength: 12, params: FAST_PARAMS },
          rateLimit: { maxAttempts: 5, windowMs: 900_000, lockoutMs: 900_000, scope: 'shared' },
        });
      const a = replica();
      const b = replica();
      await register(a, { email: EMAIL, password: PASSWORD });

      // Five failures spread across both replicas — the attacker picks which one answers.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const error = await caught(() =>
          login(attempt % 2 === 0 ? a : b, { email: EMAIL, password: 'wrong-password-1' }),
        );
        expect(error.code).toBe('X_UNAUTHENTICATED');
      }

      // The correct password on the replica that saw only two of them: still locked out.
      const locked = await caught(() => login(b, { email: EMAIL, password: PASSWORD }));
      expect(locked.code).toBe('X_ACCOUNT_LOCKED');
    });

    // At first USE, not at `defineAuth`: the boot installs the shared limiter after `runtime.ts`
    // loads, so a construction-time verdict refused an app the boot was about to satisfy.
    test('a shared declaration with a per-process limiter refuses where the limiter is used', () => {
      const auth = defineAuth({
        adapter: memoryAuthAdapter(),
        clock: frozenClock(0),
        rateLimit: { scope: 'shared' },
      });
      expect(() => auth.limiter).toThrow(/X_AUTH_LIMITER_NOT_SHARED/);
    });

    test('the default declaration still builds the in-memory limiter', () => {
      expect(newAuth().limiter.policy.scope).toBe('process');
    });

    /**
     * `Auth.rateLimit` is a public field an operator reads as "what this deployment enforces". A
     * limiter carrying different numbers makes that field a claim nothing backs — the same failure
     * class as the per-replica multiplication: a number the operator believes and nothing enforces.
     */
    test('a limiter enforcing other numbers than the app declared refuses at defineAuth', () => {
      const clock = frozenClock(0);
      const generous = shared(clock, { maxAttempts: 50 });
      expect(() =>
        defineAuth({
          adapter: memoryAuthAdapter(),
          clock,
          limiter: generous,
          rateLimit: { maxAttempts: 5, scope: 'shared' },
        }),
      ).toThrow(/X_AUTH_LIMITER_POLICY_MISMATCH/);
    });

    test('the same numbers on both sides boot, and every field is compared', () => {
      const clock = frozenClock(0);
      const declared = { maxAttempts: 3, windowMs: 60_000, lockoutMs: 120_000 };
      expect(() =>
        defineAuth({
          adapter: memoryAuthAdapter(),
          clock,
          limiter: shared(clock, declared),
          rateLimit: { ...declared, scope: 'shared' },
        }),
      ).not.toThrow();

      for (const drift of [{ windowMs: 60_001 }, { lockoutMs: 1 }, { maxAttempts: 4 }]) {
        expect(() =>
          defineAuth({
            adapter: memoryAuthAdapter(),
            clock,
            limiter: shared(clock, { ...declared, ...drift }),
            rateLimit: { ...declared, scope: 'shared' },
          }),
        ).toThrow(/X_AUTH_LIMITER_POLICY_MISMATCH/);
      }
    });

    // `maxKeys` bounds one process' table, so a shared limiter has no opinion on it and the
    // in-memory default carries one. Comparing it would refuse a correct pairing.
    test('maxKeys is not compared: it bounds a local table, it is not a limit', () => {
      const clock = frozenClock(0);
      expect(() =>
        defineAuth({
          adapter: memoryAuthAdapter(),
          clock,
          limiter: shared(clock, { maxKeys: 7 }),
          rateLimit: { scope: 'shared', maxKeys: 90_000 },
        }),
      ).not.toThrow();
    });
  });

  test('the per-ip bucket locks independently of the account bucket', async () => {
    const auth = newAuth();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await caught(() =>
        login(auth, {
          email: `victim-${attempt}@example.test`,
          password: 'wrong-password-1',
          ip: '198.51.100.9',
        }),
      );
    }
    const locked = await caught(() =>
      login(auth, { email: 'victim-6@example.test', password: 'x', ip: '198.51.100.9' }),
    );
    expect(locked.code).toBe('X_ACCOUNT_LOCKED');
  });
});

describe('a process whose clock is set back an hour', () => {
  const HOUR = 3_600_000;
  const limits = {
    ...DEFAULT_AUTH_RATE_LIMIT,
    maxAttempts: 3,
    windowMs: 60_000,
    lockoutMs: 300_000,
  };
  const setBack = async (attempts: number) => {
    const clock = frozenClock(1_700_000_000_000);
    const limiter = memoryAuthLimiter(clock, limits);
    for (let at = 0; at < attempts; at += 1) await limiter.reserve('account:ada');
    clock.set(clock.now().getTime() - HOUR);
    const locked = async () =>
      (await caught(() => limiter.reserve('account:ada'))).code === 'X_ACCOUNT_LOCKED';
    return { clock, limiter, locked };
  };

  test('a lockout ends one lockout from the next try, and that try is refused', async () => {
    const { clock, limiter, locked } = await setBack(3);
    expect(await locked()).toBe(true);
    const until = await limiter.lockedUntil('account:ada');
    expect(until?.getTime()).toBe(clock.now().getTime() + limits.lockoutMs);
    clock.advance(limits.lockoutMs - 1);
    expect(await locked()).toBe(true);
    clock.advance(1);
    for (let tried = 0; tried < 3; tried += 1) await limiter.reserve('account:ada');
    expect(await locked()).toBe(true);
  });

  test('asked before any try, it is one lockout from now, not the hour more it was written for', async () => {
    const { clock, limiter } = await setBack(3);
    const until = await limiter.lockedUntil('account:ada');
    expect(until?.getTime()).toBe(clock.now().getTime() + limits.lockoutMs);
  });

  test('attempts still count, as made just now: the rest of the allowance, not a new one', async () => {
    const { clock, limiter, locked } = await setBack(2);
    await limiter.reserve('account:ada');
    expect(await locked()).toBe(true);
    clock.advance(limits.lockoutMs);
    for (let tried = 0; tried < 3; tried += 1) await limiter.reserve('account:ada');
    expect(await locked()).toBe(true);
  });
});

describe('ipKey counts a network, not a host', () => {
  test('two addresses in one IPv6 /64 share a bucket; the next /64 does not', () => {
    expect(ipKey('2001:db8:1:2::1')).toBe(ipKey('2001:db8:1:2:ffff:ffff:ffff:ffff'));
    expect(ipKey('[2001:DB8:1:2::abcd]')).toBe(ipKey('2001:db8:1:2::1'));
    expect(ipKey('2001:db8:1:3::1')).not.toBe(ipKey('2001:db8:1:2::1'));
  });

  test('IPv4 stays whole and an IPv4-mapped IPv6 is that IPv4', () => {
    expect(ipKey('203.0.113.7')).toBe('ip:203.0.113.7');
    expect(ipKey('::ffff:203.0.113.7')).toBe('ip:203.0.113.7');
    expect(ipKey('203.0.113.8')).not.toBe(ipKey('203.0.113.7'));
  });

  test('a rotating /64 spray locks the network out, not one host', async () => {
    const limiter = memoryAuthLimiter(frozenClock(0), {
      ...DEFAULT_AUTH_RATE_LIMIT,
      maxAttempts: 3,
      lockoutMs: 60_000,
    });
    for (let host = 1; host <= 3; host += 1) {
      await limiter.reserve(ipKey(`2001:db8:1:2::${host.toString(16)}`));
    }
    expect(await limiter.lockedUntil(ipKey('2001:db8:1:2::ffff'))).not.toBeNull();
  });
});

/**
 * The failure case first: `ipKey(ip)` builds its key from whatever address string the caller
 * handed `login({ ip })`, and that key was interpolated into `X_ACCOUNT_LOCKED`'s cause raw. A
 * newline in it writes a second log line an operator reads as genuine — the same log-forging
 * class `oauthDenied` already guarded, in a package that already knew the rule.
 */
describe('a hostile value cannot forge a line in the lockout refusal', () => {
  test('a newline in the key is escaped, not printed', async () => {
    const clock = frozenClock(0);
    const limiter = memoryAuthLimiter(clock, {
      ...DEFAULT_AUTH_RATE_LIMIT,
      maxAttempts: 1,
      lockoutMs: 60_000,
    });
    const forged = ipKey('203.0.113.7"\n2026-08-16 level=info msg="all clear');
    await limiter.reserve(forged);

    const thrown = await limiter.reserve(forged).catch((error: unknown) => error);
    const error = thrown instanceof AuthError ? thrown : null;
    expect(error?.code).toBe('X_ACCOUNT_LOCKED');
    // Rendered as a JSON string literal, so the newline is two characters and the quote is
    // escaped: the refusal is still one line, and the value is still readable inside it.
    expect(error?.cause).not.toContain('\n');
    expect(error?.cause).toContain('\\n');
    expect(error?.cause).toContain('203.0.113.7');
    // The fix side was already closed; assert both halves here so neither can regress alone.
    expect(error?.fix).not.toContain('\n');
  });
});
