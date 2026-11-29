// A cache error is worth exactly what its instruction is worth: the code an agent branches on
// and the command it can run next. Both are prose the compiler cannot check, so they rot unless
// something asserts them — these tests are that something.

import { afterAll, describe, expect, test } from 'bun:test';
import {
  describeErrorCode,
  errorCodeSnapshot,
  errorDocsUrl,
  hasErrorCode,
  registerErrorCodes,
  resetErrorCodes,
} from '@ultimat3/core';
import {
  CACHE_ERROR_CODES,
  CACHE_ERROR_TITLES,
  CACHE_OWNED_ERROR_CODES,
  CacheDriverUnavailableError,
  CacheJitterInvalidError,
  CachePurgeFailedError,
  CacheTagUnknownError,
  CacheTooLargeError,
} from './errors';

// The registry is process-global and every package fills it once, at import time. The collision
// test below resets it, so the snapshot taken here is what hands every other package its titles
// back — without it this file would strip them for the rest of the run.
const restoreRegistry = errorCodeSnapshot();

afterAll(restoreRegistry);

/** Widened once: `toContain` compares against a thrown `error.code`, which is a plain string. */
const EVERY_CODE: readonly string[] = CACHE_ERROR_CODES;

/** The exact declarations `errors.ts` registers at import, rebuilt. */
const cacheDeclarations = (): Record<string, { title: string }> =>
  Object.fromEntries(Object.entries(CACHE_ERROR_TITLES).map(([code, title]) => [code, { title }]));

describe('CACHE_ERROR_CODES', () => {
  test('every code is distinct', () => {
    expect(new Set(CACHE_ERROR_CODES).size).toBe(CACHE_ERROR_CODES.length);
  });

  // Cache borrows nothing: it owns every code it throws, because both remote purge drivers are
  // implemented. A `CACHE_BORROWED_ERROR_CODES` reappearing here means a stub came back with it.
  test('every code cache throws is a code cache owns', () => {
    expect([...CACHE_ERROR_CODES].sort()).toEqual([...CACHE_OWNED_ERROR_CODES].sort());
  });
});

describe('CacheDriverUnavailableError', () => {
  test('embeds driver and cause, keeps the given fix, and uses a registered code', () => {
    const err = new CacheDriverUnavailableError({
      driver: 'redis',
      cause: 'ECONNREFUSED',
      fix: 'start redis or set CACHE_REDIS_URL',
    });

    expect(err.code).toBe('X_CACHE_DRIVER_UNAVAILABLE');
    expect(err.cause).toContain('redis');
    expect(err.cause).toContain('ECONNREFUSED');
    expect(err.fix).toBe('start redis or set CACHE_REDIS_URL');
    expect(err.docs).toBe(errorDocsUrl(err.code));
    expect(EVERY_CODE).toContain(err.code);
  });
});

describe('CacheTagUnknownError', () => {
  test('reports "known: none" when nothing is declared', () => {
    const err = new CacheTagUnknownError({ tag: 'pots', known: [] });

    expect(err.code).toBe('X_CACHE_TAG_UNKNOWN');
    expect(err.cause).toContain('"pots"');
    expect(err.cause).toContain('declared: none');
    expect(EVERY_CODE).toContain(err.code);
  });

  test('joins declared tags with ", " when some are known', () => {
    const err = new CacheTagUnknownError({ tag: 'pots', known: ['post', 'user'] });

    expect(err.cause).toContain('declared: post, user');
  });

  test('the fix is the declaration to paste, under the name declareTags takes', () => {
    const collection = new CacheTagUnknownError({ tag: 'pots', known: ['post'] });
    const row = new CacheTagUnknownError({ tag: 'pots:42', known: ['post'] });

    expect(collection.fix).toStartWith('declareTags(["pots"])');
    expect(collection.fix).toContain('CacheTagRegistry');
    expect(row.fix).toStartWith('declareTags(["pots"])');
    expect(collection.fix).not.toContain('x manifest');
  });

  test('a tag carrying a quote still renders a call that parses', () => {
    const err = new CacheTagUnknownError({ tag: 'po"ts', known: [] });

    expect(err.fix).toStartWith('declareTags(["po\\"ts"])');
  });
});

