import { describe, expect, test } from 'bun:test';
import type { CacheTierName } from './cache-vocabulary';
import { type AppConfig, type AppConfigInput, defineConfig, INBOX_RETENTION_KEYS } from './config';
import { isUltimateError, type UltimateError } from './errors';

describe('defineConfig', () => {
  test('fills every section with defaults from a one-line config', () => {
    const config = defineConfig({ name: 'myapp' });

    expect(config.theme).toEqual({ defaultMode: 'system' });
    expect(config.pwa.enabled).toBe(false);
    expect(config.database).toEqual({ driver: 'postgres', ssl: false, rowSecurity: false });
    expect(config.jobs.queues).toEqual(['default']);
    expect(config.ai.mcp).toEqual({ expose: true });
    expect(Object.isFrozen(config)).toBe(true);
  });

  test('names no key the framework does not read', () => {
    // `JobsConfig.driver`'s shape, three more times: `auth.afterSignInPath`, `pwa.installPrompt`
    // and `ai.modelEnv` were each declared, defaulted and merged here and read by NO file, so an
    // app setting one got silence. Key SETS, not spot checks — a spot check cannot see a fourth.
    // `realtime`'s own key set has its own describe below, beside the two fields deleted from it.
    const config = defineConfig({ name: 'myapp' });

    expect(Object.keys(config.auth).sort()).toEqual(['signInPath']);
    expect(Object.keys(config.pwa).sort()).toEqual([
      'backgroundSync',
      'colors',
      'enabled',
      'name',
      'offline',
      'push',
    ]);
    expect(Object.keys(config.ai).sort()).toEqual(['mcp']);
  });

  test('overlays let config/ split by concern, last one wins', () => {
    const config = defineConfig(
      { name: 'myapp', roles: ['web', 'worker'] },
      { jobs: { concurrency: 32 } },
      { realtime: { enabled: true, maxSocketsPerActor: 4 } },
    );

    expect(config.jobs.concurrency).toBe(32);
    // untouched keys still come from defaults — 3, the retry a job declaring none has always had
    expect(config.jobs.maxAttempts).toBe(3);
    expect(config.realtime.maxSocketsPerActor).toBe(4);
    expect(config.roles).toEqual(['web', 'worker']);
  });

  test('collects every problem into one X_CONFIG_INVALID', () => {
    let caught: unknown;
    try {
      defineConfig({
        name: 'My App',
        roles: [],
        jobs: { backoff: 'linear' as never },
        theme: { defaultMode: 'blue' as never },
      });
    } catch (thrown) {
      caught = thrown;
    }

    expect(isUltimateError(caught)).toBe(true);
    const error = caught as UltimateError;
    expect(error.code).toBe('X_CONFIG_INVALID');
    expect(error.cause).toContain('name "My App"');
    expect(error.cause).toContain('roles must list at least one runtime role');
    expect(error.cause).toContain('jobs.backoff "linear"');
    expect(error.cause).toContain('theme.defaultMode "blue"');
    expect(error.fix).toContain('x verify');
  });

  // `NAME_RE.test(undefined)` tests the STRING "undefined", which matches: an untyped config with no
  // name was accepted and named "undefined". Every missing or non-string name is refused by shape.
  test.each([undefined, null, 42])('a name of %p is refused, never read as a string', (name) => {
    const error = (() => {
      try {
        defineConfig({ name } as unknown as AppConfigInput);
      } catch (thrown) {
        return thrown;
      }
      return expect.unreachable('defineConfig accepted a config with no string name');
    })();
    expect(isUltimateError(error) ? error.code : 'not coded').toBe('X_CONFIG_INVALID');
    expect(isUltimateError(error) ? error.cause : '').toContain('name must be a string');
    expect(isUltimateError(error) ? error.fix : '').toContain('x verify');
  });

  // 31.0.0 deleted `realtime.transport` and `realtime.urlEnv`: the bus is the `transport` adapter
  // port. A pre-31 config still writing either is refused by name (`config-removed.ts`), including
  // the `'redis'` an untyped config could carry — no union is left to name it against.
  test('a transport written in app.config.ts is refused, naming runtime.ts', () => {
    let thrown: unknown;
    try {
      defineConfig({ name: 'myapp', realtime: JSON.parse('{"transport":"redis"}') });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as UltimateError).code).toBe('X_CONFIG_INVALID');
    expect((thrown as UltimateError).cause).toContain('realtime.transport was removed in 31.0.0');
    expect((thrown as UltimateError).fix).toContain('apps/<app>/runtime.ts');
  });
});

