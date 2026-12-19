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
let doors: (Readonly<Record<string, string>> | undefined)[] = [];
const update: AnyMcpTool = {
  name: 'update',
  description: 'update',
  effect: 'write',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string' }, note: { type: 'string' }, password: { type: 'string' } },
    additionalProperties: true,
  },
  handle: async (args, caller) => {
    ran.push(args);
    doors.push(caller.door?.fields);
    return jsonResult({ ok: true });
  },
};
/** A write whose own input declares `confirmed_by_user`: the dispatcher reads the NESTED one first. */
const approve: AnyMcpTool = {
  name: 'approve',
  description: 'approve',
  effect: 'write',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string' }, confirmed_by_user: { type: 'boolean' } },
    additionalProperties: false,
  },
  handle: async (args) => {
    ran.push(args);
    return jsonResult({ ok: true });
  },
};
const server = () =>
  mcpServer({
    surface: 'meta-split',
    groups: { crm: { description: 'The CRM', tools: ['update', 'approve'] } },
    tools: [update, approve],
  });
const via = (mcp: ReturnType<typeof mcpServer>, args: Record<string, unknown>) =>
  runWithContext(ctxOf({}), () =>
    mcp.handle(call('delete_resource', { resource: 'crm', action: 'update', ...args }), agent),
  );

