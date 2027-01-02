// One attempt's assembly, at the two places it decides something a scrape body cannot see: which
// session key this run owns, and what the report says about requests interception refused.
//
// The session key is a TENANCY boundary — a session is credential material, and two tenants
// sharing one key share an authenticated browser session — so it is pinned here rather than left
// to `sessionKeyFor`'s unit test, which cannot see who calls it with what.

import { describe, expect, test } from 'bun:test';
import { ctxOf, frozenClock, structuredLogger, userActor } from '@ultimat3/core';
import type { JobRunArgs, StepApi } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import type { ScrapeDriver } from './driver';
import { resetScrapeDriver } from './driver';
import { fakeBrowser } from './driver-fake';
import { authFailed, blocked } from './error-throws';
import { launcherIncomplete } from './error-throws-session';
import { errorCode } from './failures';
import type { ScrapePage } from './page';
import { asRunPage } from './page-over-target';
import type { ScrapeDefinition, ScrapeReport } from './scrape';
import { runScrape } from './scrape-run';
import type { ScrapeSessionStore, SessionState } from './session-state';

const URL_A = 'https://shop.test/orders';
const HTML = '<html><body><ul><li class="row" data-id="1">One</li></ul></body></html>';

const passThroughStep = (): StepApi =>
  ({
    run: <T>(_name: string, fn: () => Promise<T> | T) => Promise.resolve(fn()),
  }) as unknown as StepApi;

const runArgs = (orgId: string | undefined): JobRunArgs<{ page: number }> => ({
  input: { page: 1 },
  step: passThroughStep(),
  ctx: ctxOf({
    logger: structuredLogger({ writer: () => undefined }),
    ...(orgId === undefined ? {} : { actor: userActor({ id: 'u-1', orgId }) }),
  }),
  attempt: 1,
  finalAttempt: false,
  progress: () => undefined,
  jobId: 'job-1',
  runId: 'run-1',
});

/** Records every key written, which is the only place the plan's key is observable from outside. */
const recordingStore = (): ScrapeSessionStore & { readonly keys: readonly string[] } => {
  const keys: string[] = [];
  const states = new Map<string, SessionState>();
  return {
    keys,
    load: (key) => Promise.resolve(states.get(key)),
    save: (state) => {
      keys.push(state.key);
      states.set(state.key, state);
      return Promise.resolve();
    },
    burn: (key) => {
      states.delete(key);
      return Promise.resolve();
    },
  };
};

const define = (
  over: Partial<ScrapeDefinition<{ page: number }, { id: string }>> = {},
): ScrapeDefinition<{ page: number }, { id: string }> => ({
  name: 'orders',
  input: t.object({ page: t.number }),
  extract: t.object({ id: t.string }),
  idempotencyKey: (input) => `orders:${String(input.page)}`,
  tenant: 'none',
  allowHosts: ['shop.test'],
  clock: frozenClock(),
  // An offline driver has no origin to ask: under the sealed network the read is unreachable,
  // which is complete disallow. The robots tests below opt back in with `robots: 'obey'`.
  robots: { ignore: 'offline fixture, no origin to ask' },
  driver: fakeBrowser([{ url: URL_A, html: HTML }]),
  async run({ page }) {
    await page.goto(URL_A);
    return (await page.values('.row')).map((element) => ({ id: element.attrs['data-id'] }));
  },
  ...over,
});

const keyAfterLogin = async (
  store: ScrapeSessionStore & { readonly keys: readonly string[] },
  orgId: string | undefined,
  key?: (input: { page: number }) => string,
): Promise<string | undefined> => {
  await runScrape(
    define({
      auth: { store, login: () => Promise.resolve(), ...(key === undefined ? {} : { key }) },
    }),
    runArgs(orgId),
  );
  return store.keys.at(-1);
};