// The BUILD error half — `cache: { tiers: ['isr'] }` no longer compiling — lives in `type-pins.ts`
// for the reason stated below: `tsconfig.json` excludes `*.test.ts`. This is the RUNTIME half,
// which is what an untyped config file or an 8.0.0 app compiled against the old union reaches.
describe('cache tiers name rungs the ladder can actually build', () => {
  /** An 8.0.0 spelling arriving from a config file nothing typechecked. */
  const legacy = (tiers: readonly string[]): (() => AppConfig) => {
    const cache = { tiers: tiers as readonly CacheTierName[] };
    return () => defineConfig({ name: 'myapp', cache });
  };

  test('defaults to the two process-local rungs, under the ladder own names', () => {
    // `['memo', 'lru']` until 2026-08-22, and `memo` is a rung `sortTiers` places at -1.
    expect(defineConfig({ name: 'myapp' }).cache.tiers).toEqual(['request-memo', 'lru']);
  });

  test('accepts every name the ladder orders by', () => {
    const tiers: readonly CacheTierName[] = ['request-memo', 'lru', 'redis', 'cdn'];
    expect(defineConfig({ name: 'myapp', cache: { tiers } }).cache.tiers).toEqual(tiers);
  });

  test("refuses 'isr' — the value 8.0.0 accepted and no tier could serve", () => {
    // Observed before the fix: `defineConfig` returned `tiers: ['isr']` and threw nothing, so the
    // app booted believing it had asked for a cache rung that does not exist.
    expect(legacy(['isr'])).toThrow(/cache.tiers contains "isr"/);
  });

  test('refuses both renamed spellings, and names the rename in the fix', () => {
    let caught: unknown;
    try {
      legacy(['memo', 'lru', 'shared'])();
    } catch (thrown) {
      caught = thrown;
    }
    if (!isUltimateError(caught)) return expect.unreachable('defineConfig accepted a dead tier');
    expect(caught.code).toBe('X_CONFIG_INVALID');
    // Both, in one throw: a validator reporting only the first costs an operator two deploys.
    expect(caught.cause).toContain('"memo"');
    expect(caught.cause).toContain('"shared"');
    expect(caught.fix).toContain('memo becomes request-memo');
    expect(caught.fix).toContain('shared becomes redis');
    // Still ends in a command that can be pasted.
    expect(caught.fix.endsWith('x verify')).toBe(true);
  });

  // A config file nothing typechecked can put anything in the list. `${tier}` threw a bare
  // `TypeError` for a Symbol and for a null-prototype object, so the operator got a stack trace
  // where the coded refusal belonged — the cause renders through `renderCauseValue` instead.
  test.each([
    ['a symbol', Symbol('edge')],
    ['a null-prototype object', Object.create(null)],
  ])('refuses %s as a tier with X_CONFIG_INVALID, not a TypeError', (_label, tier) => {
    let caught: unknown;
    try {
      legacy([tier as string])();
    } catch (thrown) {
      caught = thrown;
    }
    if (!isUltimateError(caught)) return expect.unreachable('defineConfig threw an uncoded error');
    expect(caught.code).toBe('X_CONFIG_INVALID');
    expect(caught.cause).toContain('cache.tiers contains ');
  });

  // `driver` and `urlEnv` were the SECOND way to ask for Redis, and the losing one: the ladder is
  // built from `tiers`, so `driver: 'redis'` beside `tiers: ['request-memo', 'lru']` — the shape
  // `examples/dummy/app.config.ts` shipped — asked for a rung that was never built. Deleted
  // 2026-08-22; the build error is `type-pins.ts`, this is what an untyped config file reaches.
  test('carries no driver and no urlEnv — the tiers ARE the selection', () => {
    const cache = defineConfig({ name: 'myapp' }).cache;

    expect(Object.keys(cache).sort()).toEqual(['defaultTtlMs', 'tiers']);
    expect('driver' in cache).toBe(false);
    expect('urlEnv' in cache).toBe(false);
  });
});