describe('CacheTooLargeError', () => {
  test('embeds key, bytes, tier and maxBytes', () => {
    const err = new CacheTooLargeError({
      key: 'post:1',
      bytes: 5_000,
      tier: 'lru',
      maxBytes: 1_000,
    });

    expect(err.code).toBe('X_CACHE_TOO_LARGE');
    expect(err.cause).toContain('post:1');
    expect(err.cause).toContain('5000');
    expect(err.cause).toContain('lru');
    expect(err.cause).toContain('1000');
    expect(EVERY_CODE).toContain(err.code);
  });

  test('the fix is the runtime.ts rung that holds the cap — app.config.ts has no such key', () => {
    // `cache.lru.maxBytes` is not a config field (wiki/Configuration.md): a fix naming it sent the
    // reader to write a key the boot refuses with X_CONFIG_INVALID.
    const lru = new CacheTooLargeError({ key: 'k', bytes: 5_000, tier: 'lru', maxBytes: 1_000 });
    const redis = new CacheTooLargeError({
      key: 'k',
      bytes: 5_000,
      tier: 'redis',
      maxBytes: 1_000,
    });

    expect(lru.fix).toStartWith('cacheTiers: [lruTier({ maxBytes: 5000 })]');
    expect(redis.fix).toStartWith('cacheTiers: [redisTier({ maxValueBytes: 5000 })]');
    for (const err of [lru, redis]) expect(err.fix).toContain('apps/web/runtime.ts');
    for (const err of [lru, redis]) expect(err.fix).not.toContain('app.config.ts');
  });
});

describe('CacheJitterInvalidError', () => {
  test('names the tier, the fraction, and a fix that edits the field it read', () => {
    const err = new CacheJitterInvalidError({ tier: 'redis', jitterFraction: 1.5 });

    expect(err.code).toBe('X_CACHE_JITTER_INVALID');
    expect(err.cause).toContain('redis');
    expect(err.cause).toContain('1.5');
    // The option of the factory that read it — `cache.redis.jitterFraction` is no config key.
    expect(err.fix).toStartWith('{ jitterFraction: 0.05 }');
    expect(err.fix).toContain('cacheTiers: [redisTier({ jitterFraction: 0.05 })]');
    expect(err.fix).toContain('apps/web/runtime.ts');
    expect(err.fix).not.toContain('lruTier');
    expect(err.meta).toEqual({ tier: 'redis', jitterFraction: 1.5 });
    expect(EVERY_CODE).toContain(err.code);
  });
});

describe('a tier name that is also an Object.prototype member', () => {
  test('is named as written, never replaced by the inherited function', () => {
    const err = new CacheJitterInvalidError({ tier: 'constructor', jitterFraction: 2 });
    expect(err.fix).toContain('in constructor(...)');
    expect(err.fix).not.toContain('[native code]');
  });
});

describe('CachePurgeFailedError', () => {
  test('names the driver, the status and the detail, and carries the given fix', () => {
    const err = new CachePurgeFailedError({
      driver: 'fastly',
      detail: 'Provided credentials are missing or invalid',
      status: 401,
      retryable: false,
      fix: 'set FASTLY_API_TOKEN in .env.production',
    });

    expect(err.code).toBe('X_CACHE_PURGE_FAILED');
    expect(err.cause).toContain('fastly');
    expect(err.cause).toContain('HTTP 401');
    expect(err.cause).toContain('Provided credentials are missing or invalid');
    expect(err.fix).toBe('set FASTLY_API_TOKEN in .env.production');
    expect(err.docs).toBe(errorDocsUrl(err.code));
    expect(EVERY_CODE).toContain(err.code);
  });

  // The fan-out catches this error and reports it; `retryable` is the only thing that tells a
  // caller whether the identical purge is worth sending again, so it must survive on `meta`.
  test('meta carries the retry verdict a caller branches on', () => {
    const err = new CachePurgeFailedError({
      driver: 'cloudflare',
      detail: 'rate limited',
      status: 429,
      retryable: true,
      fix: 'bust fewer tags per write',
    });

    expect(err.meta).toEqual({ driver: 'cloudflare', retryable: true, status: 429 });
  });

  // `errorRetry()` is the one question a retry loop asks, and it read `terminal` for a purge that
  // provably lands — `meta.retryable: true` beside `retry: 'terminal'` is one error contradicting
  // itself on the wire. Per-instance, because the same code covers a 401 and a 429.
  test('retry agrees with meta.retryable, on the instance and in toJSON', () => {
    const retryable = new CachePurgeFailedError({
      driver: 'cloudflare',
      detail: 'rate limited',
      status: 429,
      retryable: true,
      fix: 'bust fewer tags per write',
    });
    const terminal = new CachePurgeFailedError({
      driver: 'fastly',
      detail: 'Provided credentials are missing or invalid',
      status: 401,
      retryable: false,
      fix: 'set FASTLY_API_TOKEN in .env.production',
    });

    expect(retryable.retry).toBe('retryable');
    expect(terminal.retry).toBe('terminal');
    expect(retryable.toJSON().retry).toBe('retryable');
    expect(terminal.toJSON().retry).toBe('terminal');
  });

  test('a failure with no status omits it rather than inventing one', () => {
    const err = new CachePurgeFailedError({
      driver: 'fastly',
      detail: 'connection refused',
      retryable: true,
      fix: 'curl -sS -m 5 -o /dev/null https://api.fastly.com',
    });

    expect(err.cause).not.toContain('HTTP');
    expect(err.meta).toEqual({ driver: 'fastly', retryable: true });
  });
});

