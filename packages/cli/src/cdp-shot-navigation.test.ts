// When `goto` is done, over the fake wire `cdp-shot-driver.test.ts` uses: at the load of the page it
// asked for. The same wait in a real Chrome is `e2e/cdp-shot-navigation.e2e.test.ts`.
import { describe, expect, spyOn, test } from 'bun:test';
import {
  type Answer,
  attach,
  DROPPED,
  evaluating,
  opened,
  refusal,
  testClock,
} from './cdp-shot-wire-fixture';

const HOME = 'http://localhost:3000';

/** A page whose document always reads `complete`, as the one being left does. */
const leaving = (navigate: Answer, timeoutMs = 1_000) =>
  opened(
    (call) =>
      call.method === 'Page.navigate'
        ? navigate(call)
        : evaluating((e) => (e === 'location.href' ? `${HOME}/in` : 'complete'))(call),
    { timeoutMs },
  );

type Wire = Awaited<ReturnType<typeof leaving>>['wire'];
const started = (wire: Wire, path: string, loaderId: string) =>
  wire.emit('Page.frameStartedNavigating', {
    url: `${HOME}${path}`,
    loaderId,
    navigationType: 'differentDocument',
  });
const committed = (wire: Wire, loaderId: string, parentId?: string) =>
  wire.emit('Page.frameNavigated', { frame: { loaderId, ...(parentId ? { parentId } : {}) } });
const load = (wire: Wire) => wire.emit('Page.loadEventFired', {});

/** Whether `going` is over once every promise behind it has had its turn. */
const over = async (going: Promise<unknown>): Promise<boolean> => {
  const open = Symbol('open');
  await Bun.sleep(0);
  return (await Promise.race([going, Bun.sleep(0).then(() => open)])) !== open;
};

describe('unit · a wait across a navigation', () => {
  const REPLACED = 'Inspected target navigated or closed';
  const found = JSON.stringify([
    {
      ...{ tag: 'p', attrs: [['id', 'old']], text: 'old', value: '' },
      ...{ visible: true, enabled: true, hitTarget: true },
      box: { x: 10, y: 20, width: 100, height: 40 },
    },
  ]);

  /** A page whose first questions are refused as `first` says, and whose tab is `there` or not. */
  const replaced = (first: readonly string[], there = true) => {
    const refusals = [...first];
    return opened((call) => {
      if (call.method === 'Target.getTargetInfo') {
        // Of this very tab: another one's answer says nothing about it.
        const isIts = call.sessionId === 'S1';
        return there && isIts ? { targetInfo: {} } : refusal('Session with given id not found.');
      }
      const said = call.method === 'Runtime.evaluate' ? refusals.shift() : undefined;
      return said === undefined ? evaluating(() => found)(call) : refusal(said);
    });
  };
  const asked = ({ wire }: Awaited<ReturnType<typeof replaced>>) =>
    wire.methods().filter((method) => method === 'Runtime.evaluate').length;

  // A click that leads on, then the wait for what is there: the question met the page on its way.
  test.each([
    REPLACED,
    'Execution context was destroyed.',
    'Cannot find context with specified id',
  ])('a question refused as "%s" is asked again on the page that came', async (said) => {
    const session = await replaced([said]);
    const element = await session.page.waitFor('#old', { state: 'attached' });
    expect(element.tag).toBe('p');
    expect(asked(session)).toBe(2);
  });

  test('a closed tab says the same, and is refused at once', async () => {
    const session = await replaced([REPLACED], false);
    const error = await session.page.waitFor('#old').catch((thrown: unknown) => thrown);
    expect(error).toBeUltimateError('X_CDP_CALL_FAILED');
    expect(String(error)).toContain(REPLACED);
    expect(asked(session)).toBe(1);
  });

  test('any other refusal is no navigation, and the tab is not asked for', async () => {
    const session = await replaced(['Internal error']);
    const error = await session.page.waitFor('#old').catch((thrown: unknown) => thrown);
    expect(error).toBeUltimateError('X_CDP_CALL_FAILED');
    expect(asked(session)).toBe(1);
    expect(session.wire.methods()).not.toContain('Target.getTargetInfo');
  });

  test('what the page itself throws is no navigation, whatever it says', async () => {
    const selector = 'Execution context was destroyed [';
    const thrown = {
      exceptionDetails: {
        text: 'Uncaught',
        exception: { description: `"${selector}" is no selector` },
      },
    };
    const session = await opened((call) =>
      call.method === 'Runtime.evaluate' ? thrown : attach(call),
    );
    const error = await session.page.waitFor(selector).catch((caught: unknown) => caught);
    expect(error).toBeUltimateError('X_CDP_CALL_FAILED');
    expect(asked(session)).toBe(1);
  });

  test('a click whose scroll met the page on its way presses once, on the page that came', async () => {
    const session = await replaced([REPLACED]);
    await session.page.click('#old');
    const pressed = session.wire.calls.filter(({ params }) => params['type'] === 'mousePressed');
    expect(pressed).toHaveLength(1);
    // The scroll that was refused, then a scroll and a question, twice: it has to stand still.
    expect(asked(session)).toBe(5);
  });
});

