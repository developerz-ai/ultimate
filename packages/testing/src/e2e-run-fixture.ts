// The doubles an e2e run's unit tests drive (`e2e-run.test.ts`, `e2e-run-deploy.test.ts`): a fake
// browser whose session records what the run asks of it, and a harness that captures Bun's hooks.

import { expect } from 'bun:test';
import type { E2eBrowser } from './cdp-browser';
import { registerSessionPort } from './cdp-ports';
import type { E2eApp } from './e2e-app';
import { e2eBrowser } from './e2e-browser-handle';
import type { E2eDriverOptions } from './e2e-driver';
import { setFailureContext } from './failure-context';

/** What a started run leaves on the process, removed after each test so the next starts with none. */
export const clearPublishedRun = (): void => {
  Reflect.deleteProperty(globalThis, Symbol.for('ultimate.e2e.run'));
  setFailureContext(undefined);
};

/**
 * A browser whose pages record every call and answer `evaluate` with `answer`. Its session records
 * what the run asks of the browser: each context created and disposed, the tab opened in it, the
 * session's default pointed at it, the cookies set in it, and the network switch.
 */
export function fakeBrowser(
  name: string,
  answer: () => Promise<unknown> = async () => 1,
  extra: Record<string, unknown> = {},
) {
  const calls: string[] = [];
  const browserCalls: string[] = [];
  let closed = 0;
  let contexts = 0;
  const pageIn = (where: string) => ({
    targetId: where,
    url: () => `${name}:url`,
    goto: async (url: string) => {
      calls.push(`goto ${url}`);
      browserCalls.push(`goto in ${where}`);
    },
    evaluate: (expression: string) => {
      calls.push(`evaluate ${expression}`);
      return answer();
    },
    click: async (selector: string) => {
      calls.push(`click ${selector}`);
    },
    offline: async (enabled: boolean) => {
      calls.push(`offline ${String(enabled)}`);
    },
    restoreEmulation: async () => {
      browserCalls.push(`restoreEmulation ${where}`);
    },
    ...extra,
  });
  const page = pageIn('default');
  let using: Promise<string | undefined> = Promise.resolve(undefined);
  const session = {
    offline: async (enabled: boolean) => {
      browserCalls.push(`session.offline ${String(enabled)}`);
    },
    setCookie: async (_url: string, cookie: string) => {
      browserCalls.push(`session.setCookie ${String(await using)} ${cookie}`);
    },
    // Which browser answered: the published session forwards to the current one.
    requests: () => [name],
  };
  registerSessionPort(session as never, {
    connection: {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        if (method === 'Target.createBrowserContext') {
          contexts += 1;
          browserCalls.push(`create ${name}-ctx-${String(contexts)}`);
          return { result: { browserContextId: `${name}-ctx-${String(contexts)}` } };
        }
        browserCalls.push(`${method} ${String(params['browserContextId'])}`);
        return { result: {} };
      },
    } as never,
    openTab: async (id: string) => {
      browserCalls.push(`tab ${id}`);
      return pageIn(id) as never;
    },
    deliverPush: async () => undefined,
    useContext: (next) => {
      using = Promise.resolve(next);
      using.catch(() => undefined);
      browserCalls.push(typeof next === 'object' ? 'use pending' : `use ${String(next)}`);
    },
    context: () => using,
    setCookieIn: async (id, url, cookie, value) => {
      browserCalls.push(`cookie ${String(id)} ${url} ${cookie}=${value}`);
    },
  });
  const browser = {
    page,
    session,
    // Counted only once the reap has FINISHED: a run that starts a close and moves on leaves a
    // Chrome beside the next launch, and reads here as never closed.
    close: async () => {
      // A macrotask first: a run that started the close without awaiting it reads zero here.
      await new Promise((reap) => setTimeout(reap, 0));
      closed += 1;
    },
  } as unknown as E2eBrowser;
  return { browser, calls, browserCalls, closedCount: () => closed };
}

/** The browser the published session drives now: it forwards, so it is never one of them itself. */
export const sessionOf = (): string | undefined => e2eBrowser().session.requests()[0];

/** The context the published page lives in: `default` for the browser's first tab. */
export const pageContext = (): string => e2eBrowser().page.targetId;

export function harness(browsers: ReturnType<typeof fakeBrowser>[]) {
  const restarts: (Readonly<Record<string, string>> | undefined)[] = [];
  let stopped = 0;
  const app: E2eApp = {
    base: 'http://localhost:4000',
    stateDir: '/tmp/state',
    log: () => 'GET /feed 500 X_LIVE_QUERY_UNKNOWN',
    stop: async () => {
      stopped += 1;
    },
    restart: async (env) => {
      restarts.push(env);
    },
  };
  const queue = [...browsers];
  let installed: E2eDriverOptions | undefined;
  let uninstalled = 0;
  const hooks: {
    boundary?: () => void;
    before?: () => Promise<void>;
    after?: () => Promise<void>;
    beforeMs?: number | undefined;
    afterMs?: number | undefined;
  } = {};
  return {
    app,
    restarts,
    stoppedCount: () => stopped,
    installedOptions: () => installed,
    uninstalledCount: () => uninstalled,
    hooks,
    deps: {
      app,
      openBrowser: async () => {
        const next = queue.shift();
        if (next === undefined)
          expect.unreachable('the run opened more browsers than the test gave it');
        return next.browser;
      },
      install: (options: E2eDriverOptions) => {
        installed = options;
        return () => {
          uninstalled += 1;
        };
      },
      beforeEach: (hook: () => Promise<void>, timeoutMs?: number) => {
        hooks.before = hook;
        hooks.beforeMs = timeoutMs;
      },
      afterAll: (hook: () => Promise<void>, timeoutMs?: number) => {
        hooks.after = hook;
        hooks.afterMs = timeoutMs;
      },
      onFileBoundary: (hook: () => void) => {
        hooks.boundary = hook;
      },
      prepareContext: (session: {
        setCookie(url: string, name: string, value: string): Promise<void>;
      }) => session.setCookie('http://localhost:4000', 'zone', 'America/Los_Angeles'),
      probeMs: 20,
    },
  };
}

/** A browser opener the test releases by hand: every open after the first waits — a relaunch held in flight. */
export const heldOpen = (run: ReturnType<typeof harness>) => {
  const gate = Promise.withResolvers<void>();
  const open = run.deps.openBrowser;
  let opens = 0;
  run.deps.openBrowser = async () => {
    opens += 1;
    if (opens > 1) await gate.promise;
    return open();
  };
  return gate;
};

/** Enough event-loop turns for every call already answered to have run its continuation. */
export const drainTurns = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((tick) => setImmediate(tick));
};
