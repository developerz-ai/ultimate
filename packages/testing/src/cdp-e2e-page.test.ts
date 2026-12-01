// One tab, over a fake connection. What this proves that a real browser cannot prove cheaply:
// the exact CDP calls each port method makes, and the two refusals — an expression that threw in
// the page, and a selector nothing matches. Attaching the tab is the session's
// (`cdp-e2e-session.test.ts`).

import { describe, expect, test } from 'bun:test';
import type { CdpConnection, CdpResult } from '@ultimat3/scraping/cdp';
import { CdpCallFailedError } from '@ultimat3/scraping/cdp';
import type { E2eTab } from './cdp-e2e-page';
import { cdpE2eTab, FULL_AX_TREE } from './cdp-e2e-page';
import { pointerProbe } from './cdp-pointer-probe';

interface Call {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId: string | undefined;
}

/** A connection whose answers the test writes, and whose calls it reads back. */
const fakeConnection = (
  answers: Record<string, Record<string, unknown>> = {},
): { connection: CdpConnection; calls: Call[] } => {
  const calls: Call[] = [];
  const connection: CdpConnection = {
    send(method, params = {}, sessionId): Promise<CdpResult> {
      calls.push({ method, params, sessionId });
      const answer =
        method === 'Target.createTarget'
          ? { targetId: 'target-1' }
          : method === 'Target.attachToTarget'
            ? { sessionId: 'session-1' }
            : answers[`${method}:${String(params['expression'] ?? '')}`];
      return Promise.resolve({ result: answer ?? {} });
    },
    once: () => Promise.resolve(true),
    on: () => () => undefined,
    close: () => undefined,
  };
  return { connection, calls };
};

const value = (raw: unknown): Record<string, unknown> => ({ result: { value: raw } });

/** A tab on the fake connection, as the session hands one out. `offline` is recorded, not sent. */
const tabOn = (connection: CdpConnection, offline: boolean[] = []): E2eTab =>
  cdpE2eTab({
    connection,
    sessionId: 'session-1',
    targetId: 'target-1',
    loadTimeoutMs: 100,
    offline: (enabled) => {
      offline.push(enabled);
      return Promise.resolve();
    },
  });

