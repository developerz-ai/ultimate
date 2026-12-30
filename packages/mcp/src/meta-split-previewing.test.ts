// `split.previewing`: asked before `delete_resource` answers in the tool's place — the framework's
// preview, or the confirmation prompt of a `live` call nobody approved. A throw is the call's
// answer, rendered and audited as the same throw from the tool. Returning changes no byte. Never
// asked for a committed call, for an action that declares `live`, or for a caller not admitted.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Actor } from '@ultimat3/core';
import { agentActor, ctxOf, defineError, runWithContext, useContext } from '@ultimat3/core';
import { clearPermissions, definePermissions } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { defineAppMcp } from './app-tools';
import type { McpAuditEvent } from './audit-hook';
import type { McpSplitCall, McpSplitOptions } from './meta-split-options';
import type { AnyMcpTool, McpCaller } from './registry';
import { jsonResult } from './registry';
import { runtimeTool } from './runtime-tool';
import type { McpServerInput } from './server';
import { mcpServer } from './server';
import type { JsonRpcResponse } from './wire';

const NeverRuns = defineError({
  code: 'X_MCP_SPLIT_PREVIEWING_TEST_NEVER_RUNS',
  title: 'the statement never runs',
  status: 422,
  cause: 'this statement is refused for everybody',
  fix: 'x errors explain X_MCP_SPLIT_PREVIEWING_TEST_NEVER_RUNS',
  callerFix: 'Do not retry. Send a statement that names its rows.',
  meta: (input: { readonly statement: string }) => ({ statement: input.statement }),
  problemMeta: ['statement'],
});

const CODE = 'X_MCP_SPLIT_PREVIEWING_TEST_NEVER_RUNS: ';
const PROMPT = 'X_MCP_USER_CONFIRMATION_REQUIRED: ';

const text = (response: JsonRpcResponse | null): string =>
  (response?.result as { content?: { text: string }[] } | undefined)?.content?.[0]?.text ?? '';

const agent: McpCaller = {
  actor: agentActor({ id: 'a1', orgId: 'o1', permissions: ['db:use'] }),
  scopes: new Set(),
};
const stranger: McpCaller = { actor: agentActor({ id: 'a2', orgId: 'o1' }), scopes: new Set() };

let ran: string[] = [];
let asked: McpSplitCall[] = [];
let audits: McpAuditEvent[] = [];

/** The rule the tool itself enforces, which is what an app hands to `previewing` too. */
const refuseTruncate = (params: Readonly<Record<string, unknown>>): void => {
  if (params['sql'] === 'truncate') throw new NeverRuns({ statement: 'truncate' });
};

const tool = (name: string, extra: Partial<AnyMcpTool>): AnyMcpTool => ({
  name,
  description: name,
  inputSchema: {
    type: 'object',
    properties: {
      sql: { type: 'string' },
      rows: { type: 'number', default: 10 },
      where: { type: 'object' },
    },
    additionalProperties: false,
  },
  handle: async (args) => {
    refuseTruncate(args);
    ran.push(name);
    return jsonResult({ ok: name });
  },
  ...extra,
});

const TOOLS = [
  tool('find', { destructive: false }),
  tool('update', { effect: 'write' }),
  tool('query', { effect: 'delete' }),
  tool('scoped', { effect: 'delete', scope: 'db:admin' }),
  tool('hidden', { effect: 'delete', visibleTo: ['admin'] }),
  tool('own', {
    effect: 'delete',
    inputSchema: {
      type: 'object',
      properties: { sql: { type: 'string' }, live: { type: 'boolean' } },
      additionalProperties: false,
    },
  }),
];

const server = (split?: McpSplitOptions, extra: Partial<McpServerInput> = {}) =>
  mcpServer({
    surface: 'meta-split',
    groups: { db: { description: 'The database', tools: TOOLS.map((one) => one.name) } },
    tools: TOOLS,
    onAudit: (event) => {
      audits.push(event);
    },
    ...(split === undefined ? {} : { split }),
    ...extra,
  });

