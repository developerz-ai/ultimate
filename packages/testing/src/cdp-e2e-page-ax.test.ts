// `accessibilityTree` over a fake connection: the whole tree read once, only the nodes asked for
// described, and no node call once the request's signal is aborted. Split from
// `cdp-e2e-page.test.ts` at the 500-line ceiling.

import { describe, expect, test } from 'bun:test';
import type { CdpConnection, CdpResult } from '@ultimat3/scraping/cdp';
import type { E2eTab } from './cdp-e2e-page';
import { cdpE2eTab, FULL_AX_TREE } from './cdp-e2e-page';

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

describe('cdpE2eTab accessibilityTree', () => {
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

  // Review #1797: an audit that stopped waiting left the tab describing node after node.
  test('accessibilityTree issues no node call once its request signal is aborted', async () => {
    const button = (backendDOMNodeId: number) => ({
      ignored: false,
      role: { type: 'role', value: 'button' },
      name: { value: '' },
      backendDOMNodeId,
    });
    const { connection, calls } = fakeConnection({
      [`${FULL_AX_TREE}:`]: { nodes: [button(7), button(8)] },
      'DOM.resolveNode:': { object: { objectId: 'obj' } },
      'Runtime.callFunctionOn:': value(JSON.stringify({ html: '<button></button>', matches: [] })),
    });
    const reading = new AbortController();
    await tabOn(connection).accessibilityTree({
      // The audit gives up while the first node is being described.
      describe: () => {
        reading.abort();
        return true;
      },
      selectors: [],
      signal: reading.signal,
    });

    expect(calls.filter((call) => call.method === 'DOM.resolveNode')).toHaveLength(1);
  });
});
