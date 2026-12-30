// The depth bound is an argument check: it answers in the gate's own order, and its audit event
// names the tenant and the tool like that of any other invalid argument.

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
  const resolve = mock(({ value }: { readonly value: string }) =>
    value === 'project' ? agentActor({ id: 'agent', orgId: 'project' }) : null,
  );
  const catalog = mock(async () => ({ tools: [] }));
  const tool: AnyMcpTool = {
    name: 'open.tool',
    description: 'Accept an arbitrary payload.',
    inputSchema: { type: 'object', additionalProperties: true },
    handle,
  };
  const scoped: AnyMcpTool = { ...tool, name: 'scoped.tool', scope: 'admin' };
  const server = mcpServer({
    tools: [tool, scoped],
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
  return { audits, call, catalog, handle, resolve };
}

function nested(containers: number, leaf: unknown): unknown {
  let value = leaf;
  for (let index = 0; index < containers; index += 1) value = [value];
  return value;
}

test('an over-depth call is an invalid argument of the tool, audited in its tenant', async () => {
  const { audits, call, handle } = fixture();
  const shared = { privateKey: 'private value' };
  // The root + 255 arrays + the shared object is 257, even if that object was seen already.
  const answer = await call('open.tool', {
    tenant: 'project',
    shallow: shared,
    deep: nested(255, shared),
  });
  expect(answer?.error).toBeUndefined();
  expect(answer?.result).toMatchObject({
    isError: true,
    resultType: 'complete',
    content: [
      {
        type: 'text',
        text: expect.stringMatching(/^X_INPUT_INVALID: .*\n {2}cause: .*256.*shallower/),
      },
    ],
  });
  expect(JSON.stringify(answer)).not.toMatch(/privateKey|private value/);
  expect(audits).toEqual([
    expect.objectContaining({
      kind: 'tool-call',
      tool: 'open.tool',
      outcome: 'invalid-args',
      code: 'X_INPUT_INVALID',
      caller: expect.objectContaining({
        tenant: 'project',
        actor: expect.objectContaining({ orgId: 'project' }),
      }),
    }),
  ]);
  expect(handle).not.toHaveBeenCalled();
});

test('depth is told to nobody an earlier gate refuses: each reads the answer of a shallow call', async () => {
  const { audits, call, handle } = fixture();
  // As deep as a 1 MB body can nest: what runs before the check must not walk it.
  const deep = JSON.parse('['.repeat(500_000) + ']'.repeat(500_000)) as unknown;
  for (const [name, tenant, outcome] of [
    ['absent.tool', 'project', 'hidden'],
    ['open.tool', 'of somebody else', 'hidden'],
    ['scoped.tool', 'project', 'scope-denied'],
  ] as const) {
    const shallow = await call(name, { tenant });
    expect(await call(name, { tenant, deep })).toEqual(shallow);
    const audited = expect.objectContaining({ kind: 'tool-call', outcome });
    expect(audits.splice(0)).toEqual([audited, audited]);
  }
  const refused = await call('open.tool', { tenant: 'project', deep });
  expect(JSON.stringify(refused)).toContain('X_INPUT_INVALID');
  expect(handle).not.toHaveBeenCalled();
});

test.each([
  ['meta', 'manage_resource'],
  ['meta-split', 'delete_resource'],
] as const)(
  'on %s the call is %s: too deep, it reads the same whatever tool it names',
  async (surface, door) => {
    const audits: McpAuditEvent[] = [];
    const handle = mock(async () => textResult('ran'));
    const inner = (name: string, extra: Partial<AnyMcpTool>): AnyMcpTool => ({
      name,
      description: name,
      inputSchema: { type: 'object', additionalProperties: true },
      effect: 'delete',
      handle,
      ...extra,
    });
    const tools = [
      inner('open', {}),
      inner('scoped', { scope: 'admin' }),
      inner('hidden', { visibleTo: ['admin'] }),
    ];
    const server = mcpServer({
      surface,
      groups: { db: { description: 'The database', tools: tools.map((tool) => tool.name) } },
      tools,
      onAudit: (event) => {
        audits.push(event);
      },
    });
    const call = (action: string, params: unknown) =>
      server.handle(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: door, arguments: { resource: 'db', action, params } },
        },
        caller,
      );
    // The dispatcher is the tool called: its arguments are checked before the one it names is found.
    // The arguments root + `params` + 255 arrays is 257.
    const answers = [];
    for (const action of ['open', 'scoped', 'hidden', 'absent']) {
      answers.push(JSON.stringify(await call(action, { deep: nested(255, 'leaf') })));
    }
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toContain('X_INPUT_INVALID');
    const refused = expect.objectContaining({ tool: door, outcome: 'invalid-args' });
    expect(audits.splice(0)).toEqual([refused, refused, refused, refused]);
    // At 256 the tool's own gates answer.
    expect(JSON.stringify(await call('scoped', { deep: nested(254, 'leaf') }))).toContain(
      'X_MCP_SCOPE_DENIED',
    );
    expect(handle).not.toHaveBeenCalled();
  },
);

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