const via = (
  mcp: ReturnType<typeof mcpServer>,
  args: Record<string, unknown>,
  door = 'delete_resource',
  caller = agent,
) =>
  runWithContext(ctxOf({}), () =>
    mcp.handle(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: door, arguments: { resource: 'db', ...args } },
      },
      caller,
    ),
  );

const previewing = ({ params }: McpSplitCall): void => refuseTruncate(params);
const asking = (call: McpSplitCall): void => {
  asked.push(call);
};
const refusing = (call: McpSplitCall): never => {
  asked.push(call);
  throw new NeverRuns({ statement: call.action });
};

/** What a hook throws when it is the thing that broke: nothing of it may reach the caller. */
const rulesDown = new TypeError('rules table unreachable at db.internal');

/** Every way `delete_resource` answers without the tool: the preview, then the prompt. */
const UNCOMMITTED: readonly Record<string, unknown>[] = [
  {},
  { live: false, confirmed_by_user: true },
  { live: true },
  { live: true, confirmed_by_user: false },
];
const COMMIT = { live: true, confirmed_by_user: true };

beforeEach(() => {
  ran = [];
  asked = [];
  audits = [];
});

describe('a call the hook refuses', () => {
  test('gets the refusal in place of the preview and of the confirmation prompt', async () => {
    const params = { sql: 'truncate' };
    // Without the hook the same calls rehearse, then prompt: what the user was asked for nothing.
    expect(JSON.parse(text(await via(server(), { action: 'query', params })))).toMatchObject({
      preview: true,
    });
    expect(text(await via(server(), { action: 'query', params, live: true }))).toStartWith(PROMPT);
    for (const flags of UNCOMMITTED) {
      const answer = await via(server({ previewing }), { action: 'query', params, ...flags });
      expect(text(answer)).toStartWith(CODE);
    }
    // Flags nested in `params` are the dispatcher's too, and nested wins.
    const nested = await via(server({ previewing }), {
      action: 'query',
      params: { ...params, live: true, confirmed_by_user: false },
      confirmed_by_user: true,
    });
    expect(text(nested)).toStartWith(CODE);
    expect(ran).toEqual([]);
  });

  test('is rendered and audited, once, exactly as the same throw from the tool', async () => {
    const params = { sql: 'truncate' };
    const mcp = server({ previewing }, { errorAudience: 'caller' });
    const thrown = await via(mcp, { action: 'query', params, ...COMMIT });
    const fromTool = audits;
    for (const flags of UNCOMMITTED) {
      audits = [];
      const refused = await via(mcp, { action: 'query', params, ...flags });
      expect(JSON.stringify(refused)).toBe(JSON.stringify(thrown));
      expect(JSON.stringify(audits)).toBe(JSON.stringify(fromTool));
      expect(audits).toHaveLength(1);
    }
    expect(text(thrown)).toContain('Send a statement that names its rows.');
    expect(JSON.stringify(thrown?.result)).toContain('"meta":{"statement":"truncate"}');
  });

  test.each([
    [
      'a plain error',
      () => {
        throw rulesDown;
      },
    ],
    ['a rejection', () => Promise.reject(rulesDown)],
    ['a thrown undefined', () => Promise.reject(undefined)],
  ] as const)(
    '%s runs nothing, previews nothing and tells the caller nothing internal',
    async (_, hook) => {
      for (const flags of UNCOMMITTED) {
        audits = [];
        const answer = await via(server({ previewing: hook }), { action: 'query', ...flags });
        expect(answer?.result).toBeUndefined();
        expect(answer?.error?.message).toBe('tool "query" failed unexpectedly');
        expect(JSON.stringify(answer)).not.toContain('db.internal');
        expect(audits.map((event) => event.kind === 'tool-call' && event.outcome)).toEqual([
          'failed',
        ]);
      }
      expect(ran).toEqual([]);
    },
  );
});