describe('unit · the session key is a tenancy boundary, and auth.key discriminates INSIDE it', () => {
  test('two tenants with the SAME auth.key get different session keys', async () => {
    const store = recordingStore();
    const first = await keyAfterLogin(store, 'org-1', () => 'shared');
    const second = await keyAfterLogin(store, 'org-2', () => 'shared');
    expect(first).toBeDefined();
    expect(first).not.toBe(second);
    // The tenant is still the readable leading segment; `sessionKeyFor` now suffixes each part
    // with a digest of its RAW value, so `org 1` and `org-1` are two prefixes and not one.
    expect(first?.startsWith('org-1.')).toBe(true);
    expect(second?.startsWith('org-2.')).toBe(true);
  });

  test('two accounts inside ONE tenant get different session keys — what auth.key is for', async () => {
    const store = recordingStore();
    const first = await keyAfterLogin(store, 'org-1', () => 'account-a');
    const second = await keyAfterLogin(store, 'org-1', () => 'account-b');
    expect(first).not.toBe(second);
    expect(first?.split('/')[2]?.startsWith('account-a.')).toBe(true);
    expect(second?.split('/')[2]?.startsWith('account-b.')).toBe(true);
  });

  test('no auth.key is the tenant default, unchanged', async () => {
    const store = recordingStore();
    // The literal `default`, with no digest — which is what keeps it distinguishable from an
    // `auth.key` that returns the string "default".
    expect((await keyAfterLogin(store, 'org-1'))?.split('/')[2]).toBe('default');
  });

  test('two auth.keys that differ only outside the safe alphabet are two sessions', async () => {
    // The collision the key's own sanitising used to create: `alice@corp.com` and
    // `alice-corp.com` collapsed to one key, so one tenant's stored session was restored for the
    // other account and `auth.validate()` answered true about it.
    const store = recordingStore();
    const at = await keyAfterLogin(store, 'org-1', () => 'alice@corp.com');
    const dash = await keyAfterLogin(store, 'org-1', () => 'alice-corp.com');
    expect(at).not.toBe(dash);
  });

  test('a discriminator cannot escape the key space — separators and NUL are stripped', async () => {
    const store = recordingStore();
    // The key is also a storage path. Before this ran through `sessionKeyFor`, an `auth.key`
    // returning a path was written to the store verbatim, unsanitised.
    const escaped = await keyAfterLogin(store, 'org-1', () => '../../etc/passwd\0');
    expect(escaped?.split('/')).toHaveLength(3);
    expect(escaped?.split('/')[2]?.startsWith('..-..-etc-passwd-.')).toBe(true);
  });
});

describe('unit · the refusal count says when it is not the whole count', () => {
  test('a run whose network ring overflowed reports the drop, so `refused` reads as a floor', async () => {
    // 250 refusals into a 200-entry ring: the ring is bounded on purpose (a scrape of ten thousand
    // pages must not hold its whole browsing history), so the count taken from it is a FLOOR and
    // the report has to say so — otherwise "5,000 images blocked" prints as 200 with no hint.
    const many = Array.from(
      { length: 250 },
      (_, index) => `<img src="https://tracker.test/${String(index)}.gif">`,
    ).join('');
    const report = (await runScrape(
      define({
        driver: fakeBrowser([{ url: URL_A, html: `<html><body>${many}</body></html>` }]),
        run: async ({ page }) => {
          await page.goto(URL_A);
          return [];
        },
      }),
      runArgs('org-1'),
    )) as ScrapeReport<{ id: string }>;
    expect(report.refused).toBe(200);
    expect(report.networkDropped).toBe(51);
  });
});

describe('unit · a run with no driver at all says so', () => {
  test('the cause names the SCRAPE as a scrape, never as a driver nobody named', async () => {
    resetScrapeDriver();
    const { driver: _dropped, ...bare } = define();
    let cause: string | undefined;
    try {
      await runScrape(bare, runArgs('org-1'));
    } catch (thrown) {
      cause = (thrown as { cause?: string }).cause;
    }
    // The old cause read `no scrape driver named "orders" is installed`, which sends its reader
    // hunting for a driver called "orders" — the scrape's own name.
    expect(cause).toContain('scrape "orders"');
    expect(cause).not.toContain('named "orders"');
  });
});

describe('unit · a failed session write never replaces the failure that caused it', () => {
  /** Rejects the way object storage does: a 503, or `X_STORAGE_PATH_UNSAFE` on a tenant key. */
  const brokenStore = (broken: 'save' | 'burn'): ScrapeSessionStore => ({
    load: () => Promise.resolve(undefined),
    save: () =>
      broken === 'save' ? Promise.reject(new Error('s3: 503 slow down')) : Promise.resolve(),
    burn: () =>
      broken === 'burn' ? Promise.reject(new Error('s3: 503 slow down')) : Promise.resolve(),
  });

  const codeFrom = async (definition: ScrapeDefinition<{ page: number }, { id: string }>) => {
    try {
      await runScrape(definition, runArgs('org-1'));
      return 'resolved';
    } catch (thrown) {
      return (thrown as { code?: string }).code;
    }
  };

  test('a rejected markRefused leaves X_SCRAPE_AUTH_FAILED terminal, not a retryable store error', async () => {
    // The whole incident: swapping the code makes the queue retry a credential the site already
    // rejected, and there is no tombstone to stop it — the save is what failed.
    const code = await codeFrom(
      define({
        auth: {
          store: brokenStore('save'),
          login: () => Promise.reject(authFailed('orders', 'the password was rejected')),
        },
      }),
    );
    expect(code).toBe('X_SCRAPE_AUTH_FAILED');
  });

  test('a rejected burnSession leaves X_SCRAPE_BLOCKED as the failure the queue classifies', async () => {
    const code = await codeFrom(
      define({
        auth: { store: brokenStore('burn'), login: () => Promise.resolve() },
        run: () => Promise.reject(blocked('orders', URL_A, 'captcha wall')),
      }),
    );
    expect(code).toBe('X_SCRAPE_BLOCKED');
  });
});

