// `split.miss`: a dispatcher call whose `{ resource, action }` locates nothing. With no hook, or a
// hook that returns, the answer is the hidden not-found, byte for byte. A hook that throws makes
// its error the call's answer, rendered and audited once as a thrown refusal. On a `tenant` server
// the hook is asked after the tenant step, with the tenant actor.

import { beforeEach, describe, expect, test } from 'bun:test';
import type { Actor } from '@ultimat3/core';
import { agentActor, ctxOf, defineError, runWithContext } from '@ultimat3/core';
import type { McpAuditEvent } from './audit-hook';
import type { McpSplitMiss, McpSplitOptions } from './meta-split-options';
import type { AnyMcpTool, McpCaller } from './registry';
import { jsonResult } from './registry';
import type { McpServerInput } from './server';
import { mcpServer } from './server';
import type { JsonRpcResponse } from './wire';

const NotConnected = defineError({
  code: 'X_MCP_SPLIT_MISS_TEST_NOT_CONNECTED',
  title: 'the connector is not connected',
  status: 409,
  cause: 'this project has no connector of that kind',
  fix: 'x errors explain X_MCP_SPLIT_MISS_TEST_NOT_CONNECTED',
  callerFix: 'Do not retry. Ask the user to connect it.',
  meta: (input: { readonly resource: string }) => ({ connect: input.resource }),
  problemMeta: ['connect'],
});

const call = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: '2.0' as const,
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});
const text = (response: JsonRpcResponse | null): string =>
  (response?.result as { content?: { text: string }[] } | undefined)?.content?.[0]?.text ?? '';

const agent: McpCaller = {
  actor: agentActor({ id: 'a1', orgId: 'o1' }),
  scopes: new Set(),
};

let ran: string[] = [];
let asked: McpSplitMiss[] = [];
let audits: McpAuditEvent[] = [];

const find: AnyMcpTool = {
  name: 'find',
  description: 'find',
  inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  destructive: false,
  handle: async () => {
    ran.push('find');
    return jsonResult({ ok: 'find' });
  },
};
/** In the group, and hidden from `agent`, who holds no `admin` role. */
const secret: AnyMcpTool = { ...find, name: 'secret', visibleTo: ['admin'] };

const server = (split?: McpSplitOptions, extra: Partial<McpServerInput> = {}) =>
  mcpServer({
    surface: 'meta-split',
    groups: { crm: { description: 'The CRM', tools: ['find', 'secret'] } },
    tools: [find, secret],
    onAudit: (event) => {
      audits.push(event);
    },
    ...(split === undefined ? {} : { split }),
    ...extra,
  });

const via = (mcp: ReturnType<typeof mcpServer>, door: string, args: Record<string, unknown>) =>
  runWithContext(ctxOf({}), () => mcp.handle(call(door, args), agent));

const asking = (missed: McpSplitMiss): void => {
  asked.push(missed);
};
const refusing = (missed: McpSplitMiss): never => {
  asked.push(missed);
  throw new NotConnected({ resource: missed.resource });
};

beforeEach(() => {
  ran = [];
  asked = [];
  audits = [];
});

const MISSES = [
  ['read_resource', { resource: 'github', action: 'list_issues', params: { repo: 'r' } }],
  ['write_resource', { resource: 'crm', action: 'nope' }],
  ['delete_resource', { resource: 'github', action: 'drop', params: { id: 'x' } }],
] as const;