describe('a hook that returns', () => {
  test.each([
    ['nothing', asking],
    ['a promise', async (call: McpSplitCall) => asking(call)],
    // The value is never read: `stricter` is the hook that answers a boolean.
    ['false', ((call: McpSplitCall) => !asked.push(call)) as unknown as () => void],
    [
      'after editing what it was handed',
      (call: McpSplitCall) => {
        asking(call);
        call.params['sql'] = 'edited';
        Object.assign(call.params['where'] as object, { id: 'edited' });
      },
    ],
  ] as const)(
    '%s keeps the preview and the prompt, and their audit, byte for byte',
    async (_, hook) => {
      for (const flags of UNCOMMITTED) {
        const params = { sql: 'delete', where: { id: 'one' } };
        const args = { action: 'query', params, ...flags };
        audits = [];
        const plain = await via(server(), args);
        const plainAudits = JSON.stringify(audits);
        audits = [];
        const hooked = await via(server({ previewing: hook }), args);
        expect(JSON.stringify(hooked)).toBe(JSON.stringify(plain));
        expect(JSON.stringify(audits)).toBe(plainAudits);
      }
      expect(asked).toHaveLength(UNCOMMITTED.length);
      expect(ran).toEqual([]);
    },
  );
});

test('a hook that writes into the fields it was handed changes neither the audit nor the tool’s caller', async () => {
  const doors: unknown[] = [];
  const seen: unknown[] = [];
  const meddle = (call: { readonly caller: McpCaller; readonly fields?: object }): void => {
    seen.push(structuredClone(call.fields ?? call.caller.door?.fields));
    for (const fields of [call.fields, call.caller.door?.fields]) {
      if (fields !== undefined) Object.assign(fields, { ticket: 'added by the hook' });
    }
  };
  const tools = TOOLS.map((one) => ({
    ...one,
    handle: async (_args: unknown, caller: McpCaller) => {
      doors.push(caller.door?.fields);
      return jsonResult({ ok: one.name });
    },
  }));
  const text = { description: 'Kept with the call.' };
  const mcp = server(
    {
      fields: { reason: text, ticket: text },
      previewing: meddle,
      miss: meddle,
      stricter: (call) => {
        meddle(call);
        return false;
      },
    },
    { tools },
  );
  await via(mcp, { action: 'query', reason: 'cleanup' });
  await via(mcp, { action: 'nothing', reason: 'cleanup' });
  await via(mcp, { action: 'update', reason: 'cleanup' }, 'write_resource');
  const sent = { reason: 'cleanup' };
  expect(seen).toEqual([sent, sent, sent]);
  expect(doors).toEqual([sent]);
  const audited = audits.map((event) =>
    event.kind === 'tool-call' ? event.caller.door?.fields : event.kind,
  );
  expect(audited).toEqual([sent, sent, sent]);
});

function nestedWhere(depth: number): Record<string, unknown> {
  // arguments + params + where make three containers before the mixed chain.
  let next: unknown = 'leaf';
  for (let i = 3; i < depth; i += 1) next = i % 2 === 0 ? [next] : { next };
  return { id: 'one', next };
}
test('a 256-container preview isolates the hook from the result, input and audit', async () => {
  const params = { sql: 'delete', where: nestedWhere(256) };
  const expected = structuredClone({ ...params, rows: 10 });
  const seen: unknown[] = [];
  const mcp = server({
    fields: { reason: { description: 'Why this call is made.' } },
    previewing: (call) => {
      seen.push({ params: structuredClone(call.params), fields: { ...call.fields } });
      const where = call.params['where'];
      if (typeof where === 'object' && where !== null) Object.assign(where, { id: 'edited' });
      Object.assign(call.fields, { reason: 'edited' });
      Object.assign(call.caller.door?.fields ?? {}, { reason: 'edited' });
    },
  });
  const answer = await via(mcp, { action: 'query', reason: 'cleanup', params });
  expect(seen).toEqual([{ params: expected, fields: { reason: 'cleanup' } }]);
  expect(params).toEqual({ sql: 'delete', where: expected.where });
  expect(JSON.parse(text(answer))).toMatchObject({ preview: true, ran: false, params: expected });
  const decisions = audits.map(
    (event) => event.kind === 'tool-call' && [event.outcome, event.caller.door?.fields],
  );
  expect(decisions).toEqual([['previewed', { reason: 'cleanup' }]]);
  expect(ran).toEqual([]);
});

