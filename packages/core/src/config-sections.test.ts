// Single responsibility: how overlays merge per section (key by key, never section by section),
// the numeric domain every config count and window must sit in, and the `drain` section's default.

import { afterEach, describe, expect, test } from 'bun:test';
import { defineConfig } from './config';
import { WORKER_RETIRE_DEFAULT_MS } from './drain-deadline';
import { isUltimateError } from './errors';

const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (!isUltimateError(error)) return expect.unreachable('defineConfig threw its own error');
    expect(error.code).toBe('X_CONFIG_INVALID');
    return error.cause;
  }
  return expect.unreachable('expected X_CONFIG_INVALID, nothing was thrown');
};

describe('admin audit retention', () => {
  const keys = ['auditRetentionMs', 'humanAuditRetentionMs', 'machineAuditRetentionMs'] as const;

  test('all windows are unset by default and overlays merge per key', () => {
    const defaults = defineConfig({ name: 'app' });
    for (const key of keys) expect(defaults.admin?.[key]).toBeUndefined();
    expect(
      defineConfig(
        { name: 'app', admin: { auditRetentionMs: 100, machineAuditRetentionMs: 50 } },
        { admin: { humanAuditRetentionMs: 200 } },
        { admin: { machineAuditRetentionMs: 25 } },
      ).admin,
    ).toEqual({ auditRetentionMs: 100, humanAuditRetentionMs: 200, machineAuditRetentionMs: 25 });
  });

  test.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1h', null])(
    'refuses %p for each window, naming the key',
    (value) => {
      for (const key of keys) {
        expect(
          refusal(() => defineConfig({ name: 'app', admin: { [key]: value as number } })),
        ).toContain(`admin.${key}`);
      }
    },
  );

  test('refuses malformed sections and misspelled keys', () => {
    const config = (admin: unknown) =>
      defineConfig({ name: 'app', admin } as Parameters<typeof defineConfig>[0]);
    expect(refusal(() => config([]))).toContain('admin');
    expect(refusal(() => config({ auditRetentionMS: 1 }))).toContain('admin.auditRetentionMS');
  });
});

describe('overlays merge key by key', () => {
  test('an overlay patching one jobs key keeps the base config’s other jobs keys', () => {
    // `Object.assign` over the whole input replaced the section: `{ jobs: { maxAttempts: 9 } }`
    // reset the base's `queues` and `concurrency` to the framework defaults.
    const config = defineConfig(
      { name: 'app', jobs: { queues: ['mail', 'billing'], concurrency: 3 } },
      { jobs: { maxAttempts: 9 } },
    );
    expect(config.jobs.queues).toEqual(['mail', 'billing']);
    expect(config.jobs.concurrency).toBe(3);
    expect(config.jobs.maxAttempts).toBe(9);
  });

  test('an overlay section set to undefined changes nothing', () => {
    const config = defineConfig(
      { name: 'app', realtime: { enabled: true, maxSocketsPerActor: 4 } },
      { realtime: undefined, roles: undefined },
    );
    expect(config.realtime).toEqual({
      enabled: true,
      maxSocketsPerActor: 4,
      maxSubscriptionsPerActor: undefined,
    });
    expect(config.roles).toEqual(['web', 'sync', 'worker', 'scheduler', 'migrate', 'replicator']);
  });

  test('nested sections merge per layer too: pwa.offline and ai.mcp', () => {
    const config = defineConfig(
      { name: 'app', pwa: { offline: { fallback: '/offline' } }, ai: { mcp: { expose: false } } },
      { pwa: { offline: { neverCache: ['/api'] } }, ai: {} },
    );
    expect(config.pwa.offline.fallback).toBe('/offline');
    expect(config.pwa.offline.neverCache).toEqual(['/api']);
    // An overlay's empty `ai` says nothing, so the base's `expose: false` survives it.
    expect(config.ai.mcp).toEqual({ expose: false });
  });

  test('later layers still win, and an overlay may not rename the app', () => {
    const config = defineConfig(
      { name: 'app', jobs: { concurrency: 2 } },
      { jobs: { concurrency: 4 }, name: 'renamed' },
      { jobs: { concurrency: 6 } },
    );
    expect(config.jobs.concurrency).toBe(6);
    expect(config.name).toBe('app');
  });
});

