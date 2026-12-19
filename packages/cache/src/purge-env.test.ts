// Which CDN a boot purges against is decided exactly once, here. These tests are what keep the
// two failure modes out: a half-set pair reading as "no CDN" (an environment that ships believing
// it purges), and two credentials resolving to a winner (one edge left serving a stale page).

import { describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { isNoopPurgeDriver } from './cdn';
import { CDN_PURGE_ENV_KEYS, selectPurgeDriver } from './purge-env';

const FASTLY = { FASTLY_API_TOKEN: 'fastly-token', FASTLY_SERVICE_ID: 'svc_1' };
const CLOUDFLARE = { CLOUDFLARE_API_TOKEN: 'cf-token', CLOUDFLARE_ZONE_ID: 'zone_1' };

interface Refusal {
  readonly code?: string;
  readonly cause?: string;
  readonly meta?: Record<string, unknown>;
}

interface Warning {
  readonly message: string;
  readonly meta: Record<string, unknown> | undefined;
}

/** Every `warn` the logger saw while `run` ran — the module's one side effect. */
const captureWarnings = (run: () => unknown): Warning[] => {
  const seen: Warning[] = [];
  const warn = spyOn(logger, 'warn').mockImplementation((message, meta) => {
    seen.push({ message, meta });
  });
  try {
    run();
  } finally {
    warn.mockRestore();
  }
  return seen;
};

const refusal = (env: Record<string, string | undefined>): Refusal => {
  try {
    selectPurgeDriver(env);
  } catch (error) {
    return error as Refusal;
  }
  // `expect.unreachable`, never a bare `Error`: a selection that succeeded where the test expected
  // a refusal is the assertion, and a code-less throw would report a stack from in here instead.
  return expect.unreachable('expected selectPurgeDriver to refuse');
};

describe('CDN_PURGE_ENV_KEYS', () => {
  test('names the four keys this module reads, and nothing else', () => {
    expect([...CDN_PURGE_ENV_KEYS]).toEqual([
      'FASTLY_API_TOKEN',
      'FASTLY_SERVICE_ID',
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_ZONE_ID',
    ]);
  });
});

describe('selectPurgeDriver', () => {
  test('a complete Fastly pair selects fastly', () => {
    const selection = selectPurgeDriver(FASTLY);
    expect(selection.driver.name).toBe('fastly');
    expect(selection.detail).toBe('FASTLY_API_TOKEN');
  });

  test('a complete Cloudflare pair selects cloudflare', () => {
    const selection = selectPurgeDriver(CLOUDFLARE);
    expect(selection.driver.name).toBe('cloudflare');
    expect(selection.detail).toBe('CLOUDFLARE_API_TOKEN');
  });

  test('no credential purges nothing, and says what to set', () => {
    const selection = selectPurgeDriver({});
    expect(isNoopPurgeDriver(selection.driver)).toBe(true);
    expect(selection.detail).toContain('FASTLY_API_TOKEN');
    expect(selection.detail).toContain('CLOUDFLARE_API_TOKEN');
  });

  test('a blank credential is no credential, not an empty token', () => {
    expect(isNoopPurgeDriver(selectPurgeDriver({ FASTLY_API_TOKEN: '   ' }).driver)).toBe(true);
    expect(isNoopPurgeDriver(selectPurgeDriver({ CLOUDFLARE_ZONE_ID: '' }).driver)).toBe(true);
  });

  // A token alone is not a CDN claim: `CLOUDFLARE_API_TOKEN` is read by wrangler, terraform and
  // DNS tooling too, and refusing boot over it made one app rename a variable it never meant for us.
  // The id is what selects; a lone token purges nothing and says so once, as X_CACHE_PURGE_PARTIAL.
  test('a token without its id purges nothing and warns X_CACHE_PURGE_PARTIAL once', () => {
    const warnings = captureWarnings(() => {
      expect(
        isNoopPurgeDriver(selectPurgeDriver({ CLOUDFLARE_API_TOKEN: 'cf-token' }).driver),
      ).toBe(true);
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toBe('X_CACHE_PURGE_PARTIAL');
    expect(warnings[0]?.meta?.['code']).toBe('X_CACHE_PURGE_PARTIAL');
    expect(String(warnings[0]?.meta?.['cause'])).toContain('CLOUDFLARE_ZONE_ID');
    expect(String(warnings[0]?.meta?.['fix'])).toContain('CLOUDFLARE_ZONE_ID');
    expect(JSON.stringify(warnings[0]?.meta)).not.toContain('cf-token');
  });

  test('a lone Fastly token is not a claim either', () => {
    const warnings = captureWarnings(() => {
      expect(isNoopPurgeDriver(selectPurgeDriver({ FASTLY_API_TOKEN: 'f' }).driver)).toBe(true);
    });
    expect(warnings.map((w) => w.message)).toEqual(['X_CACHE_PURGE_PARTIAL']);
    expect(String(warnings[0]?.meta?.['cause'])).toContain('FASTLY_SERVICE_ID');
  });

  test("another tool's token beside a complete pair keeps the pair, and warns", () => {
    const warnings = captureWarnings(() => {
      const selection = selectPurgeDriver({ ...FASTLY, CLOUDFLARE_API_TOKEN: 'cf-token' });
      expect(selection.driver.name).toBe('fastly');
    });
    expect(warnings.map((w) => w.message)).toEqual(['X_CACHE_PURGE_PARTIAL']);
    // Setting CLOUDFLARE_ZONE_ID now would be the two-CDN refusal: the fix must not ask for it.
    expect(String(warnings[0]?.meta?.['fix'])).not.toContain('printf');
    expect(String(warnings[0]?.meta?.['fix'])).toContain('FASTLY_SERVICE_ID');
    expect(
      (warnings[0]?.meta?.['meta'] as Record<string, unknown> | undefined)?.['selectedBy'],
    ).toBe('FASTLY_SERVICE_ID');
  });

  test('a complete pair, or nothing at all, warns nothing', () => {
    expect(captureWarnings(() => selectPurgeDriver(CLOUDFLARE))).toEqual([]);
    expect(captureWarnings(() => selectPurgeDriver({}))).toEqual([]);
  });

  test('an id without its token refuses, naming the missing key', () => {
    const failure = refusal({ CLOUDFLARE_ZONE_ID: 'zone_1' });
    expect(failure.code).toBe('X_CONFIG_INVALID');
    expect(failure.cause).toContain('CLOUDFLARE_API_TOKEN');
  });

  test('two CDNs at once are refused rather than resolved to a winner', () => {
    const failure = refusal({ ...FASTLY, ...CLOUDFLARE });
    expect(failure.code).toBe('X_CONFIG_INVALID');
    expect(failure.cause).toContain('two CDNs');
  });

  test('two ids with no token at all are still two claims', () => {
    expect(refusal({ FASTLY_SERVICE_ID: 'svc_1', CLOUDFLARE_ZONE_ID: 'zone_1' }).cause).toContain(
      'two CDNs',
    );
  });

  test('a stray key from the other provider still refuses', () => {
    expect(refusal({ ...FASTLY, CLOUDFLARE_ZONE_ID: 'zone_1' }).code).toBe('X_CONFIG_INVALID');
  });

  // The diagnostic named a fixed token pair, so an operator who set only the two ids was sent to
  // look at two variables they had never set — a false diagnostic is worse than none.
  test('the refusal names the keys actually set, not a hardcoded token pair', () => {
    const failure = refusal({ FASTLY_SERVICE_ID: 'svc_1', CLOUDFLARE_ZONE_ID: 'zone_1' });

    expect(failure.meta?.['configured']).toEqual(['FASTLY_SERVICE_ID', 'CLOUDFLARE_ZONE_ID']);
    expect(failure.cause).toContain('FASTLY_SERVICE_ID');
    expect(failure.cause).toContain('CLOUDFLARE_ZONE_ID');
    expect(failure.cause).not.toContain('FASTLY_API_TOKEN');
    expect(failure.cause).not.toContain('CLOUDFLARE_API_TOKEN');
  });

  test('all four keys set reports all four, in the order this module reads them', () => {
    expect(refusal({ ...FASTLY, ...CLOUDFLARE }).meta?.['configured']).toEqual([
      ...CDN_PURGE_ENV_KEYS,
    ]);
  });

  // Every one of the four keys can hold a credential, and the refusal reaches a log.
  test('the refusal carries key names, never the values behind them', () => {
    const failure = refusal({ ...FASTLY, ...CLOUDFLARE });
    expect(failure.cause).not.toContain('fastly-token');
    expect(failure.cause).not.toContain('cf-token');
    expect(JSON.stringify(failure.meta)).not.toContain('fastly-token');
  });

  // The detail reaches a boot line and a log. `FASTLY_API_TOKEN` holds a credential.
  test('the detail carries the env key, never the value behind it', () => {
    expect(selectPurgeDriver(FASTLY).detail).not.toContain('fastly-token');
    expect(selectPurgeDriver(CLOUDFLARE).detail).not.toContain('cf-token');
  });
});
