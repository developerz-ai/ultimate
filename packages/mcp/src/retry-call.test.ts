// A refusal that spells a call says it twice: in `fix`/`callerFix` as text, in `meta` as data. The
// text here is EVALUATED, so what is compared is the call an agent following it sends: the same
// arguments as `meta.retry_with`, and a call that runs (#1875).

import { beforeEach, describe, expect, test } from 'bun:test';
import { agentActor, ctxOf, type ErrorAudience, runWithContext } from '@ultimat3/core';
import { defineAppMcp } from './app-tools';
import { McpUserConfirmationRequiredError } from './meta-errors';
import type { McpSplitOptions } from './meta-split-options';
import type { AnyMcpTool, McpCaller } from './registry';
import { jsonResult } from './registry';
import { mcpServer } from './server';
import type { McpTenant } from './tenant';
import type { JsonRpcResponse } from './wire';

type Args = Record<string, unknown>;

const person: McpCaller = { actor: agentActor({ id: 'p_ada' }), scopes: new Set() };

let ran: { readonly args: unknown; readonly orgId: string | undefined }[] = [];
beforeEach(() => {
  ran = [];
});

const tool = (name: string, extra: Partial<AnyMcpTool>): AnyMcpTool => ({
  name,
  description: name,
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string' }, note: { type: 'string' } },
    additionalProperties: false,
  },
  handle: async (args, caller) => {
    ran.push({ args, orgId: caller.actor.orgId });
    return jsonResult({ ok: name });
  },
  ...extra,
});

const FIND = tool('find', { destructive: false });
const TOOLS = [
  FIND,
  tool('update', { effect: 'write' }),
  tool('remove', { effect: 'delete' }),
  // Declares the approval in its own input, so the dispatcher leaves it in the params.
  tool('purge', {
    effect: 'delete',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, confirmed_by_user: { type: 'boolean' } },
      additionalProperties: false,
    },
  }),
];

const byProject: McpTenant = {
  arg: 'project',
  resolve: ({ person: who, value }) =>
    value === 'acme/app' ? agentActor({ id: who.id, orgId: 'org_7f3' }) : null,
  list: () => [{ value: 'acme/app' }],
};

const server = (
  options: {
    readonly tenant?: McpTenant;
    readonly split?: McpSplitOptions;
    readonly errorAudience?: ErrorAudience;
  } = {},
) =>
  mcpServer({
    surface: 'meta-split',
    groups: { crm: { description: 'The CRM', tools: TOOLS.map((one) => one.name) } },
    tools: TOOLS,
    ...options,
  });

const send = (mcp: ReturnType<typeof mcpServer>, name: string, args: Args) =>
  runWithContext(ctxOf({}), () =>
    mcp.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      person,
    ),
  );

interface Refusal {
  readonly text: string;
  readonly meta: Args;
}
function refusalOf(answer: JsonRpcResponse | null): Refusal {
  const result = (answer?.result ?? {}) as {
    content?: { text: string }[];
    structuredContent?: { meta?: Args };
  };
  return { text: result.content?.[0]?.text ?? '', meta: result.structuredContent?.meta ?? {} };
}

const DOORS = ['read_resource', 'write_resource', 'delete_resource'];

/** The call a refusal's fix line spells, evaluated; `known` is what the caller already holds. */
function spelled(text: string, known: Args): { readonly tool: string; readonly args: Args } {
  const line = text.split('\n').find((one) => one.startsWith('  fix:')) ?? '';
  const source = /(?:read|write|delete)_resource\(\{.*?\}\)/.exec(line)?.[0];
  if (source === undefined) return { tool: '', args: {} };
  const evaluate = new Function(...DOORS, ...Object.keys(known), `return ${source};`) as (
    ...given: readonly unknown[]
  ) => { readonly tool: string; readonly args: Args };
  return evaluate(
    ...DOORS.map((name) => (args: Args) => ({ tool: name, args })),
    ...Object.values(known),
  );
}

const ok = (answer: JsonRpcResponse | null): boolean =>
  answer?.result !== undefined && (answer.result as { isError?: boolean }).isError !== true;

