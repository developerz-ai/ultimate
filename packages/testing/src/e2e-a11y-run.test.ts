// One test's audit over a page double: what is kept, what a reasoned `allow` drops, what the
// suite already told, the re-read a navigation earns, only a loaded document read, and the
// refusals — a port with no tree, an `allow` with no reason, a page that never loads. The real browser half is `e2e-a11y.e2e.test.ts`.

import { describe, expect, spyOn, test } from 'bun:test';
import { CdpCallFailedError, CdpTimeoutError } from '@ultimat3/scraping/cdp';
import type { AxTreeNode } from './ax-node';
import type { A11yAllow } from './e2e-a11y-run';
import { checkAllow, E2eA11yViolationError, startA11yRun } from './e2e-a11y-run';
import { SETTLE_SLICE_MS } from './e2e-a11y-settle';
import type { AxTreeRequest, E2eBrowserPage } from './e2e-page';

const unnamed: AxTreeNode = {
  role: 'button',
  roleType: 'role',
  name: '',
  ignored: false,
  backendNodeId: 7,
};
const titled: AxTreeNode = {
  role: 'RootWebArea',
  roleType: 'internalRole',
  name: 'Feed',
  ignored: false,
};
const CLEAN_PROBE = JSON.stringify({
  lang: true,
  root: { html: '<html>', matches: [] },
  hidden: [],
});

interface Double {
  readonly page: E2eBrowserPage;
  readonly requests: AxTreeRequest[];
}

/** A page whose tree is `nodes`, described as the tab would: markup plus the selectors matched. */
const pageWith = (
  nodes: readonly AxTreeNode[],
  options: {
    url?: string;
    probe?: string;
    failFirst?: unknown;
    /** What the document says of itself, in turn; the last answer repeats. Absent: loaded. */
    states?: readonly unknown[];
    /** The tree after each `states` answer has been read, by the answers read so far. */
    treeAt?: (statesRead: number) => readonly AxTreeNode[];
  } = {},
): Double => {
  const requests: AxTreeRequest[] = [];
  let failing = options.failFirst;
  let statesRead = 0;
  const url = options.url ?? 'http://app.test/feed';
  const state = (): unknown => {
    const states = options.states ?? [{ complete: true, origin: 1, href: url }];
    const answer = states[Math.min(statesRead, states.length - 1)];
    statesRead += 1;
    // A loaded document answers the probe in the same call, as the page does.
    const loaded = (answer as { complete?: unknown }).complete === true;
    return JSON.stringify(
      loaded ? { ...(answer as object), probe: options.probe ?? CLEAN_PROBE } : answer,
    );
  };
  return {
    requests,
    page: {
      url: () => url,
      goto: () => Promise.resolve(undefined),
      evaluate: (expression) =>
        Promise.resolve(
          expression.includes('timeOrigin') ? state() : (options.probe ?? CLEAN_PROBE),
        ),
      click: () => Promise.resolve(),
      accessibilityTree: (request) => {
        requests.push(request);
        if (failing !== undefined) {
          const error = failing;
          failing = undefined;
          return Promise.reject(error);
        }
        return Promise.resolve(
          (options.treeAt?.(statesRead) ?? nodes).map((n) =>
            request.describe(n)
              ? { ...n, html: '<button id="close"></button>', matches: request.selectors.slice() }
              : n,
          ),
        );
      },
    },
  };
};