describe('every numeric key is screened', () => {
  const cases: readonly [string, Record<string, unknown>, unknown][] = [
    ['jobs.concurrency', { jobs: { concurrency: Number.NaN } }, Number.NaN],
    ['jobs.concurrency', { jobs: { concurrency: 2.5 } }, 2.5],
    ['jobs.concurrency', { jobs: { concurrency: Number.POSITIVE_INFINITY } }, 'Infinity'],
    ['jobs.concurrency', { jobs: { concurrency: 0 } }, 0],
    ['jobs.maxAttempts', { jobs: { maxAttempts: -3 } }, -3],
    ['jobs.maxAttempts', { jobs: { maxAttempts: 0 } }, 0],
    ['jobs.visibilityTimeoutMs', { jobs: { visibilityTimeoutMs: Number.NaN } }, Number.NaN],
    ['jobs.visibilityTimeoutMs', { jobs: { visibilityTimeoutMs: 0 } }, 0],
    // 0 passed here and crashed the boot: the cache rungs refuse a lease of no length.
    ['cache.defaultTtlMs', { cache: { defaultTtlMs: 0 } }, 0],
    ['cache.defaultTtlMs', { cache: { defaultTtlMs: -1 } }, -1],
    ['cache.defaultTtlMs', { cache: { defaultTtlMs: 1.5 } }, 1.5],
    ['cache.defaultTtlMs', { cache: { defaultTtlMs: '60s' } }, '60s'],
  ];
  test.each(cases)('%s refuses %p', (key, patch) => {
    const cause = refusal(() => defineConfig({ name: 'app', ...patch }));
    expect(cause).toContain(key);
  });

  test('the defaults, and the edges of each domain, are accepted', () => {
    expect(() =>
      defineConfig({
        name: 'app',
        jobs: { concurrency: 1, maxAttempts: 1, visibilityTimeoutMs: 1 },
        cache: { defaultTtlMs: 1 },
      }),
    ).not.toThrow();
  });
});

describe('drain.readinessGraceMs', () => {
  const saved = { ULTIMATE_ENV: process.env['ULTIMATE_ENV'], NODE_ENV: process.env['NODE_ENV'] };
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test('no environment at all yields the production grace, 5000', () => {
    delete process.env['ULTIMATE_ENV'];
    delete process.env['NODE_ENV'];
    expect(defineConfig({ name: 'app' }).drain.readinessGraceMs).toBe(5000);
  });

  test('a local environment yields no grace', () => {
    delete process.env['ULTIMATE_ENV'];
    process.env['NODE_ENV'] = 'development';
    expect(defineConfig({ name: 'app' }).drain.readinessGraceMs).toBe(0);
  });

  test('0 is accepted — no grace — and an explicit value wins over the default', () => {
    expect(
      defineConfig({ name: 'app', drain: { readinessGraceMs: 0 } }).drain.readinessGraceMs,
    ).toBe(0);
    expect(
      defineConfig({ name: 'app', drain: { readinessGraceMs: 12_000 } }).drain.readinessGraceMs,
    ).toBe(12_000);
  });

  test.each([Number.NaN, -1, 1.5, 60_001])('%p is refused, naming the key', (value) => {
    const cause = refusal(() => defineConfig({ name: 'app', drain: { readinessGraceMs: value } }));
    expect(cause).toContain('drain.readinessGraceMs');
  });
});

describe('drain.workerDeadlineMs', () => {
  test('unset by default: the worker drains on drain.deadlineMs like every role', () => {
    expect(defineConfig({ name: 'app' }).drain.workerDeadlineMs).toBeUndefined();
  });

  test('a worker budget past the hour drain.deadlineMs is capped at, up to a day', () => {
    const config = defineConfig({ name: 'app', drain: { workerDeadlineMs: 7_500_000 } });
    expect(config.drain.workerDeadlineMs).toBe(7_500_000);
    expect(config.drain.deadlineMs).toBe(25_000);
    expect(
      defineConfig({ name: 'app', drain: { workerDeadlineMs: 86_400_000 } }).drain.workerDeadlineMs,
    ).toBe(86_400_000);
  });

  test.each([Number.NaN, 0, -1, 1.5, 86_400_001, '2h'])(
    '%p is refused, naming the key',
    (value) => {
      const cause = refusal(() =>
        defineConfig({ name: 'app', drain: { workerDeadlineMs: value as number } }),
      );
      expect(cause).toContain('drain.workerDeadlineMs');
    },
  );
});

