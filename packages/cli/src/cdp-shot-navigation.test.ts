// When `goto` is done, over the fake wire `cdp-shot-driver.test.ts` uses: at the load of the page it
// asked for. The same wait in a real Chrome is `e2e/cdp-shot.e2e.test.ts`.
import { describe, expect, test } from 'bun:test';
import { cdpShotDriver } from './cdp-shot-driver';
import { attach, evaluating, fakeWire, init, opened } from './cdp-shot-wire-fixture';

describe('unit · navigation', () => {
  test('goto waits for the load event and reads back where the page landed', async () => {
    const wire = fakeWire(
      evaluating((e) => (e === 'location.href' ? 'http://localhost:3000/in' : 'complete')),
    );
    const driver = cdpShotDriver({
      executablePath: '/c',
      launch: async () => ({ connection: wire.connection, close: async () => undefined }),
    });
    const { page } = await driver.open(init());
    const going = page.goto('http://localhost:3000/');
    await Bun.sleep(0);
    wire.emit('Page.loadEventFired', {});
    await going;
    expect(page.url()).toBe('http://localhost:3000/in');
  });

  test('a load event an earlier page was still owed is not this page`s own', async () => {
    // The event names no document: the one asked for is still loading, and the wait says so.
    const { page, wire } = await opened(evaluating(() => 'interactive'));
    const going = page.goto('http://localhost:3000/next').catch((e: unknown) => e);
    await Bun.sleep(0);
    wire.emit('Page.loadEventFired', {});
    expect(await going).toBeUltimateError('X_CDP_TIMEOUT');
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
