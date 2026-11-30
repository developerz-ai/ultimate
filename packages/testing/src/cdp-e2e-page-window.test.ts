// A tab's window and its reload, over a fake connection: the exact `Emulation` call `viewport()`
// sends, zoom included, the sizes it refuses before sending anything, and `reload()` as the page
// reloading its own address. Split from `cdp-e2e-page.test.ts` by the 500-line ceiling.

import { describe, expect, test } from 'bun:test';
import type { CdpConnection, CdpResult } from '@ultimat3/scraping/cdp';
import { cdpE2eTab } from './cdp-e2e-page';

interface Call {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId: string | undefined;
}

const fakeConnection = (): { connection: CdpConnection; calls: Call[] } => {
  const calls: Call[] = [];
  const connection: CdpConnection = {
    send(method, params = {}, sessionId): Promise<CdpResult> {
      calls.push({ method, params, sessionId });
      return Promise.resolve({ result: {} });
    },
    once: () => Promise.resolve(true),
    on: () => () => undefined,
    close: () => undefined,
  };
  return { connection, calls };
};

const tabOn = (connection: CdpConnection) =>
  cdpE2eTab({
    connection,
    sessionId: 'session-1',
    targetId: 'target-1',
    loadTimeoutMs: 100,
    offline: () => Promise.resolve(),
  });

describe('cdpE2eTab · window and reload', () => {
  test('reload() is the page reloading its own address, never a navigate to the last goto', async () => {
    const { connection, calls } = fakeConnection();
    const page = tabOn(connection);

    await page.reload();

    const methods = calls.map((call) => call.method);
    expect(methods).toContain('Page.reload');
    expect(methods).not.toContain('Page.navigate');
  });

  test('viewport() is THIS tab’s window, and zoom lays it out at fewer CSS px', async () => {
    const { connection, calls } = fakeConnection();
    const page = tabOn(connection);

    await page.viewport?.({ width: 1280, height: 800 });
    await page.viewport?.({ width: 1280, height: 800, zoom: 2 });

    expect(calls.map((call) => [call.method, call.params, call.sessionId] as const)).toEqual([
      [
        'Emulation.setDeviceMetricsOverride',
        { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        'session-1',
      ],
      [
        'Emulation.setDeviceMetricsOverride',
        { width: 640, height: 400, deviceScaleFactor: 2, mobile: false },
        'session-1',
      ],
    ]);
  });

  test('a tiny window at a high zoom is still one CSS px wide, never an override turned off', async () => {
    const { connection, calls } = fakeConnection();
    await tabOn(connection).viewport?.({ width: 1, height: 800, zoom: 5 });
    expect(calls[0]?.params).toEqual({
      width: 1,
      height: 160,
      deviceScaleFactor: 5,
      mobile: false,
    });
  });

  test('a viewport no window has refuses by name, before anything is sent', async () => {
    const { connection, calls } = fakeConnection();
    const page = tabOn(connection);
    for (const size of [
      { width: 0, height: 800 },
      { width: 1280.5, height: 800 },
      { width: 1280, height: 20_000 },
      { width: 1280, height: 800, zoom: 0 },
      { width: 1280, height: 800, zoom: Number.NaN },
    ]) {
      expect(await page.viewport?.(size).catch((error: unknown) => error)).toBeUltimateError(
        'X_CDP_CALL_FAILED',
      );
    }
    expect(calls).toEqual([]);
  });
});
