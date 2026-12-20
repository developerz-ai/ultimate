// The file-context switch over a fake session: two boundaries back to back run one after the
// other, never interleaved, queued ones collapse into one, a replaced browser's switch touches
// nothing of the new one, and a switch the browser refused is answered — to the run and to
// every default of the session — with its own error.

import { expect, test } from 'bun:test';
import { CdpCallFailedError } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from './cdp-browser';
import type { SessionPort } from './cdp-ports';
import { registerSessionPort } from './cdp-ports';
import { fileContexts } from './e2e-file-context';

const fakeBrowser = (refuseCreate = false) => {
  const log: string[] = [];
  let made = 0;
  let using: Promise<string | undefined> = Promise.resolve(undefined);
  const session = { offline: async () => undefined };
  const port: SessionPort = {
    connection: {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        if (method === 'Target.createBrowserContext') {
          if (refuseCreate) {
            throw new CdpCallFailedError({ method: method, detail: 'the browser closed' });
          }
          made += 1;
          // A tick, so a second switch that did not wait for the first would interleave here.
          await new Promise((tick) => setTimeout(tick, 1));
          log.push(`create ctx-${String(made)}`);
          return { result: { browserContextId: `ctx-${String(made)}` } };
        }
        log.push(`dispose ${String(params['browserContextId'])}`);
        return { result: {} };
      },
    } as never,
    openTab: async (id) => ({ id }) as never,
    deliverPush: async () => undefined,
    useContext: (next) => {
      using = Promise.resolve(next);
      using.catch(() => undefined);
    },
    context: () => using,
    setCookieIn: async () => undefined,
  };
  registerSessionPort(session as never, port);
  return { browser: { session } as unknown as E2eBrowser, log, port };
};

test('a boundary while a switch runs waits its turn: the last is disposed before the next opens', async () => {
  const { browser, log, port } = fakeBrowser();
  const files = fileContexts({ switched: () => undefined });
  files.begin(browser);
  // In flight: its create is still being answered.
  await Promise.resolve();
  await Promise.resolve();
  files.begin(browser);
  expect(await files.settled()).toBeUndefined();
  expect(log).toEqual(['create ctx-1', 'dispose ctx-1', 'create ctx-2']);
  expect(await port.context()).toBe('ctx-2');
  expect(files.tab()).toEqual({ id: 'ctx-2' } as never);
});

// Review #1796: files with no tests are boundaries back to back, and each queued a whole switch —
// a backlog the run's teardown then waited out, one context opened for nobody after another.
test('boundaries queued behind a running switch collapse into ONE: every caller lands on it', async () => {
  const { browser, log, port } = fakeBrowser();
  const files = fileContexts({ switched: () => undefined });
  files.begin(browser);
  await Promise.resolve();
  await Promise.resolve();
  files.begin(browser);
  const second = port.context();
  files.begin(browser);
  files.begin(browser);
  expect(await files.settled()).toBeUndefined();
  expect(log).toEqual(['create ctx-1', 'dispose ctx-1', 'create ctx-2']);
  expect(await second).toBe('ctx-2');
  expect(await port.context()).toBe('ctx-2');
});

// Review #1796: a switch queued on a browser being replaced ran after `forget()`, and disposed the
// replacement's context as if it were the last file's.
test('after forget(), a switch of the replaced browser touches nothing of the new one', async () => {
  const old = fakeBrowser();
  const next = fakeBrowser();
  const seeding = Promise.withResolvers<void>();
  const preparing = Promise.withResolvers<void>();
  let prepares = 0;
  const files = fileContexts({
    prepare: () => {
      prepares += 1;
      if (prepares > 1) return Promise.resolve();
      preparing.resolve();
      return seeding.promise;
    },
    switched: () => undefined,
  });
  files.begin(old.browser);
  await preparing.promise;
  files.begin(old.browser); // queued behind the one held in its preparation
  files.forget();
  files.begin(next.browser);
  expect(await files.settled()).toBeUndefined();
  seeding.resolve();
  for (let turn = 0; turn < 20; turn += 1) await new Promise((tick) => setImmediate(tick));
  expect(next.log).toEqual(['create ctx-1']);
  expect(files.tab()).toEqual({ id: 'ctx-1' } as never);
  expect(old.log).toEqual(['create ctx-1']);
  expect(await old.port.context().catch((error: unknown) => error)).toBeInstanceOf(
    CdpCallFailedError,
  );
});

test('a refused switch is the run’s to answer, and every session default answers it too', async () => {
  const { browser, port } = fakeBrowser(true);
  const files = fileContexts({ switched: () => undefined });
  files.begin(browser);
  expect(await files.settled()).toBeInstanceOf(CdpCallFailedError);
  expect(await port.context().catch((error: unknown) => error)).toBeInstanceOf(CdpCallFailedError);
  expect(files.tab()).toBeUndefined();
});

// Review #1793: the session's defaults were released once the context EXISTED, so a `beforeAll`'s
// `newTab()` could navigate before the zone cookie was in it — a first page in the server's zone.
test('the session’s defaults wait for the file’s preparation, and share its refusal', async () => {
  const { browser, port } = fakeBrowser();
  const seeding = Promise.withResolvers<void>();
  const preparing = Promise.withResolvers<void>();
  const files = fileContexts({
    prepare: () => {
      preparing.resolve();
      return seeding.promise;
    },
    switched: () => undefined,
  });
  files.begin(browser);
  let landed = false;
  const waiting = port.context().then(
    () => {
      landed = true;
    },
    (error: unknown) => error,
  );
  // The context and its tab exist once the preparation is asked for: refused before that, nothing
  // would yet be awaiting it (an unhandled rejection on Bun 1.5), and the test would prove less.
  await preparing.promise;
  expect(landed).toBe(false);
  seeding.reject(new CdpCallFailedError({ method: 'Storage.setCookies', detail: 'refused' }));
  expect(await waiting).toBeInstanceOf(CdpCallFailedError);
  expect(await files.settled()).toBeInstanceOf(CdpCallFailedError);
});
