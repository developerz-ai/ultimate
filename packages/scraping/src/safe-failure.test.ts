// A run's error is its log line, its dead-letter row and what `x jobs show` prints. A refusal quotes
// the address it refused, so a declared key in a query string was in all three.

import { afterEach, describe, expect, test } from 'bun:test';
import { ctxOf, revealSecret, UltimateError } from '@ultimat3/core';
import type { JobRunArgs, StepApi } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { memoryStorageDriver } from '@ultimat3/storage';
import { fakeBrowser } from './driver-fake';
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

/** Every text reachable from `value`, hidden fields, map keys, headers and bytes included. */
const everything = (value: unknown, seen = new Set<unknown>()): string => {
  if (typeof value !== 'object' || value === null) return String(value);
  if (seen.has(value)) return '';
  seen.add(value);
  if (ArrayBuffer.isView(value)) return new TextDecoder().decode(value);
  const own = Reflect.ownKeys(value);
  const names = own.map((key) => (typeof key === 'symbol' ? key.description : key));
  // What its class answers out of a private field is reachable as well.
  const inherited = Object.getOwnPropertyDescriptors(Object.getPrototypeOf(value) ?? {});
  const fields = [...own, ...Object.keys(inherited)].map((key) => Reflect.get(value, key));
  const response = value instanceof Response ? [value.headers] : [];
  const items = Symbol.iterator in value ? [...(value as Iterable<unknown>)] : [];
  return [...names, ...fields, ...response, ...items]
    .map((each) => everything(each, seen))
    .join('\n');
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
    expect(thrown).toBeInstanceOf(TypeError);
    expect(printed(thrown)).toContain('login [redacted] refused');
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
    expect(thrown).toBeInstanceOf(TypeError);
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

  test.each<[string, (secret: string) => unknown]>([
    ['a plain object', (secret) => ({ message: `refused ${secret}`, deep: [{ secret }] })],
    ['a frozen error', (secret) => Object.freeze(new TypeError(`refused ${secret}`))],
    [
      'an address in meta',
      (secret) => {
        const address = new URL(`https://shop.test/?key=${encodeURIComponent(secret)}`);
        const meta = { address, asked: [address] };
        return new UltimateError({ code: 'X_SCRAPE_TIMEOUT', cause: 'late', fix: 'wait', meta });
      },
    ],
    [
      'an object as its cause',
      (secret) => new TypeError('refused', { cause: { said: `refused ${secret}` } }),
    ],
    [
      'a field of its own',
      (secret) => Object.assign(new TypeError('refused'), { response: { body: `no ${secret}` } }),
    ],
    [
      'a cycle',
      (secret) => {
        const error = Object.assign(new TypeError(`refused ${secret}`), { meta: {} });
        error.meta = { error, itself: [error.meta] };
        error.cause = error;
        return error;
      },
    ],
    [
      'a frozen error that is its own cause',
      (secret) => {
        const error = new TypeError(`refused ${secret}`);
        error.cause = { again: error };
        return Object.freeze(error);
      },
    ],
    [
      'a Map, a Set and their keys',
      (secret) =>
        Object.assign(new TypeError('refused'), {
          meta: {
            sent: new Map([['key', secret]]),
            by: new Map([[secret, 1]]),
            all: new Set([secret]),
          },
        }),
    ],
    [
      'an instance of a class, and a hidden field',
      (secret) => {
        class Answer {
          readonly body = `no ${secret}`;
        }
        const meta = Object.defineProperty({ answer: new Answer() }, 'raw', { value: secret });
        return Object.assign(new TypeError('refused'), { meta });
      },
    ],
    [
      'headers, a query and bytes',
      (secret) =>
        Object.assign(new TypeError('refused'), {
          headers: new Headers({ authorization: `Bearer ${encodeURIComponent(secret)}` }),
          query: new URLSearchParams({ key: secret }),
          bytes: new TextEncoder().encode(secret),
          response: new Response('', { headers: { 'x-echo': encodeURIComponent(secret) } }),
        }),
    ],
    [
      'a field under a symbol, and one whose symbol says it',
      (secret) =>
        Object.assign(new TypeError('refused'), {
          [Symbol('detail')]: `refused ${secret}`,
          [Symbol(secret)]: 1,
          meta: { [Symbol('deep')]: secret },
        }),
    ],
    [
      'a name of a field, of the error and of what it carries',
      (secret) =>
        Object.assign(new TypeError('refused'), {
          [secret]: 1,
          meta: { [secret]: 1, [`key ${secret}`]: { [secret]: [] } },
        }),
    ],
    [
      'a field of its own on a clean response, and the body nobody read',
      (secret) =>
        Object.assign(new TypeError('refused'), {
          response: Object.assign(new Response(secret), { detail: `no ${secret}` }),
          request: Object.assign(new Request('https://shop.test/'), { detail: secret }),
          said: `no ${secret}`,
        }),
    ],
    [
      'what a class answers from a private field, the error`s and another`s',
      (secret) => {
        class Refused extends TypeError {
          readonly #said = `no ${secret}`;
          get said(): string {
            return this.#said;
          }
        }
        class Answer {
          readonly #body = secret;
          get body(): string {
            return this.#body;
          }
        }
        return Object.assign(new Refused('refused'), { meta: { answer: new Answer() } });
      },
    ],
    [
      'a code of the site`s own',
      (secret) => Object.assign(new TypeError(`refused ${secret}`), { reason: { code: secret } }),
    ],
    [
      'a field whose setter throws',
      (secret) =>
        Object.defineProperty(new TypeError('refused'), 'detail', {
          configurable: true,
          get: () => `refused ${secret}`,
          set: () => expect.unreachable('the setter of the error was run'),
        }),
    ],
  ])('%s', (_what, thrownOf) => {
    process.env[NAME] = VALUE;
    const raw = thrownOf(VALUE);
    const safe = safeFailure(raw, secretBag([NAME]));
    const shown = everything(safe);
    expect(shown).toContain('[redacted]');
    expect(shown).not.toContain('hunter2');
    if (!(raw instanceof Error)) return;
    // Still what a `catch` tests for, and what the retry classifier reads.
    expect(safe).toBeInstanceOf(raw.constructor as ErrorConstructor);
    expect((safe as { code?: unknown }).code).toBe((raw as { code?: unknown }).code);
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

  test('a secret that is a word of the framework renames no field a reader asks for', () => {
    const words = ['code', 'retry', 'message', 'cause', 'meta', 'stack'];
    const bag = secretBag(words, (name) => name);
    const error = new UltimateError({
      code: 'X_SCRAPE_AUTH_FAILED',
      cause: 'no',
      fix: 'x',
      meta: {},
    });
    const { retry } = error;
    const safe = safeFailure(error, bag) as UltimateError;
    expect([safe.code, safe.retry, safe.meta]).toEqual(['X_SCRAPE_AUTH_FAILED', retry, {}]);
    expect(Object.keys(safe)).toEqual(Object.keys(error));
    expect(safe.message).toContain('X_SCRAPE_AUTH_FAILED');
    expect(safeFailure({ code: 'X_SCRAPE_AUTH_FAILED', said: 'code' }, bag)).toEqual({
      code: 'X_SCRAPE_AUTH_FAILED',
      said: '[redacted]',
    });
  });

  test('a number that is a secret goes, one that holds its digits stays', () => {
    const pin = secretBag(['A'], () => '482913');
    const meta = { pin: 482_913, big: 482_913n, waitedMs: 14_829_130 };
    expect(safeFailure({ meta }, pin)).toEqual({
      meta: { pin: '[redacted]', big: '[redacted]', waitedMs: 14_829_130 },
    });
  });

  test('an error with no secret in it says all it said, and is the same error', () => {
    process.env[NAME] = VALUE;
    class Moved extends TypeError {
      readonly selector = '#pay';
      readonly at = new Date(0);
      readonly response = new Response('', { status: 503, headers: { 'retry-after': '9' } });
      readonly tried = new Map([['#pay', { times: 2, found: undefined }]]);
      describe = (): string => this.selector;
    }
    const cause = new RangeError('gone');
    const error = Object.assign(new Moved('moved', { cause }), { errors: [cause] });
    const { stack } = error;
    const safe = safeFailure(error, secretBag([NAME])) as Moved & { errors: unknown[] };
    expect(safe).toBe(error as never);
    expect([safe.message, safe.stack, safe.selector, safe.describe()]).toEqual([
      'moved',
      stack,
      '#pay',
      '#pay',
    ]);
    expect([safe.cause, safe.errors[0]]).toEqual([cause, cause]);
    expect(safe.cause).toBe(cause);
    expect(safe.at).toEqual(new Date(0));
    expect(safe.tried).toEqual(new Map([['#pay', { times: 2, found: undefined }]]));
    // Data, whatever it held: its body is one more place, and nobody reads it here.
    expect(safe.response as unknown).toEqual({
      url: '',
      status: 503,
      headers: [['retry-after', '9']],
    });
  });

  test('a run with nothing to redact hands on the very error, with what it carries', () => {
    const response = new Response('');
    const error = Object.freeze(Object.assign(new TypeError('x'), { response }));
    expect(safeFailure(error, secretBag([]))).toBe(error);
    expect(error.response).toBe(response);
  });
});
