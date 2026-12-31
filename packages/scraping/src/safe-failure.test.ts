// A run's error is its log line, its dead-letter row and what `x jobs show` prints. A refusal quotes
// the address it refused, so a declared key in a query string was in all three.

import { afterEach, describe, expect, test } from 'bun:test';
import { ctxOf, revealSecret, UltimateError } from '@ultimat3/core';
import type { JobRunArgs, StepApi } from '@ultimat3/jobs';
import { StepSuspension } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { memoryStorageDriver } from '@ultimat3/storage';
import { fakeBrowser } from './driver-fake';
import { httpFailed } from './error-throws';
import { isRetryableScrapeError } from './errors';
import { safeFailure } from './safe-failure';
import type { ScrapeDefinition, ScrapeRunArgs } from './scrape';
import { runScrape } from './scrape-run';
import { secretBag } from './secrets';
import { storageSessionStore } from './session-state';

const NAME = 'SCRAPE_SAFE_FAILURE_KEY';
const VALUE = 'hunter2/with space';

/** Everything of an error somebody prints, causes included. */
const printed = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  const { meta, fix, sourceError } = error as Partial<UltimateError>;
  const inner = [error.cause, sourceError].filter((next) => next instanceof Error).map(printed);
  return [error.message, error.stack, error.cause, fix, JSON.stringify(meta), ...inner].join('\n');
};

/** Every text a reader can get out of `value`: any field, its own or its class's, and its JSON. */
const everything = (value: unknown, seen = new Set<unknown>()): string => {
  if (typeof value !== 'object' || value === null) return String(value);
  if (seen.has(value)) return '';
  seen.add(value);
  const keys = new Set<string | symbol>(Reflect.ownKeys(value));
  for (let proto = Object.getPrototypeOf(value); proto !== null; ) {
    for (const key of Reflect.ownKeys(proto)) if (key !== '__proto__') keys.add(key);
    proto = Object.getPrototypeOf(proto);
  }
  const fields = [...keys].flatMap((key) => [key, Reflect.get(value, key)]);
  return [JSON.stringify(value), ...fields.map((each) => everything(each, seen))].join('\n');
};