describe('drain.workerRetireMs', () => {
  test('on by default, an hour: a deploy waits out a held job', () => {
    expect(defineConfig({ name: 'app' }).drain.workerRetireMs).toBe(WORKER_RETIRE_DEFAULT_MS);
    expect(WORKER_RETIRE_DEFAULT_MS).toBe(3_600_000);
  });

  test('0 turns it off, and a day is the most it may be', () => {
    const at = (workerRetireMs: number): number =>
      defineConfig({ name: 'app', drain: { workerRetireMs } }).drain.workerRetireMs;
    expect(at(0)).toBe(0);
    expect(at(86_400_000)).toBe(86_400_000);
  });

  test.each([Number.NaN, -1, 1.5, 86_400_001, '2h'])('%p is refused, naming the key', (value) => {
    const cause = refusal(() =>
      defineConfig({ name: 'app', drain: { workerRetireMs: value as number } }),
    );
    expect(cause).toContain('drain.workerRetireMs');
  });
});

describe('drain.deadlineMs', () => {
  test('defaults to the 25 s budget the lifecycle has always drained in', () => {
    expect(defineConfig({ name: 'app' }).drain.deadlineMs).toBe(25_000);
  });

  test('an explicit budget wins, and an overlay sets it without resetting the grace', () => {
    const config = defineConfig(
      { name: 'app', drain: { readinessGraceMs: 3_000 } },
      { drain: { deadlineMs: 120_000 } },
    );
    expect(config.drain.deadlineMs).toBe(120_000);
    expect(config.drain.readinessGraceMs).toBe(3_000);
  });

  test.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5, 3_600_001, '25s'])(
    '%p is refused, naming the key',
    (value) => {
      const cause = refusal(() =>
        defineConfig({ name: 'app', drain: { deadlineMs: value as number } }),
      );
      expect(cause).toContain('drain.deadlineMs');
    },
  );
});

describe('pwa switches and manifest lists are read by type, never by truthiness', () => {
  const installable = {
    enabled: true,
    name: 'App',
    offline: { fallback: '/offline' },
    colors: {
      light: { themeColor: '#111111', backgroundColor: '#ffffff' },
      dark: { themeColor: '#111111', backgroundColor: '#000000' },
    },
  };
  // An untyped `app.config.ts` is the boundary: these values arrive as `unknown` in practice.
  const config = (input: Record<string, unknown>) =>
    defineConfig({ name: 'app', ...input } as Parameters<typeof defineConfig>[0]);

  test("pwa.enabled 'false' is X_CONFIG_INVALID, never on", () => {
    expect(refusal(() => config({ pwa: { ...installable, enabled: 'false' } }))).toContain(
      'pwa.enabled must be true or false',
    );
    for (const key of ['backgroundSync', 'push'] as const) {
      expect(refusal(() => config({ pwa: { ...installable, [key]: 'false' } }))).toContain(
        `pwa.${key} must be true or false`,
      );
    }
  });

  test('site.favicon and pwa.shortcuts of the wrong kind are X_CONFIG_INVALID, never a TypeError', () => {
    for (const favicon of [42, null, [], {}]) {
      expect(refusal(() => config({ site: { favicon } }))).toContain('site.favicon');
    }
    expect(refusal(() => config({ pwa: { ...installable, shortcuts: 'x' } }))).toContain(
      'pwa.shortcuts must be a list',
    );
    expect(refusal(() => config({ pwa: { ...installable, screenshots: {} } }))).toContain(
      'pwa.screenshots must be a list',
    );
    expect(refusal(() => config({ pwa: { ...installable, categories: 42 } }))).toContain(
      'pwa.categories must be a list of strings',
    );
    const offline = { fallback: '/offline', neverCache: [42, null] };
    expect(refusal(() => config({ pwa: { ...installable, offline } }))).toContain(
      'pwa.offline.neverCache must list path strings',
    );
    // The well-formed block still passes.
    expect(config({ pwa: installable }).pwa.enabled).toBe(true);
  });
});
