// A framework preview can fail to render before the tool has run at all.

import { expect, test } from 'bun:test';
import { agentActor, ctxOf, runWithContext } from '@ultimat3/core';
import type { McpAuditEvent } from './audit-hook';
import type { McpCaller, ToolArgs } from './registry';
import { jsonResult } from './registry';
import { mcpServer } from './server';

test('a preview rendering failure says the tool did not run and is audited once as failed', async () => {
  const asked: unknown[] = [];
  const ran: ToolArgs[] = [];
  const audits: McpAuditEvent[] = [];
  const mcp = mcpServer({
    surface: 'meta-split',
    groups: { crm: { description: 'The CRM', tools: ['remove'] } },
    tools: [
      {
        name: 'remove',
        description: 'Remove a contact.',
        effect: 'delete',
        inputSchema: {
          type: 'object',
          // Keep the request JSON-valid; the default enters only during tool argument resolution.
          properties: { id: { type: 'string' }, revision: { type: 'integer', default: 1n } },
          additionalProperties: false,
        },
        handle: async (args) => {
          ran.push(args);
          // Look like a preview to pin that payload keys do not decide the failure message.
          return jsonResult({ preview: true, ran: false, params: args });
        },
      },
    ],
    split: {
      previewing: (call) => {
        asked.push(call.params);
      },
    },
    onAudit: (event) => {
      audits.push(event);
    },
  });
  const caller: McpCaller = { actor: agentActor({ id: 'a1', orgId: 'o1' }), scopes: new Set() };
  const via = (flags: ToolArgs) =>
    runWithContext(ctxOf({}), () =>
      mcp.handle(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'delete_resource',
            arguments: { resource: 'crm', action: 'remove', params: { id: 'c1' }, ...flags },
          },
        },
        caller,
      ),
    );

  const preview = await via({});
  expect(asked).toEqual([{ id: 'c1', revision: 1n }]);
  expect(ran).toEqual([]);
  expect(preview?.result).toEqual({
    isError: true,
    content: [
      {
        type: 'text',
        text: 'the preview could not be written because its parameters are not JSON; the tool did not run',
      },
    ],
  });
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({ kind: 'tool-call', tool: 'remove', outcome: 'failed' });

  const confirmed = await via({ live: true, confirmed_by_user: true });
  expect(ran).toEqual([{ id: 'c1', revision: 1n }]);
  expect(asked).toHaveLength(1);
  expect(confirmed?.result).toEqual({
    isError: true,
    content: [
      {
        type: 'text',
        text: 'the tool ran, but its result is not JSON (a bigint, a cycle, or a toJSON that threw) — the tool has to return a JSON-serialisable value',
      },
    ],
  });
});