describe('a call that locates nothing', () => {
  test('with no hook, and with a hook that returns, answers the hidden not-found byte for byte', async () => {
    for (const [door, args] of MISSES) {
      const plain = await via(server(), door, args);
      const plainAudits = JSON.stringify(audits);
      audits = [];
      const hooked = await via(server({ miss: asking }), door, args);
      expect(JSON.stringify(hooked)).toBe(JSON.stringify(plain));
      expect(JSON.stringify(audits)).toBe(plainAudits);
      audits = [];
      expect(plain?.error?.message).toContain('not found');
    }
    expect(asked).toHaveLength(MISSES.length);
  });

  test('the hook sees the dispatcher, the address and the params as sent, {} when absent', async () => {
    const mcp = server({ miss: asking });
    await via(mcp, 'read_resource', MISSES[0][1]);
    await via(mcp, 'write_resource', MISSES[1][1]);
    expect(asked.map(({ caller, ...rest }) => ({ ...rest, actor: caller.actor.id }))).toEqual([
      {
        tool: 'read_resource',
        resource: 'github',
        action: 'list_issues',
        params: { repo: 'r' },
        actor: 'a1',
      },
      { tool: 'write_resource', resource: 'crm', action: 'nope', params: {}, actor: 'a1' },
    ]);
  });

  const rejecting = async (missed: McpSplitMiss): Promise<void> => {
    await Promise.resolve();
    refusing(missed);
  };

  test.each([
    ['throws', refusing],
    ['rejects', rejecting],
  ] as const)(
    'a hook that %s answers the call: the coded refusal, its meta, audited once',
    async (_, miss) => {
      audits = [];
      // The caller audience: the agent reads the error's `callerFix`, as for any thrown refusal.
      const mcp = server({ miss }, { errorAudience: 'caller' });
      const answer = await via(mcp, 'read_resource', MISSES[0][1]);
      const result = answer?.result as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      };
      expect(result.isError).toBe(true);
      expect(text(answer)).toStartWith('X_MCP_SPLIT_MISS_TEST_NOT_CONNECTED: ');
      expect(text(answer)).toContain('Ask the user to connect it.');
      expect(JSON.stringify(result.structuredContent)).toContain('"connect":"github"');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        kind: 'tool-call',
        tool: 'list_issues',
        code: 'X_MCP_SPLIT_MISS_TEST_NOT_CONNECTED',
      });
      expect(ran).toEqual([]);
    },
  );

  test('a grouped tool hidden from the caller is a miss: asked, never run, hidden when it returns', async () => {
    const address = { resource: 'crm', action: 'secret', params: { id: 'c1' } };
    const plain = await via(server(), 'read_resource', address);
    const hooked = await via(server({ miss: asking }), 'read_resource', address);
    expect(JSON.stringify(hooked)).toBe(JSON.stringify(plain));
    expect(plain?.error?.message).toContain('not found');
    expect(asked.map((one) => one.action)).toEqual(['secret']);
    expect(ran).toEqual([]);
  });

  test('a located tool never asks the hook', async () => {
    const mcp = server({ miss: refusing });
    const answer = await via(mcp, 'read_resource', {
      resource: 'crm',
      action: 'find',
      params: { id: 'c1' },
    });
    expect(text(answer)).toBe('{"ok":"find"}');
    // Located but on the wrong dispatcher: that refusal, never the hook's.
    const wrong = await via(mcp, 'write_resource', { resource: 'crm', action: 'find' });
    expect(text(wrong)).toStartWith('X_MCP_WRONG_TOOL: ');
    expect(asked).toEqual([]);
  });

  test('boot refuses a miss that is not a function', () => {
    expect(() => server({ miss: 'yes' as never })).toThrow(/split\.miss is/);
  });
});

describe('on a tenant server', () => {
  const tenantServer = (split: McpSplitOptions) =>
    server(split, {
      tenant: {
        arg: 'project',
        resolve: ({ person, value }): Actor | null =>
          value === 'acme' ? agentActor({ id: person.id, orgId: 'org_acme' }) : null,
        list: () => [{ value: 'acme', name: 'ACME' }],
      },
    });

  test('the hook is asked after the tenant step, with the tenant actor', async () => {
    const mcp = tenantServer({ miss: asking });
    await via(mcp, 'read_resource', { project: 'acme', resource: 'github', action: 'list' });
    expect(asked.map((one) => one.caller.actor.orgId)).toEqual(['org_acme']);
    expect(asked[0]?.caller.tenant).toBe('acme');
  });

  test('a tenant the person is not in never reaches the hook', async () => {
    const mcp = tenantServer({ miss: refusing });
    const answer = await via(mcp, 'read_resource', {
      project: 'other',
      resource: 'github',
      action: 'list',
    });
    expect(answer?.error?.message).toContain('not found');
    expect(asked).toEqual([]);
  });
});
