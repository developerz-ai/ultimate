// What every `split` hook runs in: as the caller it is asked about, hearing that call being cancelled,
// asked of the options it is declared on. A hook nobody declared costs a call nothing.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ServiceRegistration } from '@ultimat3/core';
import {
  agentActor,
  ctxOf,
  defineService,
  registeredServices,
  restoreServices,
  runWithContext,
  useContext,
} from '@ultimat3/core';
import type { McpSplitOptions } from './meta-split-options';
import type { AnyMcpTool, McpCaller } from './registry';
import { jsonResult } from './registry';
import { mcpServer } from './server';

const agent: McpCaller = { actor: agentActor({ id: 'a1', orgId: 'o1' }), scopes: new Set() };

const tool = (name: string, effect: 'write' | 'delete'): AnyMcpTool => ({
  name,
  description: name,
  effect,
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handle: async () => jsonResult({ ok: name }),
});

const server = (split?: McpSplitOptions) =>
  mcpServer({
    surface: 'meta-split',
    groups: { db: { description: 'The database', tools: ['query', 'update'] } },
    tools: [tool('query', 'delete'), tool('update', 'write')],
    ...(split === undefined ? {} : { split }),
  });

const send = (mcp: ReturnType<typeof mcpServer>, door: string, action: string, on?: AbortSignal) =>
  mcp.handle(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: door, arguments: { resource: 'db', action } },
    },
    agent,
    undefined,
    on,
  );

/** One call per hook: a preview, a write the app may demand elsewhere, and a miss. */
const CALLS = [
  ['delete_resource', 'query'],
  ['write_resource', 'update'],
  ['delete_resource', 'nowhere'],
] as const;

/** All three hooks, each saying what `read` sees from inside it. */
const saying = (seen: string[], read: () => string): McpSplitOptions => ({
  previewing: () => void seen.push(`previewing ${read()}`),
  stricter: () => {
    seen.push(`stricter ${read()}`);
    return false;
  },
  miss: () => void seen.push(`miss ${read()}`),
});

// The tool runs as the caller, and a hook throws what the tool would, from one function both call.
test('every hook runs as the caller, whoever the request around it is', async () => {
  const seen: string[] = [];
  const mcp = server(saying(seen, () => useContext().actor.id));
  for (const [door, action] of CALLS) {
    await runWithContext(ctxOf({}), () => send(mcp, door, action));
  }
  expect(seen).toEqual(['previewing a1', 'stricter a1', 'miss a1']);
});

test('every hook hears its caller cancel the call', async () => {
  const seen: string[] = [];
  let cancel = new AbortController();
  const heard = (): string => {
    const { signal } = useContext();
    const before = signal.aborted;
    cancel.abort();
    return `${String(before)} ${String(signal.aborted)}`;
  };
  const mcp = server(saying(seen, heard));
  for (const [door, action] of CALLS) {
    cancel = new AbortController();
    await runWithContext(ctxOf({}), () => send(mcp, door, action, cancel.signal));
  }
  expect(seen).toEqual(['previewing false true', 'stricter false true', 'miss false true']);
});

test('every hook is asked of the options it is declared on: one may be a method of them', async () => {
  const seen: string[] = [];
  const mcp = server({
    fields: { reason: { description: 'why' } },
    stricter() {
      seen.push(`stricter ${Object.keys(this.fields ?? {}).join()}`);
      return false;
    },
    previewing() {
      seen.push(`previewing ${Object.keys(this.fields ?? {}).join()}`);
    },
    miss() {
      seen.push(`miss ${Object.keys(this.fields ?? {}).join()}`);
    },
  });
  for (const [door, action] of CALLS) {
    await runWithContext(ctxOf({}), () => send(mcp, door, action));
  }
  expect(seen).toEqual(['previewing reason', 'stricter reason', 'miss reason']);
});

// A context of its own builds every service the app registered, for a hook that is not there.
describe('the context a hook runs in', () => {
  let registered: readonly ServiceRegistration[] = [];
  beforeEach(() => {
    registered = registeredServices();
  });
  afterEach(() => restoreServices(registered));

  /** How many times the app's services were built while each of the three calls was answered. */
  const builds = async (split?: McpSplitOptions): Promise<readonly number[]> => {
    let built = 0;
    defineService('counted', () => {
      built += 1;
      return {};
    });
    const mcp = server(split);
    const counts: number[] = [];
    for (const [door, action] of CALLS) {
      await runWithContext(ctxOf({}), async () => {
        built = 0;
        await send(mcp, door, action, new AbortController().signal);
        counts.push(built);
      });
    }
    return counts;
  };

  test.each([
    ['previewing', [true, false, false]],
    ['stricter', [false, true, false]],
    ['miss', [false, false, true]],
  ] as const)('is made for %s where it is asked, and for no other call', async (hook, made) => {
    const { [hook]: own } = saying([], () => '');
    expect((await builds({ [hook]: own })).map((count) => count > 0)).toEqual([...made]);
  });

  test.each([
    ['no `split` at all', undefined],
    ['fields alone', { fields: { reason: { description: 'why' } } }],
  ])('is not made with %s', async (_what, split) => {
    expect(await builds(split)).toEqual([0, 0, 0]);
  });
});