// The claim that `poolSize` / `urlEnv` / `schema` are now a BUILD error lives in `type-pins.ts`,
// not here: `tsconfig.json` excludes `*.test.ts`, so a `@ts-expect-error` written in this file is
// never read by `tsc` and asserts nothing.
describe('database config carries only what something reads', () => {
  test('the fields that remain still default and still overlay', () => {
    expect(defineConfig({ name: 'myapp' }).database).toEqual({
      driver: 'postgres',
      ssl: false,
      rowSecurity: false,
    });
    expect(defineConfig({ name: 'myapp', database: { ssl: true } }).database.ssl).toBe(true);
    expect(defineConfig({ name: 'myapp', database: { rowSecurity: true } }).database).toEqual({
      driver: 'postgres',
      ssl: false,
      rowSecurity: true,
    });
  });

  // Optional, no default: the boot's own 500 ms stands until an app names a figure (`0` is off).
  test('slowStatementMs is carried when declared and absent when not', () => {
    expect(defineConfig({ name: 'myapp' }).database).not.toHaveProperty('slowStatementMs');
    expect(
      defineConfig({ name: 'myapp', database: { slowStatementMs: 200 } }).database.slowStatementMs,
    ).toBe(200);
    expect(
      defineConfig({ name: 'myapp', database: { slowStatementMs: 0 } }).database.slowStatementMs,
    ).toBe(0);
  });
});

describe('realtime section', () => {
  const KEYS = ['enabled', 'maxQueued', 'maxSocketsPerActor', 'maxSubscriptionsPerActor'];
  // Two fields have been deleted from this section for one reason. `heartbeatMs` was declared,
  // defaulted to 15_000 and read by NOTHING — the socket heartbeat is the client's own option and
  // the presence beat is derived from the TTL (`PresenceRegistry.heartbeatMs`). `tier` accepted
  // `'channels' | 'live-queries' | 'local-first'`, defaulted to `'channels'`, was documented with
  // per-value semantics, was set by both tracked apps — and was compared, branched on and
  // dereferenced by nothing, so all three values were one behaviour. Axiom 1: one knob, and it has
  // to be a knob. Deleted 2026-08-19 and 2026-08-23; this is what stops either coming back,
  // since a re-added field sails through `section()` unnoticed.
  test('carries neither heartbeatMs nor tier — only the fields something reads', () => {
    const config = defineConfig({ name: 'myapp' });

    expect(Object.keys(config.realtime).sort()).toEqual(KEYS);
    expect('heartbeatMs' in config.realtime).toBe(false);
    expect('tier' in config.realtime).toBe(false);
  });

  // An overlay is the widest path a key can re-enter by: it is merged last, it wins, and
  // `section()` copies whatever the patch carries onto the output. So the key set has to hold
  // after one too, or the deletion is real in `defaults()` alone.
  test('an overlay that patches the section adds no key to it', () => {
    const config = defineConfig(
      { name: 'myapp' },
      { realtime: { enabled: false, maxSocketsPerActor: 2 } },
    );

    expect(Object.keys(config.realtime).sort()).toEqual(KEYS);
    expect(config.realtime.enabled).toBe(false);
  });
});

/**
 * `jobs.driver` accepted `'postgres' | 'redis' | 'nats'` and was read by NOTHING — boot always
 * built the Postgres driver, so `jobs: { driver: 'redis' }` did not throw, did not warn, and silently
 * gave you Postgres. Deleted in 5.0.0.
 *
 * Asserted at RUNTIME and not only by the compiler, because the compiler is exactly what missed it:
 * this file's overlay test passed `{ jobs: { driver: 'redis' } }` and asserted `config.jobs.driver`
 * came back — green for as long as the field existed, and still green the moment it was deleted,
 * because a spread carries a key no type names. A type-level guard alone would have the same hole.
 */
describe('the dead jobs.driver field', () => {
  test('the default config declares no driver', () => {
    const config = defineConfig({ name: 'myapp' });
    expect(Object.hasOwn(config.jobs, 'driver')).toBe(false);
  });

  /**
   * An `app.config.ts` written before 5.0.0, as a JS caller or a `// @ts-expect-error` away from
   * one. Until 25.0.0 it booted and the key rode through the spread, selecting nothing — the silent
   * Postgres it always was. It is REFUSED now (`config-removed.ts`), naming the seam that works.
   */
  test('a stale config carrying one is refused, naming the runtime.ts line', () => {
    try {
      defineConfig({ name: 'myapp' }, { jobs: { driver: 'redis', concurrency: 3 } } as never);
      expect.unreachable('jobs.driver was accepted');
    } catch (error) {
      if (!isUltimateError(error)) return expect.unreachable('defineConfig threw its own error');
      expect(error.code).toBe('X_CONFIG_INVALID');
      expect(error.cause).toContain('jobs.driver was removed in 5.0.0');
      expect(error.fix).toContain(
        'export const runtime = { jobs: postgresJobDriver({ executor }) }',
      );
      expect(error.fix).toContain('apps/<app>/runtime.ts');
    }
  });
});

