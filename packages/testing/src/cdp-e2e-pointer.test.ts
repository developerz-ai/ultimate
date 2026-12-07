// `pointerClick` on one tab, over a fake connection: the CDP calls it makes, the actionability
// probe it evaluates, and how it re-aims or refuses when the pointer's own move changes the page.
// Split from `cdp-e2e-page.test.ts`, which crossed the 500-line ceiling. The in-page rule itself is
// `cdp-pointer-probe.test.ts`.

import { describe, expect, test } from 'bun:test';
import type { CdpConnection, CdpResult } from '@ultimat3/scraping/cdp';
import type { E2eTab } from './cdp-e2e-page';
import { cdpE2eTab } from './cdp-e2e-page';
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

const tabOn = (connection: CdpConnection): E2eTab =>
  cdpE2eTab({
    connection,
    sessionId: 'session-1',
    targetId: 'target-1',
    loadTimeoutMs: 100,
    offline: () => Promise.resolve(),
  });

/** Every probe of `#go` on a 100 ms budget starts like this; its last argument is the preferred point. */
const PROBE_HEAD = pointerProbe('#go', 100).slice(0, -'null)'.length);

describe('cdpE2eTab pointerClick', () => {
  /** A tab whose probe answers come from `answers`, in order, the last one repeating. */
  const scriptedProbe = (answers: readonly unknown[]) => {
    const { calls, connection: base } = fakeConnection();
    let asked = 0;
    const connection: CdpConnection = {
      ...base,
      send(method, params = {}, sessionId) {
        if (method === 'Runtime.evaluate' && String(params['expression']).startsWith(PROBE_HEAD)) {
          calls.push({ method, params, sessionId });
          const answer = answers[Math.min(asked, answers.length - 1)];
          asked += 1;
          return Promise.resolve({ result: { result: { value: answer } } });
        }
        return base.send(method, params, sessionId);
      },
    };
    const probes = () =>
      calls
        .filter((call) => call.method === 'Runtime.evaluate')
        .map((call) => String(call.params['expression']))
        .filter((expression) => expression.startsWith(PROBE_HEAD));
    const moves = () =>
      calls
        .filter((call) => call.method === 'Input.dispatchMouseEvent')
        .map((call) => [call.params['type'], call.params['x'], call.params['y']]);
    return { page: tabOn(connection), moves, probes, calls };
  };

  test('pointerClick moves, presses and releases at the element centre; a missing one refuses', async () => {
    const { page, calls } = scriptedProbe([{ at: [40, 12] }]);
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
    const { page, calls } = scriptedProbe([{ at: [40, 12] }]);
    await page.pointerClick('#go');
    const probe = calls.find(
      (call) =>
        call.method === 'Runtime.evaluate' &&
        String(call.params['expression']).startsWith(PROBE_HEAD),
    );
    expect(probe?.params['awaitPromise']).toBe(true);
    expect(probe?.params['returnByValue']).toBe(true);
  });

  test('after the pointer moves, the probe is told where it is, so that point is kept while it hits', async () => {
    const { page, probes } = scriptedProbe([{ at: [40, 12] }]);
    await page.pointerClick('#go');
    // The first probe prefers nothing; the second prefers the point the pointer moved to.
    expect(probes()).toHaveLength(2);
    expect(probes()[0]).toEndWith(', null)');
    expect(probes()[1]).toContain('[40,12])');
  });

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

  test('a missing selector on a page with an iframe or a shadow root says the limit', async () => {
    const { page, moves } = scriptedProbe([
      { missing: true, unsearched: ['an iframe', 'an open shadow root'] },
    ]);
    const thrown = await page.pointerClick('#go').catch((error: unknown) => error);
    expect((thrown as { code?: string }).code).toBe('X_CDP_CALL_FAILED');
    const text = String(thrown);
    expect(text).toContain('an iframe and an open shadow root');
    expect(text).toContain('top document');
    expect(moves()).toEqual([]);
  });

  test('a missing selector on a plain page keeps the short refusal', async () => {
    const { page } = scriptedProbe([{ missing: true }]);
    const thrown = await page.pointerClick('#go').catch((error: unknown) => error);
    expect(String(thrown)).toContain('no element in the document matches that selector');
    expect(String(thrown)).not.toContain('top document');
  });
});