beforeEach(() => {
  ran = [];
  doors = [];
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

describe('retry_with, replayed', () => {
  test('a tool that declares confirmed_by_user: the echo carries the approval where the dispatcher reads it', async () => {
    const mcp = server();
    // The caller's own nested `false` is a refusal, and nested wins over a top-level `true`: an echo
    // that kept it would be refused again on every retry.
    const refused = await via(mcp, {
      action: 'approve',
      params: { id: 'c1', confirmed_by_user: false },
      live: true,
    });
    const retry = (structured(refused)?.meta['retry_with'] ?? {}) as Record<string, unknown>;
    expect((retry['params'] as Record<string, unknown>)['confirmed_by_user']).toBe(true);
    expect(retry['confirmed_by_user']).toBe(true);
    const answer = await runWithContext(ctxOf({}), () =>
      mcp.handle(call('delete_resource', retry), agent),
    );
    expect(((answer?.result ?? {}) as { isError?: boolean }).isError).not.toBe(true);
    expect(ran).toEqual([{ id: 'c1', confirmed_by_user: true }]);
  });
});

/** A dispatcher whose envelope has fields of its own: a required `ticket`, an optional `reason`. */
const fielded = () =>
  mcpServer({
    surface: 'meta-split',
    groups: { crm: { description: 'The CRM', tools: ['update', 'approve'] } },
    tools: [update, approve],
    split: {
      fields: {
        ticket: { description: 'The change ticket.', tools: ['delete_resource'], required: true },
        reason: { description: 'Why this call is made.', maxLength: 40 },
        accessToken: { description: 'A credential-named field.', tools: ['delete_resource'] },
      },
    },
  });

describe('retry_with is the complete original call', () => {
  test('a required top-level argument of the dispatcher comes back, and the echo replays as it is', async () => {
    const mcp = fielded();
    const refused = await via(mcp, {
      params: { id: 'c1' },
      live: true,
      ticket: 'CHG-1',
      reason: 'customer asked',
    });
    const retry = (structured(refused)?.meta['retry_with'] ?? {}) as Record<string, unknown>;
    expect(retry).toEqual({
      resource: 'crm',
      action: 'update',
      params: { id: 'c1' },
      live: true,
      ticket: 'CHG-1',
      reason: 'customer asked',
      confirmed_by_user: true,
    });
    const answer = await runWithContext(ctxOf({}), () =>
      mcp.handle(call('delete_resource', retry), agent),
    );
    expect(((answer?.result ?? {}) as { isError?: boolean }).isError).not.toBe(true);
    expect(ran).toEqual([{ id: 'c1' }]);
    expect(doors).toEqual([{ ticket: 'CHG-1', reason: 'customer asked' }]);
  });

  test('without the required argument the original call was not valid, and no echo invents one', async () => {
    const refused = await via(fielded(), { params: { id: 'c1' }, live: true });
    // Refused for the missing `ticket` by the dispatcher's own schema, before any confirmation path.
    expect(structured(refused)?.meta?.['retry_with']).toBeUndefined();
  });

  test('a credential-named envelope field is left out of the echo, and the rest of the call stays', async () => {
    const refused = await via(fielded(), {
      params: { id: 'c1' },
      live: true,
      ticket: 'CHG-1',
      accessToken: 'hunter2-top-secret',
    });
    const body = structured(refused);
    const retry = (body?.meta['retry_with'] ?? {}) as Record<string, unknown>;
    expect(retry['accessToken']).toBeUndefined();
    expect(retry).toMatchObject({ ticket: 'CHG-1', params: { id: 'c1' }, confirmed_by_user: true });
    expect(JSON.stringify(body)).not.toContain('hunter2');
  });

  test('the size screen is over the whole echo: params go first, the envelope fields stay', async () => {
    const refused = await via(fielded(), {
      params: { id: 'c1', note: 'x'.repeat(2000) },
      live: true,
      ticket: 'CHG-1',
      reason: 'r'.repeat(40),
    });
    const retry = (structured(refused)?.meta['retry_with'] ?? {}) as Record<string, unknown>;
    expect(retry['params']).toBeUndefined();
    expect(retry).toMatchObject({
      ticket: 'CHG-1',
      reason: 'r'.repeat(40),
      live: true,
      confirmed_by_user: true,
    });
  });

  test('on a tenant-scoped server it names the tenant the call acted in, and replays (#1727)', async () => {
    const mcp = mcpServer({
      surface: 'meta-split',
      groups: { crm: { description: 'The CRM', tools: ['update'] } },
      tools: [update],
      tenant: {
        arg: 'project',
        resolve: ({ value }) =>
          // An org id that is NOT the selector: the echo must say what the caller sent.
          value === 'acme' ? agentActor({ id: 'a1', orgId: 'org_7f3', permissions: [] }) : null,
        list: () => [{ value: 'acme' }],
      },
    });
    const refused = await via(mcp, { project: 'acme', params: { id: 'c1' }, live: true });
    const retry = (structured(refused)?.meta['retry_with'] ?? {}) as Record<string, unknown>;
    expect(retry).toEqual({
      project: 'acme',
      resource: 'crm',
      action: 'update',
      params: { id: 'c1' },
      live: true,
      confirmed_by_user: true,
    });
    const answer = await runWithContext(ctxOf({}), () =>
      mcp.handle(call('delete_resource', retry), agent),
    );
    expect(((answer?.result ?? {}) as { isError?: boolean }).isError).not.toBe(true);
    expect(ran).toEqual([{ id: 'c1' }]);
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

  test('the size cap counts UTF-8 bytes: 2048 echoes, 2049 does not, and multibyte text is judged by its bytes', async () => {
    // `{"note":"` + value + `"}` is 11 bytes around the value.
    const sized = (note: string) => refusedWith({ note });
    const at = (await sized('x'.repeat(2048 - 11)))?.meta['retry_with'] as Record<string, unknown>;
    expect(at['params']).toEqual({ note: 'x'.repeat(2048 - 11) });
    const over = (await sized('x'.repeat(2048 - 10)))?.meta['retry_with'] as Record<
      string,
      unknown
    >;
    expect(over['params']).toBeUndefined();
    // 1100 two-byte characters: 1100 by count, 2200 by bytes.
    const wide = (await sized('é'.repeat(1100)))?.meta['retry_with'] as Record<string, unknown>;
    expect(wide['params']).toBeUndefined();
    const narrow = (await sized('é'.repeat(1000)))?.meta['retry_with'] as Record<string, unknown>;
    expect(narrow['params']).toEqual({ note: 'é'.repeat(1000) });
  });

  test('an echo too large for a problem document drops the params, not the whole meta', async () => {
    const body = await refusedWith({ id: 'c1', note: 'x'.repeat(5000) });
    expect(body?.meta['resource']).toBe('crm');
    const retry = body?.meta['retry_with'] as Record<string, unknown>;
    expect(retry['params']).toBeUndefined();
    expect(retry['confirmed_by_user']).toBe(true);
  });
});

describe('what the producer leaves out of the echo', () => {
  const retryOf = (params: unknown): Record<string, unknown> | undefined => {
    const doc = toProblem(
      new McpUserConfirmationRequiredError({ resource: 'crm', action: 'update', params }),
    );
    return doc.meta?.['retry_with'] as Record<string, unknown> | undefined;
  };

  test('a value JSON cannot carry (a Date, a bigint, a function) drops the params and keeps the call', () => {
    for (const params of [{ when: new Date() }, { n: 10n }, { f: () => 1 }]) {
      const retry = retryOf(params);
      // The real refusal: the HTTP renderer would have dropped the WHOLE meta had the producer let
      // the value through, and with it the call to retry.
      expect(retry).toEqual({
        resource: 'crm',
        action: 'update',
        live: true,
        confirmed_by_user: true,
      });
    }
  });

  test('nesting past eight levels drops the params too, whatever it holds', () => {
    let deep: Record<string, unknown> = { id: 'c1' };
    for (let level = 0; level < 9; level += 1) deep = { inner: deep };
    expect(retryOf(deep)?.['params']).toBeUndefined();
    let ok: Record<string, unknown> = { id: 'c1' };
    for (let level = 0; level < 7; level += 1) ok = { inner: ok };
    expect(retryOf(ok)?.['params']).toEqual(ok);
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

  test('the wrong-tool refusal reaches the MCP wire: a write called through read_resource', async () => {
    const answer = await runWithContext(ctxOf({}), () =>
      server().handle(
        call('read_resource', { resource: 'crm', action: 'update', params: { id: 'c1' } }),
        agent,
      ),
    );
    const body = structured(answer);
    expect(body?.code).toBe('X_MCP_WRONG_TOOL');
    expect(body?.meta).toEqual({
      resource: 'crm',
      action: 'update',
      called: 'read_resource',
      use_tool: 'write_resource',
    });
    const blocks = ((answer?.result ?? {}) as { content?: { text: string }[] }).content ?? [];
    expect(JSON.parse(blocks[1]?.text ?? 'null')).toEqual(body);
    expect(ran).toEqual([]);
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
