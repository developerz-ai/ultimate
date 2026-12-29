// Drive the shared intake before the flat registry has a chance to address a tool.

import { expect, mock, test } from 'bun:test';
import { agentActor } from '@ultimat3/core';
import type { McpAuditEvent } from './audit-hook';
import type { AnyMcpTool, McpCaller } from './registry';
import { textResult } from './registry';
import { mcpServer } from './server';
import { MCP_MODERN_VERSIONS } from './wire';

const caller: McpCaller = { actor: agentActor({ id: 'agent', orgId: 'home' }), scopes: new Set() };

function fixture() {
  const audits: McpAuditEvent[] = [];
  const handle = mock(async () => textResult('ran'));
  const resolve = mock(() => agentActor({ id: 'agent', orgId: 'project' }));
  const catalog = mock(async () => ({ tools: [] }));
  const admit = mock(() => {});
  const tool: AnyMcpTool = {
    name: 'open.tool',
    description: 'Accept an arbitrary payload.',
    inputSchema: { type: 'object', additionalProperties: true },
    admit,
    handle,
  };
  const server = mcpServer({
    tools: [tool],
    tenant: { arg: 'tenant', resolve, list: () => [{ value: 'project' }] },
    catalog,
    onAudit: (event) => {
      audits.push(event);
    },
  });
  const call = (name: string, arguments_: Record<string, unknown>) =>
    server.handle(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: arguments_,
          _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_MODERN_VERSIONS[0] },
        },
      },
      caller,
    );
  return { audits, admit, call, catalog, handle, resolve };
}

function nested(containers: number, leaf: unknown): unknown {
  let value = leaf;
  for (let index = 0; index < containers; index += 1) value = [value];
  return value;
}

test('over-depth calls are refused before tenant routing or tool lookup, even with shared input', async () => {
  const { audits, admit, call, catalog, handle, resolve } = fixture();
  const shared = { privateKey: 'private value' };
  // The root + 255 arrays + the shared object is 257, even if that object was seen already.
  const args = { tenant: 'project', shallow: shared, deep: nested(255, shared) };
  const existing = await call('open.tool', args);
  expect(existing?.error).toBeUndefined();
  expect(existing?.result).toMatchObject({
    isError: true,
    resultType: 'complete',
    content: [
      {
        type: 'text',
        text: expect.stringMatching(/^X_INPUT_INVALID: .*\n {2}cause: .*256.*shallower/),
      },
    ],
  });
  expect(JSON.stringify(existing)).not.toMatch(/privateKey|private value|open\.tool/);
  const invalidArgs = expect.objectContaining({
    kind: 'tool-call',
    outcome: 'invalid-args',
    code: 'X_INPUT_INVALID',
  });
  expect(audits).toEqual([invalidArgs]);
  audits.length = 0;
  expect(await call('absent.tool', args)).toEqual(existing);
  expect(audits).toEqual([invalidArgs]);
  expect(resolve).not.toHaveBeenCalled();
  expect(catalog).not.toHaveBeenCalled();
  expect(admit).not.toHaveBeenCalled();
  expect(handle).not.toHaveBeenCalled();
});

test('256 containers pass through tenant routing and the flat catalog to the handler', async () => {
  const { audits, call, catalog, handle, resolve } = fixture();
  const answer = await call('open.tool', { tenant: 'project', deep: nested(255, 'leaf') });
  expect(answer?.error).toBeUndefined();
  expect(answer?.result).toMatchObject({ content: [{ type: 'text', text: 'ran' }] });
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(catalog).toHaveBeenCalledTimes(1);
  expect(handle).toHaveBeenCalledTimes(1);
  expect(audits).toEqual([expect.objectContaining({ kind: 'tool-call', outcome: 'ok' })]);
});