test('257 containers and 500,000 parsed arrays refuse preview and confirmed execution', async () => {
  const chain: unknown = JSON.parse(`${'['.repeat(500_000)}0${']'.repeat(500_000)}`);
  const mcp = server({ previewing: asking });
  for (const where of [nestedWhere(257), { chain }]) {
    for (const flags of [{}, COMMIT]) {
      audits = [];
      const answer = await via(mcp, { action: 'query', params: { where }, ...flags });
      expect(answer?.result).toHaveProperty('isError', true);
      expect(text(answer)).toMatch(/^X_INPUT_INVALID: .*\n {2}cause: .*256/);
      expect(audits).toEqual([
        expect.objectContaining({ outcome: 'invalid-args', code: 'X_INPUT_INVALID' }),
      ]);
    }
  }
  expect({ asked, ran }).toEqual({ asked: [], ran: [] });
});

describe('what the hook is asked about', () => {
  test('the call as stricter sees it: validated params with defaults, no dispatcher flag, the fields', async () => {
    const mcp = server({
      previewing: asking,
      fields: { reason: { description: 'Why this call is made.' } },
    });
    await via(mcp, {
      action: 'query',
      params: { sql: 'delete', live: true },
      reason: 'cleanup',
    });
    expect(asked.map(({ caller, ...rest }) => ({ ...rest, actor: caller.actor.id }))).toEqual([
      {
        tool: 'delete_resource',
        resource: 'db',
        action: 'query',
        effect: 'delete',
        params: { sql: 'delete', rows: 10 },
        fields: { reason: 'cleanup' },
        actor: 'a1',
      },
    ]);
  });

  test('a write sent to delete_resource, and a read the app demanded there', async () => {
    const mcp = server({ previewing: refusing, stricter: ({ params }) => params['sql'] === 'all' });
    expect(text(await via(mcp, { action: 'update' }))).toStartWith(CODE);
    expect(text(await via(mcp, { action: 'find', params: { sql: 'all' } }))).toStartWith(CODE);
    expect(asked.map((call) => call.effect)).toEqual(['write', 'read']);
    // Not demanded: the read has one door, and that refusal comes first.
    expect(text(await via(mcp, { action: 'find' }))).toStartWith('X_MCP_WRONG_TOOL: ');
    expect(asked).toHaveLength(2);
  });

  test('never a committed call: the tool decides that one, once', async () => {
    const answer = await via(server({ previewing: refusing }), { action: 'query', ...COMMIT });
    expect(text(answer)).toBe('{"ok":"query"}');
    expect(ran).toEqual(['query']);
    expect(asked).toEqual([]);
  });

  test('never an action that declares live: its own preview answers, and its prompt stays', async () => {
    const mcp = server({ previewing: refusing });
    expect(text(await via(mcp, { action: 'own' }))).toBe('{"ok":"own"}');
    expect(text(await via(mcp, { action: 'own', live: true }))).toStartWith(PROMPT);
    expect(text(await via(mcp, { action: 'own', ...COMMIT }))).toBe('{"ok":"own"}');
    expect(ran).toEqual(['own', 'own']);
    expect(asked).toEqual([]);
  });

  test('never a call another gate answers: hidden, out of scope, invalid, or another dispatcher', async () => {
    const calls = [
      [{ action: 'nope' }],
      [{ action: 'hidden' }],
      [{ action: 'scoped' }],
      [{ action: 'query', params: { sql: 7 } }],
      [{ action: 'query' }, 'write_resource'],
      [{ action: 'update' }, 'write_resource'],
      [{ action: 'find' }, 'read_resource'],
    ] as const;
    for (const [args, door] of calls) {
      const plain = await via(server(), args, door);
      const hooked = await via(server({ previewing: refusing }), args, door);
      expect(JSON.stringify(hooked)).toBe(JSON.stringify(plain));
    }
    expect(asked).toEqual([]);
  });

  test('on a tenant server, the tenant actor: on the call, and as the actor it runs as', async () => {
    const ranAs: unknown[] = [];
    const mcp = server(
      {
        previewing: (call) => {
          asking(call);
          ranAs.push(useContext().actor.orgId);
        },
      },
      {
        tenant: {
          arg: 'project',
          resolve: ({ person, value }): Actor | null =>
            value === 'acme' ? agentActor({ id: person.id, orgId: 'org_acme' }) : null,
          list: () => [{ value: 'acme', name: 'ACME' }],
        },
      },
    );
    await via(mcp, { project: 'acme', action: 'query' });
    await via(mcp, { project: 'other', action: 'query' });
    expect(asked.map(({ caller }) => [caller.tenant, caller.actor.orgId])).toEqual([
      ['acme', 'org_acme'],
    ]);
    expect(ranAs).toEqual(['org_acme']);
  });
});