describe('X_MCP_USER_CONFIRMATION_REQUIRED: the text and meta.retry_with are one call', () => {
  const original = { resource: 'crm', action: 'remove', params: { id: 'c1' }, live: true };

  test('on a tenant server the text names the tenant, for either audience, and the call runs', async () => {
    for (const errorAudience of ['developer', 'caller'] as const) {
      ran = [];
      const mcp = server({ tenant: byProject, errorAudience });
      const { text, meta } = refusalOf(
        await send(mcp, 'delete_resource', { project: 'acme/app', ...original }),
      );
      expect(text).toStartWith('X_MCP_USER_CONFIRMATION_REQUIRED: ');
      const call = spelled(text, { params: original.params });
      expect(call).toEqual({
        tool: 'delete_resource',
        args: { project: 'acme/app', ...original, confirmed_by_user: true },
      });
      expect(call.args).toEqual(meta['retry_with'] as Args);
      expect(ran).toEqual([]);
      expect(ok(await send(mcp, call.tool, call.args))).toBe(true);
      expect(ran).toEqual([{ args: { id: 'c1' }, orgId: 'org_7f3' }]);
    }
  });

  test('the envelope fields an app declares are in both halves too', async () => {
    const mcp = server({
      split: {
        fields: {
          ticket: { description: 'The ticket.', tools: ['delete_resource'], required: true },
          reason: { description: 'Why.' },
        },
      },
    });
    const sent = { ...original, ticket: 'CHG-1', reason: 'the customer said "go"' };
    const { text, meta } = refusalOf(await send(mcp, 'delete_resource', sent));
    const call = spelled(text, { params: original.params });
    expect(call.args).toEqual({ ...sent, confirmed_by_user: true });
    expect(call.args).toEqual(meta['retry_with'] as Args);
    expect(ok(await send(mcp, call.tool, call.args))).toBe(true);
  });

  test('what the echo leaves out, the text names: resent from the original call, it runs', async () => {
    const mcp = server({
      split: { fields: { api_token: { description: 'Named like a credential.', required: true } } },
    });
    // The params go past the echo's size as well: both are the caller's to resend.
    const params = { id: 'c1', note: 'n'.repeat(3000) };
    const { text, meta } = refusalOf(
      await send(mcp, 'delete_resource', { ...original, params, api_token: 'tok-1' }),
    );
    expect(Object.keys(meta['retry_with'] as Args)).toEqual([
      'resource',
      'action',
      'live',
      'confirmed_by_user',
    ]);
    expect(text).toContain('delete_resource({ api_token, resource: "crm", ');
    expect(text + JSON.stringify(meta)).not.toContain('tok-1');
    const call = spelled(text, { params, api_token: 'tok-1' });
    expect(call.args).toEqual({ ...original, params, api_token: 'tok-1', confirmed_by_user: true });
    expect(ok(await send(mcp, call.tool, call.args))).toBe(true);
  });

  // 2,048 bytes over the envelope fields and the params together, the params first to go.
  test.each<[string, { ticket: number; note: number }, { ticket: boolean; params: boolean }]>([
    ['both, where they fit together', { ticket: 600, note: 1300 }, { ticket: true, params: true }],
    [
      'the envelope alone, where each fits and the two do not',
      { ticket: 600, note: 1500 },
      { ticket: true, params: false },
    ],
    [
      'the params alone, where the envelope is past it by itself',
      { ticket: 2100, note: 1500 },
      { ticket: false, params: true },
    ],
  ])('the echo holds %s, and the text still names every argument', async (_name, sizes, echoed) => {
    const mcp = server({
      split: { fields: { ticket: { description: 'The ticket.', required: true } } },
    });
    const params = { id: 'c1', note: 'n'.repeat(sizes.note) };
    const ticket = 't'.repeat(sizes.ticket);
    const { text, meta } = refusalOf(
      await send(mcp, 'delete_resource', { ...original, params, ticket }),
    );
    const retry = meta['retry_with'] as Args;
    expect({ ticket: 'ticket' in retry, params: 'params' in retry }).toEqual(echoed);
    const call = spelled(text, { params, ticket });
    expect(call.args).toEqual({ ...original, params, ticket, confirmed_by_user: true });
    expect(ok(await send(mcp, call.tool, call.args))).toBe(true);
  });

  test('a nested confirmed_by_user: false is read first, so the text overrides it there', async () => {
    const mcp = server();
    // `purge` declares the field, `remove` does not: the dispatcher reads the nested one for both.
    for (const action of ['purge', 'remove']) {
      ran = [];
      const params = { id: 'c1', confirmed_by_user: false };
      const { text, meta } = refusalOf(
        await send(mcp, 'delete_resource', { ...original, action, params }),
      );
      const call = spelled(text, { params });
      expect(ok(await send(mcp, call.tool, call.args))).toBe(true);
      expect(ok(await send(mcp, 'delete_resource', meta['retry_with'] as Args))).toBe(true);
      expect(ran).toHaveLength(2);
      expect(ran[0]).toEqual(ran[1]);
    }
  });

  test('a call with no other argument reads as it always did', () => {
    const error = new McpUserConfirmationRequiredError({ resource: 'crm', action: 'remove' });
    const call =
      'delete_resource({ resource: "crm", action: "remove", params, live: true, confirmed_by_user: true })';
    expect(error.fix).toBe(
      `${call}   # once the user approved this change, directly or by authorizing the task that includes it; live: false previews it without running`,
    );
    expect(error.callerFix).toBe(
      `ask the user to approve crm.remove, then call ${call} with the same params`,
    );
  });
});