describe('cdpE2eTab', () => {
  test('url() starts at the tab’s own url and follows a navigation', async () => {
    const { connection } = fakeConnection({
      'Runtime.evaluate:location.href': { result: { value: 'http://app.test/feed' } },
    });
    const page = tabOn(connection);

    expect(page.url()).toBe('about:blank');
    await page.goto('http://app.test/feed');

    expect(page.url()).toBe('http://app.test/feed');
  });

  test('the in-page load wait always answers before the CDP call deadline does', async () => {
    // The wait after `Page.navigate` ran its own `setTimeout` for the WHOLE load budget, which is
    // also the connection's per-call deadline — so a page that never fired `load` was reported as
    // "Runtime.evaluate did not answer" (`X_CDP_TIMEOUT`) instead of reaching the assertion after
    // the navigation, which the comment on that wait says is the point of resolving at all.
    const { connection, calls } = fakeConnection();
    await tabOn(connection).goto('http://app.test/slow');

    const wait = calls.find(
      (call) =>
        call.method === 'Runtime.evaluate' && String(call.params['expression']).includes('load'),
    );
    const timer = /setTimeout\(done, (\d+)\)/.exec(String(wait?.params['expression']));
    expect(timer).not.toBeNull();
    expect(Number(timer?.[1])).toBeLessThan(100);
  });

  test('a navigation the browser refuses is reported with the browser’s own errorText', async () => {
    const calls: Call[] = [];
    const connection: CdpConnection = {
      send(method, params = {}, sessionId): Promise<CdpResult> {
        calls.push({ method, params, sessionId });
        if (method === 'Target.createTarget') return Promise.resolve({ result: { targetId: 't' } });
        if (method === 'Target.attachToTarget') {
          return Promise.resolve({ result: { sessionId: 's' } });
        }
        if (method === 'Page.navigate') {
          return Promise.resolve({ result: { errorText: 'net::ERR_CONNECTION_REFUSED' } });
        }
        return Promise.resolve({ result: {} });
      },
      // False, because an unreachable host loads no page and fires no load event — which is the
      // only configuration in which the navigate reply is the thing that answers.
      once: () => Promise.resolve(false),
      on: () => () => undefined,
      close: () => undefined,
    };
    const page = tabOn(connection);

    const thrown = await page.goto('http://nothing.test/').catch((error: unknown) => error);

    expect((thrown as { code?: string }).code).toBe('X_CDP_CALL_FAILED');
    expect((thrown as { cause?: string }).cause).toContain('ERR_CONNECTION_REFUSED');
  });

  test('evaluate returns the page’s value by value', async () => {
    const { connection } = fakeConnection({ 'Runtime.evaluate:document.title': value('Feed') });
    const page = tabOn(connection);

    expect(await page.evaluate('document.title')).toBe('Feed');
  });

  test('an expression that threw in the page is a coded refusal, not an undefined value', async () => {
    const connection: CdpConnection = {
      send(method): Promise<CdpResult> {
        if (method === 'Target.createTarget') return Promise.resolve({ result: { targetId: 't' } });
        if (method === 'Target.attachToTarget') {
          return Promise.resolve({ result: { sessionId: 's' } });
        }
        if (method === 'Runtime.evaluate') {
          return Promise.resolve({
            result: { exceptionDetails: { text: 'ReferenceError: nope is not defined' } },
          });
        }
        return Promise.resolve({ result: {} });
      },
      once: () => Promise.resolve(true),
      on: () => () => undefined,
      close: () => undefined,
    };
    const page = tabOn(connection);

    const thrown = await page.evaluate('nope').catch((error: unknown) => error);

    expect((thrown as { code?: string }).code).toBe('X_CDP_CALL_FAILED');
    expect((thrown as { cause?: string }).cause).toContain('nope is not defined');
  });

  test('click refuses a selector the page has no element for', async () => {
    const { connection } = fakeConnection();
    const page = tabOn(connection);

    const thrown = await page.click('#missing').catch((error: unknown) => error);

    expect((thrown as { code?: string }).code).toBe('X_CDP_CALL_FAILED');
    expect((thrown as { cause?: string }).cause).toContain('no element');
  });

  test('offline() is the session’s switch, forwarded — never a page-only condition', async () => {
    const { connection } = fakeConnection();
    const recorded: boolean[] = [];
    const page = tabOn(connection, recorded);

    await page.offline(true);
    await page.offline(false);

    expect(recorded).toEqual([true, false]);
  });

  test('scripting() is THIS tab’s switch: script execution disabled, then enabled again', async () => {
    const { connection, calls } = fakeConnection();
    const page = tabOn(connection);

    await page.scripting(false);
    await page.scripting(true);

    expect(
      calls.map((call) => [call.method, call.params['value'], call.sessionId] as const),
    ).toEqual([
      ['Emulation.setScriptExecutionDisabled', true, 'session-1'],
      ['Emulation.setScriptExecutionDisabled', false, 'session-1'],
    ]);
  });

  test('pointerClick moves, presses and releases at the element centre; a missing one refuses', async () => {
    const { connection, calls } = fakeConnection({
      [`Runtime.evaluate:${pointerProbe('#go', 100)}`]: value({ at: [40, 12] }),
    });
    const page = tabOn(connection);
    await page.pointerClick('#go');
    expect(
      calls
        .filter((call) => call.method === 'Input.dispatchMouseEvent')
        .map((call) => [
          call.params['type'],
          call.params['x'],
          call.params['y'],
          call.params['button'],
        ]),
    ).toEqual([
      ['mouseMoved', 40, 12, 'none'],
      ['mousePressed', 40, 12, 'left'],
      ['mouseReleased', 40, 12, 'left'],
    ]);
    const thrown = await page.pointerClick('#missing').catch((error: unknown) => error);
    expect((thrown as { code?: string }).code).toBe('X_CDP_CALL_FAILED');
  });

  test('the pointer probe is evaluated with awaitPromise, or CDP would answer the promise itself', async () => {
    const { connection, calls } = fakeConnection({
      [`Runtime.evaluate:${pointerProbe('#go', 100)}`]: value({ at: [40, 12] }),
    });
    await tabOn(connection).pointerClick('#go');
    const probe = calls.find(
      (call) =>
        call.method === 'Runtime.evaluate' &&
        call.params['expression'] === pointerProbe('#go', 100),
    );
    expect(probe?.params['awaitPromise']).toBe(true);
    expect(probe?.params['returnByValue']).toBe(true);
  });

  /** A tab whose probe answers come from `answers`, in order, the last one repeating. */
  const scriptedProbe = (answers: readonly unknown[]) => {
    const { calls, connection: base } = fakeConnection();
    let asked = 0;
    const connection: CdpConnection = {
      ...base,
      send(method, params = {}, sessionId) {
        if (method === 'Runtime.evaluate' && params['expression'] === pointerProbe('#go', 100)) {
          calls.push({ method, params, sessionId });
          const answer = answers[Math.min(asked, answers.length - 1)];
          asked += 1;
          return Promise.resolve({ result: { result: { value: answer } } });
        }
        return base.send(method, params, sessionId);
      },
    };
    const moves = () =>
      calls
        .filter((call) => call.method === 'Input.dispatchMouseEvent')
        .map((call) => [call.params['type'], call.params['x'], call.params['y']]);
    return { page: tabOn(connection), moves };
  };

  test('a menu that opens when the pointer arrives moves the press to where the target now is', async () => {
    // The first aim is covered by a menu the move itself opens; the page then offers a new point.
    const { page, moves } = scriptedProbe([{ at: [40, 12] }, { at: [40, 80] }, { at: [40, 80] }]);
    await page.pointerClick('#go');
    expect(moves()).toEqual([
      ['mouseMoved', 40, 12],
      ['mouseMoved', 40, 80],
      ['mousePressed', 40, 80],
      ['mouseReleased', 40, 80],
    ]);
  });

  test('a menu that covers the target after the move refuses, and nothing is pressed', async () => {
    const { page, moves } = scriptedProbe([{ at: [40, 12] }, { blocked: 'covered by <ul#menu>' }]);
    const thrown = await page.pointerClick('#go').catch((error: unknown) => error);
    expect((thrown as { code?: string }).code).toBe('X_CDP_TIMEOUT');
    expect(String(thrown)).toContain('covered by <ul#menu>');
    expect(moves().map((move) => move[0])).toEqual(['mouseMoved']);
  });

  test('a position that keeps changing as the pointer reaches it is refused, not pressed', async () => {
    const { page, moves } = scriptedProbe([
      { at: [1, 1] },
      { at: [2, 2] },
      { at: [3, 3] },
      { at: [4, 4] },
    ]);
    const thrown = await page.pointerClick('#go').catch((error: unknown) => error);
    expect((thrown as { code?: string }).code).toBe('X_CDP_TIMEOUT');
    expect(moves().some((move) => move[0] === 'mousePressed')).toBe(false);
  });

  test('pointerClick presses nothing for a target that never clears, and names what covers it', async () => {
    const { connection, calls } = fakeConnection({
      [`Runtime.evaluate:${pointerProbe('#go', 100)}`]: value({
        blocked: 'covered by <div#overlay.veil>',
      }),
    });
    const thrown = await tabOn(connection)
      .pointerClick('#go')
      .catch((error: unknown) => error);
    expect((thrown as { code?: string }).code).toBe('X_CDP_TIMEOUT');
    expect(String(thrown)).toContain('covered by <div#overlay.veil>');
    expect(calls.some((call) => call.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  test('touchDrag is one finger: touch on once, a start, every step, an end — trusted input', async () => {
    const { connection, calls } = fakeConnection();
    const page = tabOn(connection);
    await page.touchDrag({ x: 10, y: 20 }, { x: 50, y: 100 }, 4);
    await page.touchDrag({ x: 0, y: 0 }, { x: 0, y: 8 }, 1);
    const emulation = calls.filter((call) => call.method === 'Emulation.setTouchEmulationEnabled');
    expect(emulation.map((call) => [call.params['enabled'], call.sessionId])).toEqual([
      [true, 'session-1'],
    ]);
    const touches = calls
      .filter((call) => call.method === 'Input.dispatchTouchEvent')
      .map((call) => [
        call.params['type'],
        (call.params['touchPoints'] as readonly { x: number; y: number }[]).map((p) => [p.x, p.y]),
      ]);
    expect(touches.slice(0, 6)).toEqual([
      ['touchStart', [[10, 20]]],
      ['touchMove', [[20, 40]]],
      ['touchMove', [[30, 60]]],
      ['touchMove', [[40, 80]]],
      ['touchMove', [[50, 100]]],
      ['touchEnd', []],
    ]);
    expect(touches).toHaveLength(9);
    const thrown = await page
      .touchDrag({ x: 0, y: 0 }, { x: 1, y: 1 }, 0)
      .catch((error: unknown) => error);
    expect((thrown as { code?: string }).code).toBe('X_CDP_CALL_FAILED');
  });

  test('press sends a key down and up the way a keyboard does; an unknown name refuses', async () => {
    const { connection, calls } = fakeConnection();
    const page = tabOn(connection);
    await page.press('Tab');
    await page.press('a');
    await page.press('Enter');
    await page.press('7');
    const keys = calls
      .filter((call) => call.method === 'Input.dispatchKeyEvent')
      .map((call) => [
        call.params['type'],
        call.params['key'],
        call.params['code'],
        call.params['windowsVirtualKeyCode'],
        call.params['text'],
        call.sessionId,
      ]);
    // A key that types sends `keyDown` WITH its text, as a keyboard does: Chrome raises the
    // character event from it, and a focused submit button submits on Enter (`'\r'`) only then.
    expect(keys).toEqual([
      ['rawKeyDown', 'Tab', 'Tab', 9, undefined, 'session-1'],
      ['keyUp', 'Tab', 'Tab', 9, undefined, 'session-1'],
      ['keyDown', 'a', 'KeyA', 65, 'a', 'session-1'],
      ['keyUp', 'a', 'KeyA', 65, undefined, 'session-1'],
      ['keyDown', 'Enter', 'Enter', 13, '\r', 'session-1'],
      ['keyUp', 'Enter', 'Enter', 13, undefined, 'session-1'],
      ['keyDown', '7', 'Digit7', 55, '7', 'session-1'],
      ['keyUp', '7', 'Digit7', 55, undefined, 'session-1'],
    ]);
    const thrown = await page.press('Hyper').catch((error: unknown) => error);
    expect((thrown as { code?: string }).code).toBe('X_CDP_CALL_FAILED');
  });

  test('waitFor refuses by name when the expression never holds', async () => {
    const { connection } = fakeConnection({
      'Runtime.evaluate:Boolean(window.ready)': value(false),
    });
    const thrown = await tabOn(connection)
      .waitFor('window.ready', 'the ready flag', 150)
      .catch((error: unknown) => error);

    expect((thrown as { code?: string }).code).toBe('X_CDP_TIMEOUT');
    expect((thrown as { cause?: string }).cause).toContain('the ready flag');
  });

  test('waitFor keeps polling through a document that throws mid-navigation', async () => {
    // A click that navigates leaves the poll reading a document whose `<body>` has not been parsed
    // yet: `document.body.textContent` throws there, the evaluate came back as `Uncaught`, and the
    // wait refused as X_CDP_CALL_FAILED although the very next poll would have held.
    let polls = 0;
    const connection: CdpConnection = {
      send(): Promise<CdpResult> {
        polls += 1;
        return Promise.resolve({
          result:
            polls === 1 ? { exceptionDetails: { text: 'Uncaught' } } : { result: { value: true } },
        });
      },
      once: () => Promise.resolve(true),
      on: () => () => undefined,
      close: () => undefined,
    };

    await tabOn(connection).waitFor('document.body.textContent', 'the page', 1_000);
    expect(polls).toBe(2);
  });

  // #774: a poll whose `Runtime.evaluate` is in flight when the document commits is refused by
  // Chrome itself — measured 30/30 on an evaluate pending across `location.assign` — and the wait
  // died on the one navigation it was written to wait out.
  test.each([
    'Inspected target navigated or closed',
    'Execution context was destroyed.',
    'Cannot find context with specified id',
  ])('waitFor keeps polling through a poll the browser refused as "%s"', async (detail) => {
    let polls = 0;
    const asked: string[] = [];
    const connection: CdpConnection = {
      send(method): Promise<CdpResult> {
        asked.push(method);
        if (method !== 'Runtime.evaluate') return Promise.resolve({ result: { targetInfo: {} } });
        polls += 1;
        return polls === 1
          ? Promise.reject(new CdpCallFailedError({ method: 'call 7', detail }))
          : Promise.resolve({ result: { result: { value: true } } });
      },
      once: () => Promise.resolve(true),
      on: () => () => undefined,
      close: () => undefined,
    };

    await tabOn(connection).waitFor('document.title === "B"', 'B', 1_000);
    expect(polls).toBe(2);
    expect(asked).toEqual(['Runtime.evaluate', 'Target.getTargetInfo', 'Runtime.evaluate']);
  });

  test('a CLOSED tab still refuses at once: the same refusal, and no target behind it', async () => {
    let polls = 0;
    const connection: CdpConnection = {
      send(method): Promise<CdpResult> {
        if (method === 'Target.getTargetInfo') {
          return Promise.reject(
            new CdpCallFailedError({ method: 'call 8', detail: 'No target with given id found' }),
          );
        }
        polls += 1;
        return Promise.reject(
          new CdpCallFailedError({
            method: 'call 7',
            detail: 'Inspected target navigated or closed',
          }),
        );
      },
      once: () => Promise.resolve(true),
      on: () => () => undefined,
      close: () => undefined,
    };
    const thrown = await tabOn(connection)
      .waitFor('window.ready', 'the ready flag', 5_000)
      .catch((error: unknown) => error);

    expect(polls).toBe(1);
    expect((thrown as { code?: string }).code).toBe('X_CDP_CALL_FAILED');
    expect((thrown as { cause?: string }).cause).toContain('Inspected target navigated or closed');
  });

  test('any other refusal is not a navigation: it still refuses at once', async () => {
    let polls = 0;
    const connection: CdpConnection = {
      send(): Promise<CdpResult> {
        polls += 1;
        return Promise.reject(
          new CdpCallFailedError({
            method: 'call 7',
            detail: 'the CDP connection is already closed',
          }),
        );
      },
      once: () => Promise.resolve(true),
      on: () => () => undefined,
      close: () => undefined,
    };
    const thrown = await tabOn(connection)
      .waitFor('window.ready', 'the ready flag', 5_000)
      .catch((error: unknown) => error);

    expect(polls).toBe(1);
    expect((thrown as { cause?: string }).cause).toContain('already closed');
  });

  test('a waitFor whose expression ALWAYS throws still refuses, naming what it threw', async () => {
    const connection: CdpConnection = {
      send: () =>
        Promise.resolve({ result: { exceptionDetails: { text: 'ReferenceError: nope' } } }),
      once: () => Promise.resolve(true),
      on: () => () => undefined,
      close: () => undefined,
    };
    const thrown = await tabOn(connection)
      .waitFor('nope', 'the flag', 150)
      .catch((error: unknown) => error);

    expect((thrown as { code?: string }).code).toBe('X_CDP_TIMEOUT');
    expect((thrown as { cause?: string }).cause).toContain('ReferenceError: nope');
  });

  test('indexedDbNames answers the page’s own list, and [] for anything else', async () => {
    const listing =
      '(async () => (await indexedDB.databases()).map((db) => db.name ?? "").sort())()';
    const { connection } = fakeConnection({ [`Runtime.evaluate:${listing}`]: value(['a', 'b']) });
    expect(await tabOn(connection).indexedDbNames()).toEqual(['a', 'b']);
    expect(await tabOn(fakeConnection().connection).indexedDbNames()).toEqual([]);
  });

  test('accessibilityTree reads the whole tree once and describes only the nodes asked for', async () => {
    const tree = {
      nodes: [
        {
          ignored: false,
          role: { type: 'role', value: 'button' },
          name: { value: '' },
          backendDOMNodeId: 7,
        },
        {
          ignored: false,
          role: { type: 'role', value: 'link' },
          name: { value: 'Y' },
          backendDOMNodeId: 8,
        },
      ],
    };
    const { connection, calls } = fakeConnection({
      [`${FULL_AX_TREE}:`]: tree,
      'DOM.resolveNode:': { object: { objectId: 'obj-7' } },
      'Runtime.callFunctionOn:': value(
        JSON.stringify({ html: '<button></button>', matches: ['#x'] }),
      ),
    });
    const nodes = await tabOn(connection).accessibilityTree({
      describe: (node) => node.name === '',
      selectors: ['#x'],
    });

    expect(nodes.map((node) => [node.role, node.roleType, node.html, node.matches])).toEqual([
      ['button', 'role', '<button></button>', ['#x']],
      ['link', 'role', undefined, undefined],
    ]);
    expect(calls.map((call) => call.method)).toEqual([
      FULL_AX_TREE,
      'DOM.resolveNode',
      'Runtime.callFunctionOn',
      'Runtime.releaseObjectGroup',
    ]);
    expect(calls[1]?.params['backendNodeId']).toBe(7);
    expect(calls[2]?.params['arguments']).toEqual([{ value: ['#x'] }]);
    expect(calls.every((call) => call.sessionId === 'session-1')).toBe(true);
  });
});