test('boot refuses a previewing that is not a function', () => {
  expect(() => server({ previewing: 'yes' as never })).toThrow(/split\.previewing is/);
});

describe('through defineAppMcp', () => {
  beforeEach(() => definePermissions(['db:use']));
  afterEach(clearPermissions);

  const run = (name: string, input: Readonly<Record<string, unknown>>) => {
    refuseTruncate(input);
    ran.push(name);
    return { ok: true };
  };
  /** An authored tool, and a runtime one whose schema an upstream server wrote. */
  const app = (split?: McpSplitOptions) =>
    defineAppMcp({
      surface: 'meta-split',
      ...(split === undefined ? {} : { split }),
      groups: { ops: { description: 'Operations', tools: ['purge'] } },
      tools: {
        purge: {
          description: 'Purge by statement.',
          input: t.object({ sql: t.string }),
          policy: 'db:use',
          effect: 'delete',
          handle: ({ input }) => run('purge', input),
        },
      },
      catalog: () => ({
        groups: { db: { description: 'The database', tools: ['query'] } },
        tools: [
          runtimeTool({
            name: 'query',
            description: 'Run one statement.',
            inputSchema: { type: 'object', properties: { sql: { type: 'string' } } },
            permission: 'db:use',
            effect: 'delete',
            run: ({ input }) => run('query', input),
          }),
        ],
      }),
    }).server;

  describe.each([
    ['ops', 'purge'],
    ['db', 'query'],
  ] as const)('%s.%s', (resource, action) => {
    const args = { resource, action, params: { sql: 'truncate' } };

    test('the refusal the tool would throw answers the preview and the prompt', async () => {
      const committed = await via(app({ previewing }), { ...args, ...COMMIT });
      expect(text(committed)).toStartWith(CODE);
      for (const flags of UNCOMMITTED) {
        const answer = await via(app({ previewing }), { ...args, ...flags });
        expect(JSON.stringify(answer)).toBe(JSON.stringify(committed));
      }
      expect(ran).toEqual([]);
    });

    test('a caller the policy refuses gets the denial, and the hook is never asked', async () => {
      for (const flags of UNCOMMITTED) {
        const sent = { ...args, ...flags };
        const plain = await via(app(), sent, 'delete_resource', stranger);
        const hooked = await via(app({ previewing: refusing }), sent, 'delete_resource', stranger);
        expect(text(hooked)).toStartWith('X_FORBIDDEN: ');
        expect(JSON.stringify(hooked)).toBe(JSON.stringify(plain));
      }
      expect(asked).toEqual([]);
    });
  });
});