describe('unit · the robots read exits through the SAME proxy the session dialled', () => {
  /** A fake browser whose session reports an exit, exactly as `driver-cdp.ts` now does. */
  const proxiedFake = (proxy: string): ScrapeDriver => {
    const inner = fakeBrowser([{ url: URL_A, html: HTML }]);
    return {
      name: inner.name,
      open: async (init) => ({ ...(await inner.open(init)), proxy }),
    };
  };

  /**
   * A VALUE put back in `finally`, not `mock.module` — the ban this package writes down is on a
   * module replacement that outlives the file. The run's gate takes no `fetch` from a definition,
   * so the global is the only place its own `/robots.txt` read is observable.
   */
  const readsDuring = async (run: () => Promise<unknown>): Promise<Record<string, unknown>[]> => {
    const seen: Record<string, unknown>[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), ...(init ?? {}) });
      return Promise.resolve(new Response('', { status: 404 }));
    }) as typeof globalThis.fetch;
    try {
      await run();
    } finally {
      globalThis.fetch = real;
    }
    return seen;
  };

  test('a run whose session dialled a proxy reads /robots.txt through the same one', async () => {
    // Before this was wired, the gate was built with no proxy and structurally could not be given
    // one: the proxy is a driver option resolved inside `driver.open()`, which takes the gate as
    // an argument. So the robots read exited from the worker's IP while every page load exited
    // through the proxy — and an origin reachable ONLY through the proxy read as "no robots.txt",
    // which `robots.ts` turns into allow-everything.
    const seen = await readsDuring(() =>
      runScrape(
        define({ robots: 'obey', driver: proxiedFake('http://exit:8080') }),
        runArgs('org-1'),
      ),
    );
    const robots = seen.find((entry) => String(entry['url']).endsWith('/robots.txt'));
    expect(robots?.['url']).toBe('https://shop.test/robots.txt');
    expect(robots?.['proxy']).toBe('http://exit:8080');
  });

  test('a run with no proxy dials none — a `proxy` key is never invented', async () => {
    const seen = await readsDuring(() => runScrape(define({ robots: 'obey' }), runArgs('org-1')));
    const robots = seen.find((entry) => String(entry['url']).endsWith('/robots.txt'));
    expect(robots).toBeDefined();
    expect('proxy' in (robots ?? {})).toBe(false);
  });
});