describe('notify retention', () => {
  // ABSENT IS THE DEFAULT and it is a decision, not a missing number: an inbox row is a message a
  // person has not read yet, so the framework picking a window silently is the whole failure this
  // key exists to avoid (axiom 8). A default of any duration here is a regression.
  test('both windows default to undefined — never swept', () => {
    const config = defineConfig({ name: 'app' });
    expect(config.notify.inboxReadRetentionMs).toBeUndefined();
    expect(config.notify.inboxUnreadRetentionMs).toBeUndefined();
  });

  test('one window set leaves the other undefined', () => {
    const config = defineConfig({ name: 'app', notify: { inboxReadRetentionMs: 60_000 } });
    expect(config.notify.inboxReadRetentionMs).toBe(60_000);
    expect(config.notify.inboxUnreadRetentionMs).toBeUndefined();
  });

  // Zero is refused rather than read as "immediately": a sweep at age 0 deletes every row the
  // instant it is written, which is an inbox that silently receives nothing.
  test('a window that is not a positive finite number is refused at boot', () => {
    for (const ms of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () => defineConfig({ name: 'app', notify: { inboxReadRetentionMs: ms } }),
        String(ms),
      ).toThrow(/inboxReadRetentionMs/);
    }
  });

  test('the refusal names the value it refused without pasting it back raw', () => {
    try {
      defineConfig({
        name: 'app',
        notify: { inboxUnreadRetentionMs: '30d' as unknown as number },
      });
      expect.unreachable('a string window is refused');
    } catch (error) {
      if (!isUltimateError(error)) return expect.unreachable('defineConfig threw its own error');
      expect(error.code).toBe('X_CONFIG_INVALID');
      expect(error.cause).toContain('inboxUnreadRetentionMs');
      // `describeValue`, not the value: this validator is the boundary an untyped JS config
      // crosses, so what arrives here is `unknown` however the interface types it.
      expect(error.cause).toContain('string');
      expect(error.cause).not.toContain('30d');
    }
  });

  // The screen is a LIST, so a third window added to `NotifyConfig` with no row in it is a window
  // an app can set to -1. This is the assertion that makes the omission red rather than silent.
  test('every window the interface declares is a window validate screens', () => {
    const config = defineConfig({ name: 'app' });
    const declared: string[] = [...INBOX_RETENTION_KEYS];
    expect(declared.sort()).toEqual(Object.keys(config.notify).sort());
  });
});

describe('jobs retention', () => {
  // Unlike the inbox, a finished job row is bookkeeping whose work is over, and a `mail.send`
  // input is personal data — so these DO default, to a window an incident review can still use.
  test('done rows default to 14 days, dead ones to 90 and published outbox rows to 7', () => {
    const config = defineConfig({ name: 'app' });
    expect(config.jobs.doneRetentionMs).toBe(14 * 86_400_000);
    expect(config.jobs.deadRetentionMs).toBe(90 * 86_400_000);
    expect(config.jobs.outboxRetentionMs).toBe(7 * 86_400_000);
  });

  test('each window is the app’s to set, and one set leaves the other at its default', () => {
    const config = defineConfig({ name: 'app', jobs: { doneRetentionMs: 86_400_000 } });
    expect(config.jobs.doneRetentionMs).toBe(86_400_000);
    expect(config.jobs.deadRetentionMs).toBe(90 * 86_400_000);
  });

  test('a window that is not a whole positive number of milliseconds is refused at boot', () => {
    for (const key of ['doneRetentionMs', 'deadRetentionMs', 'outboxRetentionMs'] as const) {
      for (const ms of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(
          () => defineConfig({ name: 'app', jobs: { [key]: ms } }),
          `${key} ${String(ms)}`,
        ).toThrow(new RegExp(key));
      }
    }
  });
});

describe('jobs.maxInFlight', () => {
  test('unset by default — no process cap — and the app’s to set', () => {
    expect(defineConfig({ name: 'app' }).jobs.maxInFlight).toBeUndefined();
    expect(defineConfig({ name: 'app', jobs: { maxInFlight: 10 } }).jobs.maxInFlight).toBe(10);
  });

  test('a cap that is not a whole number of at least 1 is refused at boot, naming the key', () => {
    for (const cap of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => defineConfig({ name: 'app', jobs: { maxInFlight: cap } }), String(cap)).toThrow(
        /jobs\.maxInFlight/,
      );
    }
  });
});

// `pwa.enabled` was a switch with no reader for the whole life of the framework (#362): four
// generated artifacts hung off it and none was ever produced, so an app could declare itself
// installable, serve every page, pass the gate and never be installable in any browser. Now that
// `packages/cli/src/pwa-artifacts.ts` reads it, the block has to be able to SAY what an install
// needs — and the boot is where a missing title has to surface, not `x build`.

