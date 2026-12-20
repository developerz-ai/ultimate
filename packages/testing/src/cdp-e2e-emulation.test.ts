// A tab's emulation and its undo: what `restoreEmulation()` sends for each override a test left on
// the run's file tab — the viewport, scripting, touch — and that it sends nothing when none is.

import { describe, expect, test } from 'bun:test';
import type { CdpConnection, CdpResult } from '@ultimat3/scraping/cdp';
import { cdpE2eTab } from './cdp-e2e-page';

const recorded = () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const connection: CdpConnection = {
    send(method, params = {}): Promise<CdpResult> {
      calls.push({ method, params });
      return Promise.resolve({ result: {} });
    },
    once: () => Promise.resolve(true),
    on: () => () => undefined,
    close: () => undefined,
  };
  const used: string[] = [];
  const tab = cdpE2eTab({
    connection,
    sessionId: 'session-1',
    targetId: 'target-1',
    loadTimeoutMs: 100,
    offline: () => Promise.resolve(),
    audit: { navigated: () => Promise.resolve(), used: () => used.push('used'), closed: () => {} },
  });
  return { tab, calls, used };
};

describe('restoreEmulation', () => {
  test('a tab nothing overrode is left alone: no call, and the tab is not marked used', async () => {
    const { tab, calls, used } = recorded();
    await tab.restoreEmulation?.();
    expect(calls).toEqual([]);
    expect(used).toEqual([]);
  });

  test('undoes the viewport, scripting and touch a test left on, once each', async () => {
    const { tab, calls, used } = recorded();
    await tab.viewport?.({ width: 400, height: 800 });
    await tab.scripting(false);
    await tab.touchDrag({ x: 1, y: 1 }, { x: 2, y: 2 }, 1);
    calls.length = 0;
    used.length = 0;

    await tab.restoreEmulation?.();
    await tab.restoreEmulation?.();

    expect(calls).toEqual([
      { method: 'Emulation.clearDeviceMetricsOverride', params: {} },
      { method: 'Emulation.setScriptExecutionDisabled', params: { value: false } },
      { method: 'Emulation.setTouchEmulationEnabled', params: { enabled: false } },
    ]);
    // The reset runs before a test, not in one: the tab's audit is the test's calls only.
    expect(used).toEqual([]);
  });

  test('scripting turned back on by the test leaves nothing to undo', async () => {
    const { tab, calls } = recorded();
    await tab.scripting(false);
    await tab.scripting(true);
    calls.length = 0;
    await tab.restoreEmulation?.();
    expect(calls).toEqual([]);
  });

  test('touch is switched on again by the first drag after a restore', async () => {
    const { tab, calls } = recorded();
    await tab.touchDrag({ x: 1, y: 1 }, { x: 2, y: 2 }, 1);
    await tab.restoreEmulation?.();
    calls.length = 0;
    await tab.touchDrag({ x: 1, y: 1 }, { x: 2, y: 2 }, 1);
    expect(calls[0]).toEqual({
      method: 'Emulation.setTouchEmulationEnabled',
      params: { enabled: true, maxTouchPoints: 1 },
    });
  });
});