describe('unit · a driver written for 33.4, whose page has no tabs and no dialogs', () => {
  /** A page of its own class: the method is the class's, and so is the field it reads. */
  class TheirPage {
    readonly #said = 'theirs';
    async text(): Promise<string> {
      return this.#said;
    }
  }
  const pages: Readonly<Record<string, (page: ScrapePage) => ScrapePage>> = {
    'an object': (page) => page,
    'a frozen object': (page) => Object.freeze(page),
    'an instance of a class': ({ text: _text, ...page }) => Object.assign(new TheirPage(), page),
    'a frozen instance of a class': ({ text: _text, ...page }) =>
      Object.freeze(Object.assign(new TheirPage(), page)),
  };

  test.each(Object.entries(pages))('%s: refuses by code in every callback', async (_what, over) => {
    const inner = fakeBrowser([{ url: URL_A, html: HTML }]);
    const driver: ScrapeDriver = {
      name: 'theirs',
      async open(init) {
        const session = await inner.open(init);
        const { popup, answerDialogs, dialogs, dialogsDropped, ...page } = session.page;
        return { ...session, page: over(page) };
      },
    };
    const seen: unknown[] = [];
    const ask = async (page: Required<ScrapePage>): Promise<void> => {
      seen.push(await page.popup().catch(errorCode), page.dialogs(), page.dialogsDropped());
      expect(() => page.answerDialogs({})).toThrow('the theirs driver has no answerDialogs()');
    };
    await runScrape(
      define({
        driver,
        auth: { store: recordingStore(), login: ({ page }) => ask(page) },
        recover: ({ page }) => ask(page).then(() => false),
        run: async ({ page }) => {
          await ask(page);
          await page.goto(URL_A);
          expect(await page.text('.row')).toMatch(/One|theirs/);
          return Promise.reject(new TypeError('moved'));
        },
      }),
      runArgs('org-1'),
    ).then(
      () => expect.unreachable('the run answered'),
      (thrown) => expect(thrown).toMatchObject({ message: 'moved' }),
    );
    const one = ['X_SCRAPE_LAUNCHER_INCOMPLETE', [], 0];
    expect(seen).toEqual([...one, ...one, ...one]);
  });

  /** A class that has one of the new verbs already, and keeps what it answers where only it can read. */
  class Newer {
    readonly #dialogs = [{ type: 'alert', message: 'theirs', at: 0 }] as const;
    readonly #dropped = 3;
    dialogs() {
      return this.#dialogs;
    }
    get dialogsDropped() {
      return () => this.#dropped;
    }
  }
  test.each([
    ['as it is', (page: ScrapePage) => page],
    ['frozen', (page: ScrapePage) => Object.freeze(page)],
  ])('a verb it has already is its own, on its own fields: %s', async (_what, over) => {
    const inner = fakeBrowser([{ url: URL_A, html: HTML }]);
    const { page } = await inner.open({
      name: 'orders',
      logger: structuredLogger({ writer: () => undefined }),
      rules: { allowHosts: ['shop.test'] },
      clock: frozenClock(),
      timeoutMs: 100,
    });
    const { popup, answerDialogs, dialogs, dialogsDropped, ...rest } = page;
    const theirs = over(Object.assign(new Newer(), rest) as unknown as ScrapePage);
    const run = asRunPage(theirs, 'theirs');
    expect(run.dialogs()).toMatchObject([{ message: 'theirs' }]);
    expect(run.dialogsDropped()).toBe(3);
    expect(await run.popup().catch(errorCode)).toBe('X_SCRAPE_LAUNCHER_INCOMPLETE');
    await run.goto(URL_A);
    expect(await run.text('.row')).toBe('One');
    // A body that passes its page on in parts is given all of them, and the driver's has no new one.
    const spread = { ...run };
    expect(Object.keys(spread)).toEqual(expect.arrayContaining(['goto', 'popup']));
    // Those of its class as well: 33.5 wrote each of the four onto the page.
    expect(spread.dialogs()).toMatchObject([{ message: 'theirs' }]);
    expect(spread.dialogsDropped()).toBe(3);
    await expect(spread.popup()).rejects.toThrow('the theirs driver has no popup()');
    expect(Object.hasOwn(theirs, 'popup')).toBe(false);
  });

  test('what its page answers from a getter is read when the body asks for it', async () => {
    const inner = fakeBrowser([{ url: URL_A, html: HTML }]);
    const asked: string[] = [];
    const theirs: ScrapeDriver = {
      name: 'theirs',
      async open(init) {
        const session = await inner.open(init);
        const { popup, answerDialogs, dialogs, dialogsDropped, ...page } = session.page;
        const video = {
          get video(): never {
            asked.push('video');
            throw launcherIncomplete('theirs', ['video']);
          },
        };
        // Its getter is its own, as one written into an object is.
        const described = Object.getOwnPropertyDescriptors(video);
        return { ...session, page: Object.defineProperties(page as ScrapePage, described) };
      },
    };
    const run = async ({ page }: { readonly page: ScrapePage }) => {
      await page.goto(URL_A);
      expect(asked).toEqual([]);
      expect(Object.keys(page)).toContain('video');
      expect(() => ({ ...page })).toThrow('video');
      return [];
    };
    await runScrape(define({ driver: theirs, run }), runArgs('org-1'));
    expect(asked).toEqual(['video']);
  });

  test('one that makes its page as it is asked for, and cannot: its session is closed', async () => {
    const inner = fakeBrowser([{ url: URL_A, html: HTML }]);
    let closed = 0;
    const driver: ScrapeDriver = {
      name: 'theirs',
      async open(init) {
        const session = await inner.open(init);
        return {
          ...session,
          get page(): ScrapePage {
            throw launcherIncomplete('theirs', ['newPage']);
          },
          close: async () => {
            closed += 1;
            await session.close();
          },
        };
      },
    };
    await expect(
      runScrape(define({ driver, run: async () => [] }), runArgs('org-1')),
    ).rejects.toThrow('newPage');
    expect(closed).toBe(1);
  });
});