describe('unit · the error a run ends with carries no secret', () => {
  afterEach(() => {
    delete process.env[NAME];
  });

  type Body = (run: ScrapeRunArgs<unknown> & { readonly key: string }) => Promise<unknown>;
  const failing = async (
    body: Body,
    recover?: (failure: unknown) => void,
    over: Partial<ScrapeDefinition<unknown, unknown>> = {},
  ): Promise<unknown> => {
    process.env[NAME] = VALUE;
    const args: JobRunArgs<unknown> = {
      input: {},
      step: {} as StepApi,
      ctx: ctxOf({}),
      attempt: 1,
      finalAttempt: false,
      progress: () => undefined,
      jobId: 'job-1',
      runId: 'run-1',
    };
    return await runScrape(
      {
        name: 'orders',
        input: t.object({}),
        extract: t.object({}),
        idempotencyKey: () => 'orders',
        tenant: 'none',
        allowHosts: ['shop.test'],
        robots: { ignore: 'nothing is fetched' },
        secrets: [NAME],
        driver: fakeBrowser([{ url: 'https://shop.test/', html: '<p>hi</p>' }]),
        ...(recover === undefined
          ? {}
          : {
              recover: ({ failure }: { readonly failure: unknown }) => {
                recover(failure);
                return Promise.resolve(false);
              },
            }),
        run: async (run) => {
          await body({ ...run, key: encodeURIComponent(revealSecret(run.secrets.get(NAME))) });
          return [];
        },
        ...over,
      },
      args,
    ).then(
      () => expect.unreachable('the run answered'),
      (thrown: unknown) => thrown,
    );
  };

  test.each<[string, string, Body]>([
    [
      'a refused host',
      'X_SCRAPE_HOST_BLOCKED',
      ({ page, key }) => page.goto(`https://other.test/in?key=${key}`),
    ],
    [
      'a refused host, the key put in the address as it is',
      'X_SCRAPE_HOST_BLOCKED',
      ({ page, secrets }) =>
        page.goto(`https://other.test/in?key=${revealSecret(secrets.get(NAME))}`),
    ],
    [
      'an unrecorded request',
      'X_SCRAPE_FIXTURE_MISSING',
      ({ http, key }) => http.request(`https://shop.test/api?key=${key}`),
    ],
  ])('%s, whose address held it', async (_what, code, body) => {
    const thrown = await failing(body);
    expect(thrown).toBeUltimateError(code);
    expect(printed(thrown)).toContain('?key=[redacted]');
    expect(printed(thrown)).not.toContain('hunter2');
  });

  test('an error of the body, and the one it was caused by', async () => {
    const thrown = await failing(({ secrets }) => {
      const cause = new RangeError(`login ${revealSecret(secrets.get(NAME))} refused`);
      return Promise.reject(new TypeError(`no session: ${cause.message}`, { cause }));
    });
    expect(thrown).toMatchObject({
      name: 'TypeError',
      message: 'no session: login [redacted] refused',
      cause: 'RangeError: login [redacted] refused',
    });
    expect(printed(thrown)).not.toContain('hunter2');
  });

  test.each<[string, Partial<ScrapeDefinition<unknown, unknown>>]>([
    [
      'the browser opens',
      {
        driver: {
          name: 'fake',
          open: () => Promise.reject(new TypeError(`no browser at ws://x/?token=${VALUE}`)),
        },
      },
    ],
    [
      'the run signs in',
      {
        auth: {
          store: storageSessionStore(() => memoryStorageDriver({ signingSecret: 's' })),
          login: () => Promise.reject(new TypeError(`the site refused ${VALUE}`)),
          reuse: false,
        },
      },
    ],
  ])('one thrown while %s, before the body', async (_when, over) => {
    const thrown = await failing(() => Promise.resolve(), undefined, over);
    expect(thrown).toMatchObject({ name: 'TypeError' });
    expect(printed(thrown)).toContain('[redacted]');
    expect(printed(thrown)).not.toContain('hunter2');
  });

  test('a recover hook is handed the safe one: it may send it to a model', async () => {
    const seen: string[] = [];
    await failing(
      ({ page, key }) => page.goto(`https://other.test/in?key=${key}`),
      (failure) => seen.push(printed(failure)),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain('hunter2');
  });

  const coded = (secret: string, meta: Record<string, unknown> = {}) =>
    new UltimateError({ code: 'X_SCRAPE_TIMEOUT', cause: `no ${secret}`, fix: 'wait', meta });

  test.each<[string, (secret: string) => object]>([
    ['its message, on a frozen error', (secret) => Object.freeze(new TypeError(`no ${secret}`))],
    ['a field of its own', (secret) => Object.assign(coded(secret), { body: secret })],
    [
      'a field of its class',
      (secret) => {
        class Refused extends TypeError {}
        Object.assign(Refused.prototype, { said: secret });
        return new Refused(`no ${secret}`);
      },
    ],
    ['its `toJSON`', (secret) => Object.assign(coded(secret), { toJSON: () => ({ secret }) })],
    [
      'a getter that says it the second time only',
      (secret) => {
        let asked = 0;
        const get = (): string => (asked++ === 0 ? `no ${secret}` : secret);
        return Object.defineProperty(new TypeError('refused'), 'message', { get });
      },
    ],
    [
      'a cycle',
      (secret) => {
        const error = new TypeError(`no ${secret}`);
        error.cause = { error };
        return error;
      },
    ],
    ['a plain object', (secret) => ({ message: `no ${secret}`, deep: [{ secret }] })],
    ['a code of the site`s own', (secret) => Object.assign(coded(secret), { code: secret })],
    [
      'its meta, however deep, and the name of a field there',
      (secret) =>
        coded(secret, { asked: [{ url: new URL(`https://a.test/${secret}`) }], [secret]: 1 }),
    ],
    [
      'a meta that cannot be read',
      (secret) =>
        Object.defineProperty(coded(secret), 'meta', {
          get: () => expect.unreachable(secret),
        }),
    ],
  ])('nor when it is in %s', (_what, thrownOf) => {
    process.env[NAME] = VALUE;
    const raw = thrownOf(VALUE);
    const safe = safeFailure(raw, secretBag([NAME]));
    expect(everything(safe)).toContain('no [redacted]');
    expect(everything(safe)).not.toContain('hunter2');
    expect(safe).not.toBe(raw);
  });

  test('a time in meta that is the secret goes as well', () => {
    const at = '2026-12-31T00:00:00.000Z';
    const safe = safeFailure(
      coded('', { at: new Date(at) }),
      secretBag(['AT'], () => at),
    );
    expect(safe).toMatchObject({ meta: { at: '[redacted]' } });
  });

  test('a code this process knows stays, whatever secret it spells; any other text goes', () => {
    const bag = secretBag(['A', 'B'], (name) => (name === 'A' ? 'TIMEOUT' : 'X_LIVE_KEY_1'));
    const codeOf = (value: object) => (safeFailure(value, bag) as { code: unknown }).code;
    for (const code of ['X_SCRAPE_TIMEOUT', 'TIMEOUT', 'X_LIVE_KEY_1']) {
      const expected = code === 'X_SCRAPE_TIMEOUT' ? code : '[redacted]';
      expect(codeOf(Object.assign(new TypeError('x'), { code }))).toBe(expected);
      expect(codeOf({ code })).toBe(expected);
    }
  });

  test('a number that is a secret goes, one that holds its digits stays', () => {
    const pin = secretBag(['A'], () => '482913');
    expect(safeFailure(coded('', { pin: 482_913, waitedMs: 14_829_130 }), pin)).toMatchObject({
      meta: { pin: '[redacted]', waitedMs: 14_829_130 },
    });
  });

  test('a framework error says what it said: its class, its decision to retry and its meta', () => {
    const secrets = secretBag(['A', 'B'], (name) => (name === 'A' ? VALUE : 'retryable'));
    const ours = httpFailed('https://shop.test/', 503, 'busy');
    expect(isRetryableScrapeError(safeFailure(ours, secrets))).toBe(true);
    const limited = new UltimateError({
      code: 'X_SHOP_BUSY',
      cause: 'full',
      fix: 'wait',
      callerFix: 'call later',
      docs: 'docs://busy',
      retry: 'retry-after',
      remoteTitle: 'the shop is full',
      meta: { retryAfterSeconds: 30, tried: ['a', { times: 2 }] },
    });
    for (const error of [ours, limited]) {
      const safe = safeFailure(error, secrets) as UltimateError;
      expect(safe.toJSON()).toEqual(error.toJSON());
      expect(safe.constructor).toBe(error.constructor);
    }
  });

  test('a step that suspends the run is handed on as it is: the job parks the run by it', () => {
    const suspension = new StepSuspension({ step: 'wait', resumeAt: 1, reason: 'sleep' });
    expect(
      safeFailure(
        suspension,
        secretBag(['A'], () => VALUE),
      ),
    ).toBe(suspension);
  });

  test('a run with nothing to redact hands on the very error, with what it carries', () => {
    const error = Object.freeze(Object.assign(new TypeError('x'), { response: new Response('') }));
    expect(safeFailure(error, secretBag([]))).toBe(error);
  });
});
