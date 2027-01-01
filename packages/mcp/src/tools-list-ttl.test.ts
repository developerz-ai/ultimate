// `toolsListTtlMs`: how long a client may keep `tools/list` (MCP 2026-07-28, `server/utilities/
// caching`). The app's word, since only the app knows when its list changes; unsaid it is 0, and no
// other answer carries it. The list stays one caller's own.

import { describe, expect, test } from 'bun:test';
import { agentActor } from '@ultimat3/core';
import { defineAppMcp } from './app-tools';
import type { McpCaller } from './registry';
import { textResult } from './registry';
import { mcpServer } from './server';
import { MCP_MODERN_VERSIONS, META_PROTOCOL_VERSION } from './wire';

const caller: McpCaller = { actor: agentActor({ id: 'a1' }), scopes: new Set() };
const echo = {
  name: 'echo',
  description: 'echoes',
  inputSchema: { type: 'object', properties: {} },
  handle: async () => textResult('ok'),
} as const;

const cacheOf = async (server: ReturnType<typeof mcpServer>, method: string, modern = true) => {
  const params = modern ? { _meta: { [META_PROTOCOL_VERSION]: MCP_MODERN_VERSIONS[0] } } : {};
  const answer = await server.handle({ jsonrpc: '2.0', id: 1, method, params }, caller);
  const result = answer?.result as Record<string, unknown>;
  return [result['ttlMs'], result['cacheScope']];
};

describe('toolsListTtlMs', () => {
  test('tools/list carries it, for this caller alone; no other list does', async () => {
    const server = mcpServer({ tools: [echo], toolsListTtlMs: 300_000 });
    expect(await cacheOf(server, 'tools/list')).toEqual([300_000, 'private']);
    for (const method of ['server/discover', 'prompts/list', 'resources/list']) {
      expect(await cacheOf(server, method)).toEqual([0, 'private']);
    }
    expect(await cacheOf(server, 'tools/list', false)).toEqual([undefined, undefined]);
  });

  test('unsaid, the list is stale at once, as it always was', async () => {
    expect(await cacheOf(mcpServer({ tools: [echo] }), 'tools/list')).toEqual([0, 'private']);
  });

  test('defineAppMcp hands it on, and a value no client can read is refused at boot', async () => {
    const { server } = defineAppMcp({ tools: [echo], toolsListTtlMs: 60_000 });
    expect(await cacheOf(server, 'tools/list')).toEqual([60_000, 'private']);
    for (const toolsListTtlMs of [-1, 1.5, Number.NaN]) {
      expect(() => mcpServer({ toolsListTtlMs })).toThrow('toolsListTtlMs');
    }
  });
});