/**
 * The validator IS the boundary an untyped `app.config.ts` crosses, so its one job is turning a
 * wrong value into `X_CONFIG_INVALID` naming the key. Each row below either crashed it with a
 * native `TypeError` — `null.length`, `Object.entries(null)`, `5.startsWith` — or walked through
 * it into a frozen config nothing downstream re-checks.
 */
describe('defineConfig · a mistyped value is X_CONFIG_INVALID naming its key, never a TypeError', () => {
  const refusal = (input: Record<string, unknown>): { code: string; cause: string } => {
    try {
      defineConfig({ name: 'myapp', ...input } as never);
    } catch (error) {
      if (isUltimateError(error)) return { code: error.code, cause: error.cause };
      return { code: `native ${String(error)}`, cause: '' };
    }
    return { code: 'accepted', cause: '' };
  };

  test.each([
    ['roles', { roles: null }],
    ['jobs', { jobs: null }],
    ['jobs.queues', { jobs: { queues: null } }],
    ['cache.tiers', { cache: { tiers: null } }],
    ['seo.robots.disallow', { seo: { robots: { disallow: [5] } } }],
    ['seo.robots.groups', { seo: { robots: { groups: [null] } } }],
    ['seo.robots', { seo: { robots: null } }],
    ['seo.sitemap.extra', { seo: { sitemap: { extra: [null] } } }],
    ['cache', { cache: 'redis' }],
    ['pwa', { pwa: null }],
    ['pwa.offline', { pwa: { offline: 7 } }],
  ])('%s of the wrong shape used to crash the validator', (key, input) => {
    const { code, cause } = refusal(input);
    expect(code).toBe('X_CONFIG_INVALID');
    expect(cause).toContain(key);
  });

  test.each([
    ['roles', { roles: ['websrv'] }],
    ['jobs.backoff', { jobs: { backoff: 'linear' } }],
    ['database.ssl', { database: { ssl: 'false' } }],
    ['database.rowSecurity', { database: { rowSecurity: 'true' } }],
    ['database.slowStatementMs', { database: { slowStatementMs: Number.NaN } }],
    ['database.slowStatementMs', { database: { slowStatementMs: -1 } }],
    ['database.slowStatementMs', { database: { slowStatementMs: '500' } }],
    ['realtime.enabled', { realtime: { enabled: 'false' } }],
    ['database.driver', { database: { driver: 'mysql' } }],
    ['theme', { theme: 'dark' }],
    ['theme.defaultMode', { theme: { defaultMode: 'blue' } }],
    ['auth.signInPath', { auth: { signInPath: 'login' } }],
    ['auth.verificationRetentionMs', { auth: { verificationRetentionMs: 0 } }],
    ['ai.mcp.expose', { ai: { mcp: { expose: 'no' } } }],
    ['cache.tiers', { cache: { tiers: [] } }],
    ['jobs.queues', { jobs: { queues: ['', 5] } }],
  ])('%s mistyped used to be accepted into a frozen config', (key, input) => {
    const { code, cause } = refusal(input);
    expect(code).toBe('X_CONFIG_INVALID');
    expect(cause).toContain(key);
  });

  test('a truthy STRING is not a boolean: "false" switched the thing on', () => {
    expect(refusal({ realtime: { enabled: 'false' } }).cause).toContain(
      'realtime.enabled must be true or false',
    );
  });

  test('every value the types allow is still accepted', () => {
    const config = defineConfig({
      name: 'myapp',
      roles: ['web', 'worker'],
      theme: { defaultMode: 'dark' },
      auth: { signInPath: '/sign-in' },
      database: { ssl: true },
      cache: { tiers: ['request-memo'] },
      jobs: { queues: ['mail', 'default'], backoff: 'fixed' },
      realtime: { enabled: false },
      ai: { mcp: { expose: false } },
      seo: { robots: { disallow: ['/panel'] }, sitemap: { extra: ['/verificar'] } },
    });
    expect(config.roles).toEqual(['web', 'worker']);
    expect(config.jobs.backoff).toBe('fixed');
    expect(config.realtime.enabled).toBe(false);
    expect(config.auth.signInPath).toBe('/sign-in');
  });

  test('an overlay cannot smuggle the wrong shape past the base either', () => {
    try {
      defineConfig({ name: 'myapp', jobs: { concurrency: 2 } }, { jobs: null } as never);
      expect.unreachable();
    } catch (error) {
      expect(isUltimateError(error) && error.code).toBe('X_CONFIG_INVALID');
      expect(isUltimateError(error) && error.cause).toContain('jobs must be an object');
    }
  });
});
