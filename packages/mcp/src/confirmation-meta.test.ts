// The confirmation-required refusal carries the call to retry (#1588): on the MCP wire, in the
// problem document an HTTP door renders, and as the exact call that then runs. Echoing the caller's
// own input is the whole point, and `retry_with` is screened so it can never carry a secret: any
// credential-shaped field drops the params, an oversize echo drops them, and everything else the
// framework redacts stays redacted.

import { beforeEach, describe, expect, test } from 'bun:test';
import { agentActor, ctxOf, runWithContext } from '@ultimat3/core';
import { toProblem } from '@ultimat3/http';
import { McpUserConfirmationRequiredError, McpWrongToolError } from './meta-errors';
import type { AnyMcpTool, McpCaller } from './registry';
import { jsonResult } from './registry';
import { mcpServer } from './server';
import type { JsonRpcResponse } from './wire';

const call = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: '2.0' as const,
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});
const agent: McpCaller = {
  actor: agentActor({ id: 'a1', orgId: 'o1', permissions: ['crm:use'] }),
  scopes: new Set(),
};
interface Structured {
  readonly code: string;
  readonly meta: Record<string, unknown>;
}
const structured = (response: JsonRpcResponse | null): Structured | undefined =>
  (response?.result as { structuredContent?: Structured } | undefined)?.structuredContent;

let ran: unknown[] = [];
const update: AnyMcpTool = {
  name: 'update',
  description: 'update',
  effect: 'write',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string' }, note: { type: 'string' }, password: { type: 'string' } },
    additionalProperties: true,
  },
  handle: async (args) => {
    ran.push(args);
    return jsonResult({ ok: true });
  },
};
const server = () =>
  mcpServer({
    surface: 'meta-split',
    groups: { crm: { description: 'The CRM', tools: ['update'] } },
    tools: [update],
  });
const via = (mcp: ReturnType<typeof mcpServer>, args: Record<string, unknown>) =>
  runWithContext(ctxOf({}), () =>
    mcp.handle(call('delete_resource', { resource: 'crm', action: 'update', ...args }), agent),
  );

beforeEach(() => {
  ran = [];
});

describe('the refusal on the MCP wire', () => {
  test('carries meta.retry_with: the original call plus confirmed_by_user: true', async () => {
    const original = { resource: 'crm', action: 'update', params: { id: 'c1' }, live: true };
    const mcp = server();
    const refused = await via(mcp, { params: { id: 'c1' }, live: true });
    const body = structured(refused);
    expect(body?.code).toBe('X_MCP_USER_CONFIRMATION_REQUIRED');
    expect(body?.meta).toEqual({
      resource: 'crm',
      action: 'update',
      retry_with: { ...original, confirmed_by_user: true },
    });
    // The second text block is the same JSON, for a client that hands the model text alone.
    const blocks = ((refused?.result ?? {}) as { content?: { text: string }[] }).content ?? [];
    expect(JSON.parse(blocks[1]?.text ?? 'null')).toEqual(body);
    expect(ran).toEqual([]);
  });

  test('is the exact call to retry: sent back as it is, it runs', async () => {
    const mcp = server();
    const refused = await via(mcp, { params: { id: 'c1' }, live: true });
    const retry = (structured(refused)?.meta['retry_with'] ?? {}) as Record<string, unknown>;
    const answer = await runWithContext(ctxOf({}), () =>
      mcp.handle(call('delete_resource', retry), agent),
    );
    expect(((answer?.result ?? {}) as { isError?: boolean }).isError).not.toBe(true);
    expect(ran).toEqual([{ id: 'c1' }]);
  });

  test('echoes only what the caller sent: a confirmed_by_user: false is overridden, nothing is added', async () => {
    const refused = await via(server(), {
      params: { id: 'c1' },
      live: true,
      confirmed_by_user: false,
    });
    const retry = structured(refused)?.meta['retry_with'] as Record<string, unknown>;
    expect(retry['confirmed_by_user']).toBe(true);
    expect(Object.keys(retry).sort()).toEqual(
      ['action', 'confirmed_by_user', 'live', 'params', 'resource'].sort(),
    );
  });
});

describe('retry_with can never carry a secret', () => {
  const refusedWith = async (params: Record<string, unknown>) =>
    structured(await via(server(), { params, live: true }));

  test('a credential-named param, however nested, drops the params from the echo', async () => {
    for (const params of [
      { id: 'c1', password: 'hunter2-top-secret' },
      { id: 'c1', note: 'x', auth: { apiToken: 'hunter2-top-secret' } },
      { items: [{ id: 'c1', currentPassword: 'hunter2-top-secret' }] },
    ]) {
      const body = await refusedWith(params as Record<string, unknown>);
      const retry = body?.meta['retry_with'] as Record<string, unknown>;
      expect(retry['params']).toBeUndefined();
      expect(retry).toMatchObject({
        resource: 'crm',
        action: 'update',
        live: true,
        confirmed_by_user: true,
      });
      expect(JSON.stringify(body)).not.toContain('hunter2');
    }
  });

  test('an echo too large for a problem document drops the params, not the whole meta', async () => {
    const body = await refusedWith({ id: 'c1', note: 'x'.repeat(5000) });
    expect(body?.meta['resource']).toBe('crm');
    const retry = body?.meta['retry_with'] as Record<string, unknown>;
    expect(retry['params']).toBeUndefined();
    expect(retry['confirmed_by_user']).toBe(true);
  });
});

describe('the same refusal as an HTTP problem document', () => {
  const error = new McpUserConfirmationRequiredError({
    resource: 'crm',
    action: 'update',
    params: { id: 'c1' },
  });

  test('toProblem carries meta.retry_with, 428, and nothing undeclared', () => {
    const doc = toProblem(error);
    expect(doc.status).toBe(428);
    expect(doc.meta).toEqual({
      resource: 'crm',
      action: 'update',
      retry_with: {
        resource: 'crm',
        action: 'update',
        params: { id: 'c1' },
        live: true,
        confirmed_by_user: true,
      },
    });
  });

  test('a secret in the params leaves the document without it', () => {
    const doc = toProblem(
      new McpUserConfirmationRequiredError({
        resource: 'crm',
        action: 'update',
        params: { id: 'c1', password: 'hunter2-top-secret' },
      }),
    );
    expect(JSON.stringify(doc)).not.toContain('hunter2');
    const retry = (doc.meta?.['retry_with'] ?? {}) as Record<string, unknown>;
    expect(retry['params']).toBeUndefined();
  });

  test('the wrong-tool refusal publishes its own reviewed keys too', () => {
    const wrong = new McpWrongToolError({
      resource: 'crm',
      action: 'update',
      called: 'write_resource',
      useTool: 'delete_resource',
    });
    expect(toProblem(wrong).meta).toEqual({
      resource: 'crm',
      action: 'update',
      called: 'write_resource',
      use_tool: 'delete_resource',
    });
  });
});