describe('CACHE_ERROR_TITLES', () => {
  test('titles exactly the codes cache owns — a borrowed code carries no title here', () => {
    expect(Object.keys(CACHE_ERROR_TITLES).sort()).toEqual([...CACHE_OWNED_ERROR_CODES].sort());
  });
});

describe('registration', () => {
  test('every declared code is registered in the framework-wide registry', () => {
    for (const code of CACHE_ERROR_CODES) {
      expect(hasErrorCode(code)).toBe(true);
    }
  });

  test('describeErrorCode renders the title this package declared', () => {
    for (const code of CACHE_OWNED_ERROR_CODES) {
      expect(describeErrorCode(code).title).toBe(CACHE_ERROR_TITLES[code]);
    }
  });

  // The stub this package used to ship: `X_NOT_IMPLEMENTED` was cache's only borrowed code, and
  // the CDN purge drivers were its only throw site. Both remote drivers are real now, so cache
  // must not be reachable through that code at all — a title here again means a stub came back.
  test('cache no longer throws X_NOT_IMPLEMENTED for anything', () => {
    expect(EVERY_CODE).not.toContain('X_NOT_IMPLEMENTED');
    for (const code of CACHE_ERROR_CODES) expect(code.startsWith('X_CACHE_')).toBe(true);
  });

  // The regression this file exists for. Behind a `hasErrorCode()` guard, a foreign package that
  // claimed a cache-OWNED code first kept its own title and nothing failed — so what a code meant
  // came down to import order. Registering unconditionally is what makes that collision loud.
  test('a foreign claim on a cache-owned code throws instead of silently keeping its title', () => {
    const restore = errorCodeSnapshot();
    try {
      resetErrorCodes();
      registerErrorCodes({ X_CACHE_TAG_UNKNOWN: { title: 'another package got here first' } });

      expect(() => {
        registerErrorCodes(cacheDeclarations());
      }).toThrow(/X_ERROR_CODE_DUPLICATE/);

      // The foreign title is still what the registry holds: the throw is the only thing between
      // a collision and two packages shipping two meanings for one code.
      expect(describeErrorCode('X_CACHE_TAG_UNKNOWN').title).toBe('another package got here first');
    } finally {
      restore();
    }
  });

  test('the registration cache does at import is itself rejected a second time', () => {
    expect(() => {
      registerErrorCodes(cacheDeclarations());
    }).toThrow(/X_ERROR_CODE_DUPLICATE/);
    expect(describeErrorCode('X_CACHE_TAG_UNKNOWN').title).toBe(
      CACHE_ERROR_TITLES.X_CACHE_TAG_UNKNOWN,
    );
  });
});

describe('docs', () => {
  test('every code resolves to its canonical docs page', () => {
    for (const code of CACHE_ERROR_CODES) {
      expect(describeErrorCode(code).docs).toBe(errorDocsUrl(code));
    }
  });
});