describe('unit · navigation', () => {
  test('goto waits for the load of its document and reads back where the page landed', async () => {
    const { page, wire } = await leaving(() => ({ loaderId: 'L1' }));
    const going = page.goto(HOME);
    await Bun.sleep(0);
    committed(wire, 'L1');
    expect(await over(going)).toBe(false);
    load(wire);
    await going;
    expect(page.url()).toBe(`${HOME}/in`);
  });

  test.each([
    ['named by the reply', () => ({ loaderId: 'L2' })],
    ['named by its start, the reply dropped', () => DROPPED],
  ])('a load of the page being left is not its load: %s', async (_name, reply) => {
    const { page, wire } = await leaving(reply);
    const going = page.goto(`${HOME}/next`);
    // A click of the page being left commits and loads after the send, before `/next` starts.
    started(wire, '/old', 'L1');
    committed(wire, 'L1');
    load(wire);
    expect(await over(going)).toBe(false);
    started(wire, '/next', 'L2');
    load(wire);
    // Neither is a frame of it.
    committed(wire, 'L2', 'main');
    load(wire);
    expect(await over(going)).toBe(false);
    committed(wire, 'L2');
    load(wire);
    expect(await over(going)).toBe(true);
  });

  test.each([
    ['of the page itself, after it was named', ['L2', 'L3']],
    ['of the page being left, before it', ['L3', 'L2']],
  ])('a frame that loads the same address is not the page: %s', async (_name, starts) => {
    const { page, wire } = await leaving(() => DROPPED);
    const going = page.goto(`${HOME}/next`);
    for (const loaderId of starts) started(wire, '/next', loaderId);
    committed(wire, 'L3', 'main');
    load(wire);
    expect(await over(going)).toBe(false);
    committed(wire, 'L2');
    load(wire);
    expect(await over(going)).toBe(true);
  });

  // No start said whose it was: a redirect by the browser itself starts under another address.
  test('a page that was there before the reply named it is done at the reply', async () => {
    const reply = Promise.withResolvers<Record<string, unknown>>();
    const { page, wire } = await leaving(() => reply.promise);
    const going = page.goto(`${HOME}/next`);
    await Bun.sleep(0);
    committed(wire, 'L2');
    load(wire);
    expect(await over(going)).toBe(false);
    reply.resolve({ loaderId: 'L2' });
    expect(await over(going)).toBe(true);
  });

  test('a page that moves on while it loads is done at the load of the one it moved to', async () => {
    const { page, wire } = await leaving(() => ({ loaderId: 'L2' }));
    const going = page.goto(`${HOME}/next`);
    started(wire, '/next', 'L2');
    committed(wire, 'L2');
    started(wire, '/after', 'L3');
    committed(wire, 'L3');
    load(wire);
    expect(await over(going)).toBe(true);
  });

  test('a move within the document is done at the reply: no load comes', async () => {
    const { page, wire } = await leaving(() => ({ frameId: 'main' }));
    // Nor is one waited for: its timer would be left running to the end of the wait.
    const waits = spyOn(wire.connection, 'once');
    expect(await over(page.goto(`${HOME}/in#end`))).toBe(true);
    expect(waits).not.toHaveBeenCalled();
  });

  test('a page that never came is a timeout, however complete the one still there is', async () => {
    const { page, wire } = await leaving(() => ({ loaderId: 'L2' }), 20);
    const going = page.goto(`${HOME}/next`).catch((e: unknown) => e);
    started(wire, '/next', 'L2');
    load(wire);
    expect(await going).toBeUltimateError('X_CDP_TIMEOUT');
  });

  test('a page that hangs is its own timeout, and is asked nothing more', async () => {
    const { page, wire } = await opened(
      (call) => {
        if (call.method === 'Page.navigate') return { loaderId: 'L2' };
        return call.method === 'Runtime.evaluate' ? DROPPED : attach(call);
      },
      // real-clock: the wait's own timers end it, and what is left is read off the same clock.
      { timeoutMs: 20, clock: { ...testClock(), monotonic: () => performance.now() } },
    );
    const error = await page.goto(`${HOME}/next`).catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_CDP_TIMEOUT');
    expect((error as { cause: string }).cause).toContain(`Page.navigate to ${HOME}/next`);
    expect(wire.methods()).not.toContain('Runtime.evaluate');
  });

  test('a page nothing names is a timeout: the complete document may be the one left', async () => {
    const { page, wire } = await leaving(() => DROPPED, 20);
    const going = page.goto(`${HOME}/next`).catch((e: unknown) => e);
    await Bun.sleep(0);
    committed(wire, 'L1');
    load(wire);
    expect(await going).toBeUltimateError('X_CDP_TIMEOUT');
  });

  test('a browser that goes away while the page loads is said at once, as itself', async () => {
    const { page, wire } = await leaving(() => ({ loaderId: 'L2' }), 60_000);
    const going = page.goto(`${HOME}/next`).catch((e: unknown) => e);
    expect(await over(going)).toBe(false);
    wire.connection.close();
    expect(await going).toBeUltimateError('X_CDP_CALL_FAILED');
  });

  test('a page still loading when the wait is over is a timeout', async () => {
    const { page } = await opened(evaluating(() => 'interactive'));
    const error = await page.goto(`${HOME}/next`).catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_CDP_TIMEOUT');
  });

  test('an errorText on the navigate reply is a refusal naming the url', async () => {
    const { page } = await opened((call) =>
      call.method === 'Page.navigate' ? { errorText: 'net::ERR_CONNECTION_REFUSED' } : attach(call),
    );
    const error = await page.goto('http://localhost:1/').catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_CDP_CALL_FAILED');
    expect((error as { cause: string }).cause).toContain('ERR_CONNECTION_REFUSED');
  });
});