describe('X_MCP_WRONG_TOOL: the call named on the right door runs as it is', () => {
  test('on a tenant server it names the tenant the call was sent with', async () => {
    const mcp = server({ tenant: byProject });
    const params = { id: 'c1' };
    for (const [door, action, right] of [
      ['read_resource', 'update', 'write_resource'],
      ['write_resource', 'find', 'read_resource'],
      ['delete_resource', 'find', 'read_resource'],
    ] as const) {
      ran = [];
      const { text, meta } = refusalOf(
        await send(mcp, door, { project: 'acme/app', resource: 'crm', action, params }),
      );
      expect(text).toStartWith('X_MCP_WRONG_TOOL: ');
      const call = spelled(text, { params });
      expect(call).toEqual({
        tool: right,
        args: { project: 'acme/app', resource: 'crm', action, params },
      });
      expect(meta['use_tool']).toBe(call.tool);
      expect(ok(await send(mcp, call.tool, call.args))).toBe(true);
      expect(ran).toEqual([{ args: params, orgId: 'org_7f3' }]);
    }
  });

  // The dispatcher reads both flags from the params of `delete_resource`; the other two doors hand
  // the params on as they are, and the action refuses a name it never declared.
  test('without the flags the caller had put in the params of delete_resource', async () => {
    const mcp = server({ tenant: byProject });
    const params = { id: 'c1', live: true, confirmed_by_user: true };
    const { text } = refusalOf(
      await send(mcp, 'delete_resource', {
        project: 'acme/app',
        resource: 'crm',
        action: 'find',
        params,
      }),
    );
    expect(text).toContain('the same params without live and confirmed_by_user');
    const call = spelled(text, { params });
    ran = [];
    expect(ok(await send(mcp, call.tool, JSON.parse(JSON.stringify(call.args))))).toBe(true);
    expect(ran).toEqual([{ args: { id: 'c1' }, orgId: 'org_7f3' }]);
  });

  test('sent on by the stricter hook too', async () => {
    const mcp = server({ tenant: byProject, split: { stricter: () => true } });
    const params = { id: 'c1' };
    const { text } = refusalOf(
      await send(mcp, 'write_resource', {
        project: 'acme/app',
        resource: 'crm',
        action: 'update',
        params,
      }),
    );
    const call = spelled(text, { params });
    expect(call.tool).toBe('delete_resource');
    const preview = refusalOf(await send(mcp, call.tool, call.args));
    expect(JSON.parse(preview.text)).toMatchObject({ preview: true, action: 'update', params });
  });
});

describe('the docs tool: a recipe nobody has points at a listing that runs', () => {
  const recipes = [
    {
      name: 'find-one',
      title: 'Find one',
      description: 'Ask by id.',
      steps: [{ tool: 'find', why: 'it reads' }],
    },
  ];
  const listingOf = (text: string): Args => {
    const source = /docs\((\{.*?\})\)/.exec(text)?.[1];
    return source === undefined ? {} : (new Function(`return ${source};`)() as Args);
  };

  test('on a tenant server the listing names the tenant the call was sent with', async () => {
    const { server: mcp } = defineAppMcp({ tenant: byProject, tools: [FIND], recipes });
    const missed = refusalOf(await send(mcp, 'docs', { project: 'acme/app', name: 'nope' }));
    expect(missed.text).toStartWith('X_MCP_TOOL_UNKNOWN: ');
    expect(listingOf(missed.text)).toEqual({ project: 'acme/app' });
    const listed = refusalOf(await send(mcp, 'docs', listingOf(missed.text)));
    expect(listed.text).toContain('find-one');
  });

  test("so does the listing of miss: 'closest', with a nearest recipe or with none", async () => {
    const docsTool = { miss: 'closest' } as const;
    const { server: some } = defineAppMcp({ tenant: byProject, tools: [FIND], recipes, docsTool });
    const none = defineAppMcp({
      tenant: byProject,
      tools: [FIND],
      extraRecipes: () => [],
      docsTool,
    }).server;
    for (const [mcp, head] of [
      [some, 'No doc named "nope". Closest:\n- docs://recipes/find-one  Find one\n'],
      [none, 'No doc named "nope".\n'],
    ] as const) {
      const missed = refusalOf(await send(mcp, 'docs', { project: 'acme/app', name: 'nope' }));
      expect(missed.text).toBe(`${head}Full list: docs({ project: "acme/app" })\n`);
      expect(ok(await send(mcp, 'docs', listingOf(missed.text)))).toBe(true);
    }
  });

  test('and so does each recipe a search names: the line is the call that reads it', async () => {
    const { server: mcp } = defineAppMcp({ tenant: byProject, tools: [FIND], recipes });
    const missed = refusalOf(await send(mcp, 'docs', { project: 'acme/app', q: 'zzzz' }));
    expect(missed.text).toStartWith('No recipe matches "zzzz". Nearest:\n- docs({');
    expect(listingOf(missed.text)).toEqual({ project: 'acme/app', name: 'find-one' });
    const read = refusalOf(await send(mcp, 'docs', listingOf(missed.text)));
    expect(read.text).toStartWith('# Find one');
  });

  test('on any other it stays docs({})', async () => {
    const { server: mcp } = defineAppMcp({ tools: [FIND], recipes });
    const missed = refusalOf(await send(mcp, 'docs', { name: 'nope' }));
    expect(missed.text).toEndWith('  fix:   docs({})   # lists the recipes this caller can follow');
  });
});