const verdictOf = (run: { verdict(): void }): unknown => {
  try {
    run.verdict();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('startA11yRun', () => {
  test('an unnamed button fails the verdict with the code, its markup and the url', async () => {
    const run = startA11yRun(pageWith([titled, unnamed]).page, [], new Set());
    await run.check();
    const error = verdictOf(run);
    expect(error).toBeInstanceOf(E2eA11yViolationError);
    const violation = error as E2eA11yViolationError;
    expect(violation.code).toBe('X_E2E_A11Y_VIOLATION');
    expect(violation.cause).toContain('<button id=\\"close\\"></button>');
    expect(violation.cause).toContain('http://app.test/feed');
    expect(violation.fix).toContain('role: "button"');
    expect(violation.fix).toContain('because');
  });

  test('a page with nothing to find passes, and only flagged nodes are described', async () => {
    const double = pageWith([titled]);
    const run = startA11yRun(double.page, [], new Set());
    await run.check();
    expect(verdictOf(run)).toBeUndefined();
    expect(double.requests[0]?.describe(titled)).toBe(false);
    expect(double.requests[0]?.describe(unnamed)).toBe(true);
  });

  test('the probe’s findings fail it too: no lang', async () => {
    const probe = JSON.stringify({
      lang: false,
      root: { html: '<html>', matches: [] },
      hidden: [],
    });
    const run = startA11yRun(pageWith([titled], { probe }).page, [], new Set());
    await run.check();
    expect(String(verdictOf(run))).toContain('lang RootWebArea');
  });

  test('a reasoned allow for that role and selector drops it; another role does not', async () => {
    const allow: A11yAllow[] = [{ role: 'button', selector: '#close', because: 'icon-only close' }];
    const run = startA11yRun(pageWith([titled, unnamed]).page, allow, new Set());
    await run.check();
    expect(verdictOf(run)).toBeUndefined();

    const wrongRole = [{ ...allow[0], role: 'link' } as A11yAllow];
    const other = startA11yRun(pageWith([titled, unnamed]).page, wrongRole, new Set());
    await other.check();
    expect(verdictOf(other)).toBeInstanceOf(E2eA11yViolationError);
  });

  test('one finding read twice is told once, and a later test of the suite is not told again', async () => {
    const reported = new Set<string>();
    const first = startA11yRun(pageWith([titled, unnamed]).page, [], reported);
    await first.check();
    await first.check();
    expect((verdictOf(first) as E2eA11yViolationError).cause).toStartWith('1 element(s)');
    const second = startA11yRun(pageWith([titled, unnamed]).page, [], reported);
    await second.check();
    expect(verdictOf(second)).toBeUndefined();
  });

  test('a document that committed under the read is read once more, not failed', async () => {
    const failFirst = new CdpCallFailedError({
      method: 'DOM.resolveNode',
      detail: 'No node with given id found',
    });
    const double = pageWith([titled, unnamed], { failFirst });
    const run = startA11yRun(double.page, [], new Set());
    await run.check();
    expect(double.requests).toHaveLength(2);
    expect(verdictOf(run)).toBeInstanceOf(E2eA11yViolationError);
  });

  test('any other failure of the read is thrown at once', async () => {
    const failFirst = new CdpCallFailedError({ method: 'x', detail: 'the connection closed' });
    const run = startA11yRun(pageWith([titled], { failFirst }).page, [], new Set());
    await expect(run.check()).rejects.toThrow(/X_CDP/);
  });

  test('a tab no test navigated is no app’s page: about:blank is not audited', async () => {
    const double = pageWith([unnamed], { url: 'about:blank' });
    const run = startA11yRun(double.page, [], new Set());
    await run.check();
    expect(double.requests).toHaveLength(0);
    expect(verdictOf(run)).toBeUndefined();
  });

  test('a document that is not markup (JSON in the browser’s viewer) is not audited', async () => {
    const probe = JSON.stringify({
      html: false,
      lang: false,
      root: { html: '<html>' },
      hidden: [],
    });
    const double = pageWith([unnamed], { probe });
    const run = startA11yRun(double.page, [], new Set());
    await run.check();
    expect(double.requests).toHaveLength(0);
    expect(verdictOf(run)).toBeUndefined();
  });

  test('a port with no accessibilityTree refuses by name rather than skipping', async () => {
    const { accessibilityTree: _, ...port } = pageWith([unnamed]).page;
    const run = startA11yRun(port, [], new Set());
    await expect(run.check()).rejects.toThrow(/accessibilityTree/);
  });
});

describe('the audit reads only a document that has finished loading', () => {
  const untitled: AxTreeNode = { ...titled, name: '' };
  const loaded = { complete: true, origin: 1, href: 'http://app.test/feed' };

  test('mid-load: it waits for load, and the untitled tree of the loading document is never read', async () => {
    const double = pageWith([], {
      states: [{ complete: false, origin: 1, href: 'http://app.test/feed' }, loaded],
      // One answer read is the loading document: its tree has no title yet.
      treeAt: (read) => (read <= 1 ? [untitled] : [titled]),
    });
    const run = startA11yRun(double.page, [], new Set());
    await run.check();
    expect(verdictOf(run)).toBeUndefined();
    expect(double.requests).toHaveLength(1);
  });

  test('a document that committed under a read that did not fail: its findings are dropped, the new one read once', async () => {
    const next = { complete: true, origin: 2, href: 'http://app.test/connectors' };
    const double = pageWith([], {
      // settle → document 1; the check after the read → document 2; settle and check → document 2.
      states: [loaded, next],
      treeAt: (read) => (read <= 1 ? [untitled] : [titled]),
    });
    const run = startA11yRun(double.page, [], new Set());
    await run.check();
    expect(verdictOf(run)).toBeUndefined();
    expect(double.requests).toHaveLength(2);
  });

  test('not a retry until it passes: a loaded document whose title is empty is still told', async () => {
    const double = pageWith([untitled], { states: [loaded] });
    const run = startA11yRun(double.page, [], new Set());
    await run.check();
    const told = verdictOf(run) as E2eA11yViolationError;
    expect(told).toBeInstanceOf(E2eA11yViolationError);
    expect(told.cause).toContain('title RootWebArea');
    expect(double.requests).toHaveLength(1);
  });

  test('a document that never finishes loading is X_CDP_TIMEOUT naming its url, never read or passed', async () => {
    const double = pageWith([untitled], {
      states: [{ complete: false, origin: 1, href: 'http://app.test/stuck' }],
    });
    const run = startA11yRun(double.page, [], new Set(), 40);
    const refused = await run.check().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(CdpTimeoutError);
    expect((refused as CdpTimeoutError).cause).toContain('http://app.test/stuck');
    expect(double.requests).toHaveLength(0);
    expect(verdictOf(run)).toBeUndefined();
  });

  test('a finding is named by the live document, not the url the tab last navigated to', async () => {
    const double = pageWith([titled, unnamed], {
      url: 'http://app.test/start',
      states: [{ complete: true, origin: 1, href: 'http://app.test/late-title' }],
    });
    const run = startA11yRun(double.page, [], new Set());
    await run.check();
    const told = String(verdictOf(run));
    expect(told).toContain('http://app.test/late-title');
    expect(told).not.toContain('http://app.test/start');
  });
});

describe('what the audit tells, and how long it waits', () => {
  test('a finding names the page without its credentials, query or fragment', async () => {
    const href = 'http://user:pw@app.test/callback?code=SECRET#access_token=TOKEN';
    const double = pageWith([titled, unnamed], { states: [{ complete: true, origin: 1, href }] });
    const run = startA11yRun(double.page, [], new Set());
    await run.check();
    const told = verdictOf(run) as E2eA11yViolationError;
    const shown = `${told.cause} ${JSON.stringify(told.meta)}`;
    expect(told.cause).toContain('http://app.test/callback');
    for (const secret of ['SECRET', 'TOKEN', 'pw@']) expect(shown).not.toContain(secret);
  });

  test('a page that never loads is refused without its query either', async () => {
    const href = 'http://app.test/stuck?code=SECRET';
    const double = pageWith([], { states: [{ complete: false, origin: 1, href }] });
    const refused = await startA11yRun(double.page, [], new Set(), 40)
      .check()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect((refused as CdpTimeoutError).cause).toContain('http://app.test/stuck');
    expect((refused as CdpTimeoutError).cause).not.toContain('SECRET');
  });

  test('a page the test reached without goto is audited: the live document decides, not the tracked url', async () => {
    const double = pageWith([titled, unnamed], {
      url: 'about:blank',
      states: [{ complete: true, origin: 1, href: 'http://app.test/page' }],
    });
    const run = startA11yRun(double.page, [], new Set());
    await run.check();
    expect(String(verdictOf(run))).toContain('http://app.test/page');
  });

  test('a page that is not http(s) is refused by its scheme alone: a data: url is its content', async () => {
    const href = 'data:text/html,<title>x</title>token=SECRET';
    const double = pageWith([], { url: href, states: [{ complete: false, origin: 1, href }] });
    const refused = await startA11yRun(double.page, [], new Set(), 40)
      .check()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect((refused as CdpTimeoutError).cause).toContain('data:');
    expect((refused as CdpTimeoutError).cause).not.toContain('SECRET');
    expect((refused as CdpTimeoutError).cause).not.toContain('<title>');
  });

  test(
    'a slow renderer that answers inside the audit budget is read, not refused at the slice',
    async () => {
      const { page } = pageWith([titled]);
      const slow: E2eBrowserPage = {
        ...page,
        evaluate: (expression) =>
          new Promise<unknown>((resolve) => {
            // real-clock: the renderer is another process; its answer arrives on its own clock.
            setTimeout(() => resolve(page.evaluate(expression)), SETTLE_SLICE_MS + 400);
          }),
      };
      const run = startA11yRun(slow, [], new Set(), SETTLE_SLICE_MS * 4);
      const outcome = await run.check().then(
        () => 'read',
        (error: unknown) => String(error),
      );
      expect(outcome).toBe('read');
      expect(verdictOf(run)).toBeUndefined();
    },
    SETTLE_SLICE_MS * 8,
  );

  test('a renderer that never answers is refused inside the audit budget, naming the page', async () => {
    const { page } = pageWith([titled]);
    const silent: E2eBrowserPage = {
      ...page,
      evaluate: () => new Promise<unknown>(() => undefined),
    };
    const started = performance.now();
    const refused = await startA11yRun(silent, [], new Set(), 40)
      .check()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(refused).toBeInstanceOf(CdpTimeoutError);
    expect((refused as CdpTimeoutError).cause).toContain('http://app.test/feed');
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  // Review #1796: the settle was bounded, the two reads after it were not. Review #1797: with the
  // settle answering at once, a fresh budget per read passed too, so the settle here spends most
  // of it, and the stalled read is refused at the audit's deadline, never a whole budget later.
  const BUDGET_MS = 600;
  const SETTLE_SPENDS_MS = 450;
  const stalledAt = async (stall: 'tree' | 'final state') => {
    const { page } = pageWith([titled]);
    const never = new Promise<never>(() => undefined);
    const asked: AxTreeRequest[] = [];
    const stalled: E2eBrowserPage = {
      ...page,
      accessibilityTree: (request) => {
        asked.push(request);
        return stall === 'tree' || page.accessibilityTree === undefined
          ? never
          : page.accessibilityTree(request);
      },
      // The settle read waits on `load`; the final one is the synchronous state read.
      evaluate: (expression) => {
        if (expression.includes('addEventListener')) {
          // real-clock: the renderer is another process; its slow answer spends the audit's budget.
          return Bun.sleep(SETTLE_SPENDS_MS).then(() => page.evaluate(expression));
        }
        return stall === 'final state' ? never : page.evaluate(expression);
      },
    };
    const started = performance.now();
    const refused = await startA11yRun(stalled, [], new Set(), BUDGET_MS)
      .check()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    return { refused, ms: performance.now() - started, asked };
  };

  for (const stall of ['tree', 'final state'] as const) {
    test(`a renderer that settles late and never answers the ${stall} read gets only the budget left`, async () => {
      const { refused, ms } = await stalledAt(stall);
      expect(refused).toBeUltimateError('X_CDP_TIMEOUT');
      expect((refused as CdpTimeoutError).cause).toContain('http://app.test/feed');
      expect(ms).toBeGreaterThanOrEqual(SETTLE_SPENDS_MS);
      // A fresh budget for the stalled read would end near SETTLE_SPENDS_MS + BUDGET_MS.
      expect(ms).toBeLessThan(BUDGET_MS + 250);
    }, 4_000);
  }

  // Review #1797: the audit stopped waiting on a stalled tree, and the tab went on describing
  // node after node of a page whose audit had already failed.
  test('a tree read the audit gave up on is told to stop: its request signal is aborted', async () => {
    const { page } = pageWith([titled]);
    const asked: AxTreeRequest[] = [];
    // Spend the deadline only once the tree is requested. A delayed settle timer can otherwise
    // consume the whole budget under load, testing settle refusal instead of tree cancellation.
    const clock = spyOn(performance, 'now').mockReturnValue(0);
    try {
      const stalled: E2eBrowserPage = {
        ...page,
        accessibilityTree: (request) => {
          asked.push(request);
          clock.mockReturnValue(41);
          return new Promise<never>(() => undefined);
        },
      };
      const refused = await startA11yRun(stalled, [], new Set(), 40)
        .check()
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(refused).toBeUltimateError('X_CDP_TIMEOUT');
      expect(asked.map((request) => request.signal?.aborted)).toEqual([true]);
    } finally {
      clock.mockRestore();
    }
  }, 4_000);

  // Review #1797: an answer already in hand won the zero-delay timer once the deadline had
  // passed, so a read made after the audit's budget was spent still passed.
  for (const burnedIn of ['settle', 'tree'] as const) {
    test(`an answer in hand once the deadline has passed is refused (budget spent in the ${burnedIn} read)`, async () => {
      const { page } = pageWith([titled]);
      const burn = <T>(answer: T): T => {
        // real-clock: a renderer whose answer is in hand only after the budget is spent.
        Bun.sleepSync(60);
        return answer;
      };
      const late: E2eBrowserPage = {
        ...page,
        // Not an HTML document, on a port with no state to compare: no read follows the settle,
        // so its own clock is all that refuses a late answer there.
        evaluate: (expression) =>
          burnedIn === 'settle'
            ? burn(Promise.resolve(JSON.stringify({ html: false })))
            : page.evaluate(expression),
        accessibilityTree: (request) => {
          const answer = page.accessibilityTree?.(request) ?? Promise.resolve([]);
          return burnedIn === 'tree' ? burn(answer) : answer;
        },
      };
      const refused = await startA11yRun(late, [], new Set(), 40)
        .check()
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(refused).toBeUltimateError('X_CDP_TIMEOUT');
    });
  }
});

describe('checkAllow', () => {
  test('no options is no exceptions', () => {
    expect(checkAllow(undefined)).toEqual([]);
  });

  test('every entry needs a role, a selector and a non-blank because', () => {
    const entry = { role: 'button', selector: '#x', because: 'icon-only, named by its tooltip' };
    expect(checkAllow({ allow: [entry] })).toEqual([entry]);
    for (const bad of [
      { ...entry, because: '' },
      { ...entry, because: '   ' },
      { ...entry, role: '' },
      { ...entry, selector: ' ' },
    ]) {
      expect(() => checkAllow({ allow: [bad] })).toThrow(/X_E2E_A11Y_VIOLATION/);
    }
  });
});
