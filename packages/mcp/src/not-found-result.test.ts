// `notFound: 'result'`: a call whose tool exists and whose arguments reach nothing is answered as a
// tool result the model reads. First what it must never become: an oracle. TWIN servers answer the
// same calls, one holding hidden resources and actions and one that never had them, and every answer
// is the same bytes, suggestions included. Then the wording, and that the default is untouched.

import { describe, expect, test } from 'bun:test';
import { agentActor, ctxOf, runWithContext } from '@ultimat3/core';
import type { McpAuditEvent } from './audit-hook';
import type { AnyMcpTool, McpCaller } from './registry';
import { jsonResult } from './registry';
import type { McpServerInput } from './server';
import { mcpServer } from './server';
import { settled } from './server-catalog';
import type { JsonRpcResponse } from './wire';
import { METHOD_NOT_FOUND } from './wire';

const read = (name: string, extra: Partial<AnyMcpTool> = {}): AnyMcpTool => ({
  name,
  description: name,
  inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  destructive: false,
  handle: async () => jsonResult({ ran: name }),
  ...extra,
});
const ADMIN = { visibleTo: ['admin'] } as const;

const SHOWN = [
  read('github.search_issues'),
  read('github.get_issue'),
  read('github.close_issue', { destructive: true, effect: 'write' }),
  read('linear.search_issues'),
];
/** In the catalog of one twin alone, and never for `agent`, who holds no `admin` role. */
const HIDDEN = [
  read('github.search_secrets', ADMIN),
  read('github.drop_repo', { ...ADMIN, destructive: true, effect: 'delete' }),
  read('payroll.list_salaries', ADMIN),
];

const TENANTS: Record<string, string> = { 'acme/app': 'org_acme', 'rival/app': 'org_rival' };

interface TwinOptions {
  readonly surface?: 'meta' | 'meta-split';
  readonly hidden: boolean;
  readonly input?: Partial<McpServerInput>;
}

function twin({ surface = 'meta-split', hidden, input = {} }: TwinOptions) {
  const audits: McpAuditEvent[] = [];
  const tools = [...SHOWN, ...(hidden ? HIDDEN : []), read('docs')];
  const named = (prefix: string) =>
    tools.map((tool) => tool.name).filter((name) => name.startsWith(`${prefix}.`));
  const server = mcpServer({
    surface,
    groups: {
      github: { description: 'GitHub', tools: named('github') },
      linear: { description: 'Linear', tools: named('linear') },
      ...(hidden ? { payroll: { description: 'Payroll', tools: named('payroll') } } : {}),
    },
    tools,
    errorAudience: 'caller',
    notFound: 'result',
    onAudit: (event) => {
      audits.push(event);
    },
    ...input,
  });
  return { server, audits };
}

const agent: McpCaller = { actor: agentActor({ id: 'a1', orgId: 'o1' }), scopes: new Set() };

const ask = (
  server: ReturnType<typeof mcpServer>,
  name: string,
  args: Record<string, unknown>,
): Promise<JsonRpcResponse | null> =>
  runWithContext(ctxOf({}), () =>
    server.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      agent,
    ),
  );

const text = (answer: JsonRpcResponse | null): string =>
  (answer?.result as { content?: { text: string }[] } | undefined)?.content?.[0]?.text ?? '';

/** Every way to name a thing that is hidden, or nearly: as it is, one letter off, under another name. */
const PROBES: readonly (readonly [string, string])[] = [
  ['github', 'github.search_secrets'],
  ['github', 'github.search_secret'],
  ['github', 'search_secrets'],
  ['github', 'github.drop_repo'],
  ['github', 'github.drop_rep'],
  ['payroll', 'payroll.list_salaries'],
  ['payrol', 'payroll.list_salaries'],
  ['payroll', 'list_salaries'],
  ['github', 'payroll.list_salaries'],
  ['linear', 'github.search_secrets'],
  ['payroll', 'github.search_issues'],
];

const HIDDEN_NAMES = ['search_secrets', 'drop_repo', 'payroll', 'list_salaries'];

/** What an answer says beyond the words the caller sent itself: nothing hidden may be in it. */
const namesHidden = (answer: JsonRpcResponse | null): readonly string[] =>
  HIDDEN_NAMES.filter((name) => JSON.stringify(answer).includes(name));

describe('a hidden resource answers as one that does not exist', () => {
  test.each(['read_resource', 'write_resource', 'delete_resource'])(
    '%s: the twins answer every probe with the same bytes, and name nothing hidden',
    async (door) => {
      const holds = twin({ hidden: true });
      const never = twin({ hidden: false });
      for (const [resource, action] of PROBES) {
        for (const extra of [{}, { params: { id: 'x' } }, { params: { nope: 1 } }]) {
          const args = { resource, action, ...extra };
          const withHidden = await ask(holds.server, door, args);
          expect(JSON.stringify(withHidden)).toBe(
            JSON.stringify(await ask(never.server, door, args)),
          );
          expect(namesHidden(withHidden)).toEqual([]);
        }
      }
      expect(holds.audits.map((event) => event.kind === 'tool-call' && event.outcome)).toEqual(
        holds.audits.map(() => 'hidden'),
      );
    },
  );

  test('manage_resource, on the one-dispatcher surface', async () => {
    const holds = twin({ hidden: true, surface: 'meta' });
    const never = twin({ hidden: false, surface: 'meta' });
    for (const [resource, action] of PROBES) {
      const withHidden = await ask(holds.server, 'manage_resource', { resource, action });
      expect(JSON.stringify(withHidden)).toBe(
        JSON.stringify(await ask(never.server, 'manage_resource', { resource, action })),
      );
      expect(namesHidden(withHidden)).toEqual([]);
    }
  });

  test('describe_resource, alone and beside a resource that is there', async () => {
    const holds = twin({ hidden: true });
    const never = twin({ hidden: false });
    for (const resources of [['payroll'], ['payrol'], ['github', 'payroll'], ['payroll', 'nope']]) {
      const withHidden = await ask(holds.server, 'describe_resource', { resources });
      expect(JSON.stringify(withHidden)).toBe(
        JSON.stringify(await ask(never.server, 'describe_resource', { resources })),
      );
      expect(text(withHidden)).toStartWith('X_MCP_TOOL_UNKNOWN: ');
      expect(namesHidden(withHidden)).toEqual([]);
    }
  });

  test('a hidden tool of a per-caller catalog', async () => {
    const serving = (names: readonly AnyMcpTool[]) =>
      twin({
        hidden: false,
        input: {
          catalog: async () =>
            settled(
              {
                tools: names,
                groups: { crm: { description: 'CRM', tools: names.map((t) => t.name) } },
              },
              () => undefined,
            ),
        },
      }).server;
    const shown = read('crm.find');
    const holds = serving([shown, read('crm.find_all', ADMIN)]);
    const never = serving([shown]);
    for (const action of ['crm.find_all', 'crm.find_al', 'find_all']) {
      const args = { resource: 'crm', action };
      const withHidden = await ask(holds, 'read_resource', args);
      expect(JSON.stringify(withHidden)).toBe(
        JSON.stringify(await ask(never, 'read_resource', args)),
      );
      expect(JSON.stringify(withHidden)).not.toContain('find_all');
    }
  });

  test('a tenant of somebody else answers as one nobody has, whatever is asked in it', async () => {
    const { server } = twin({
      hidden: true,
      input: {
        tenant: {
          arg: 'project',
          resolve: ({ person, value }) =>
            value === 'acme/app'
              ? agentActor({ id: person.id, orgId: TENANTS[value] ?? '' })
              : null,
          list: () => [{ value: 'acme/app' }],
        },
      },
    });
    const calls: readonly (readonly [string, Record<string, unknown>])[] = [
      ['read_resource', { resource: 'github', action: 'github.search_issues' }],
      ['read_resource', { resource: 'payroll', action: 'payroll.list_salaries' }],
      ['describe_resource', { resources: ['github'] }],
      ['docs', {}],
    ];
    const answers = new Set<string>();
    for (const [name, args] of calls) {
      const theirs = await ask(server, name, { project: 'rival/app', ...args });
      const nobodys = await ask(server, name, { project: 'acme/ap', ...args });
      expect(JSON.stringify(theirs)).toBe(JSON.stringify(nobodys));
      answers.add(JSON.stringify(theirs));
    }
    expect(answers.size).toBe(1);
    // And the same words as a resource that is not there, in a project that is.
    const unplaced = await ask(server, 'read_resource', {
      project: 'acme/app',
      resource: 'zzz',
      action: 'qqq',
    });
    expect([...answers]).toEqual([JSON.stringify(unplaced)]);
  });
});

const membership = {
  arg: 'project',
  resolve: ({ person, value }: { person: { id: string }; value: string }) =>
    value === 'acme/app' ? agentActor({ id: person.id, orgId: 'org_acme' }) : null,
  list: () => [{ value: 'acme/app' }],
};

describe('what the answer says', () => {
  test('a result the model reads, with a code, the nearest names it can see and the next call', async () => {
    const { server } = twin({
      hidden: true,
      input: { tenant: { ...membership, discover: 'list_resources' } },
    });
    const answer = await ask(server, 'read_resource', {
      project: 'acme/app',
      resource: 'github',
      action: 'search_issues',
    });
    expect(answer?.error).toBeUndefined();
    expect(answer?.result).toMatchObject({ isError: true });
    expect(text(answer)).toBe(
      [
        'X_MCP_TOOL_UNKNOWN: no such tool for this caller',
        '  cause: no project, resource or action of that name is reachable with this token',
        '  fix:   Do not retry this call as it is. The nearest this token reaches: {"resource":"github","action":"github.search_issues"}. Call list_resources({}) for every project this token reaches, and list_resources({ project }) for its resources and actions.',
      ].join('\n'),
    );
  });

  test.each([
    ['github', 'github.serch_issues', ['github/github.search_issues']],
    ['githib', 'get_issue', ['github/github.get_issue']],
    ['sentry', 'search_issues', ['github/github.search_issues', 'linear/linear.search_issues']],
    ['linear', 'github.get_issue', ['github/github.get_issue']],
    ['linear', 'serch_issues', ['linear/linear.search_issues']],
    ['stripe', 'refund_payment', []],
    ['constructor', '__proto__', []],
    ['x'.repeat(100_000), 'y'.repeat(100_000), []],
  ])('%p and %p suggest %p', async (resource, action, expected) => {
    const answer = text(
      await ask(twin({ hidden: true }).server, 'read_resource', { resource, action }),
    );
    const named = [...answer.matchAll(/\{"resource":"([^"]+)","action":"([^"]+)"\}/g)];
    expect(named.map((match) => `${match[1]}/${match[2]}`)).toEqual(expected);
  });

  test('describe_resource names the nearest resource', async () => {
    const { server } = twin({ hidden: true });
    expect(text(await ask(server, 'describe_resource', { resources: ['githb'] }))).toContain(
      '{"resource":"github"}',
    );
  });

  test('the `miss` hook still answers first, and is audited as before', async () => {
    const asked: string[] = [];
    const { server, audits } = twin({
      hidden: true,
      input: { split: { miss: ({ resource }) => void asked.push(resource) } },
    });
    const args = { resource: 'zzz', action: 'qqq' };
    expect(text(await ask(server, 'read_resource', args))).toStartWith('X_MCP_TOOL_UNKNOWN: ');
    expect(asked).toEqual(['zzz']);
    const plain = twin({ hidden: true, input: { notFound: 'error' } });
    expect((await ask(plain.server, 'read_resource', args))?.error?.code).toBe(METHOD_NOT_FOUND);
    const untimed = (events: readonly McpAuditEvent[]) => events.map(({ at: _, ...rest }) => rest);
    expect(untimed(audits)).toEqual(untimed(plain.audits));
  });

  test('a tool name nobody was shown stays the unknown tool the specification answers', async () => {
    const { server } = twin({ hidden: true, input: { tenant: membership } });
    for (const project of ['acme/app', 'rival/app']) {
      for (const name of ['github.search_issues', 'payroll.list_salaries', 'nope']) {
        const answer = await ask(server, name, { project });
        expect(answer?.error?.code).toBe(METHOD_NOT_FOUND);
        expect(answer?.error?.message).toStartWith(`tool not found: ${name} — `);
      }
    }
  });

  test('a flat server: the tenant that puts a shown tool out of reach, not a hidden tool', async () => {
    const server = mcpServer({
      tools: [read('quote'), read('wages', ADMIN)],
      notFound: 'result',
      tenant: membership,
    });
    const foreign = text(await ask(server, 'quote', { project: 'rival/app' }));
    expect(foreign).toContain('no project or tool of that name is reachable with this token');
    expect(foreign).toContain('list_tenants({})');
    for (const project of ['acme/app', 'rival/app']) {
      const hidden = await ask(server, 'wages', { project });
      const absent = await ask(server, 'wagon', { project });
      expect(hidden?.error?.code).toBe(METHOD_NOT_FOUND);
      expect(JSON.stringify(hidden).replace('wages', 'wagon')).toBe(JSON.stringify(absent));
    }
  });

  describe('a tool that only the caller’s own catalog holds', () => {
    let fails = false;
    /** The person is shown `quote`, and `wages` where they may see it; in a tenant, neither is. */
    const serving = (holds: boolean, notFound: 'result' | 'error' = 'result') =>
      mcpServer({
        tools: [read('docs')],
        notFound,
        tenant: membership,
        catalog: async (caller) => {
          if (fails) return Promise.reject(new TypeError('the connections cannot be read'));
          const mine = [read('quote'), ...(holds ? [read('wages', ADMIN)] : [])];
          return { tools: caller.tenant === undefined ? mine : [] };
        },
      });

    test('is out of reach by the tenant, as one of the boot’s is', async () => {
      const server = serving(true);
      for (const project of ['acme/app', 'acme/ap', 'rival/app']) {
        const answer = await ask(server, 'quote', { project });
        expect(answer?.error).toBeUndefined();
        expect(text(answer)).toStartWith('X_MCP_TOOL_UNKNOWN: ');
      }
    });

    test('and one it hides, or does not hold, stays the unknown tool', async () => {
      for (const project of ['acme/app', 'rival/app']) {
        const hidden = await ask(serving(true), 'wages', { project });
        expect(hidden?.error?.code).toBe(METHOD_NOT_FOUND);
        expect(JSON.stringify(hidden)).toBe(
          JSON.stringify(await ask(serving(false), 'wages', { project })),
        );
      }
    });

    test('a catalog that cannot be read says so, for every name and tenant alike', async () => {
      fails = true;
      try {
        const answers = new Set<string>();
        for (const name of ['quote', 'wages', 'nope']) {
          const answer = await ask(serving(true), name, { project: 'rival/app' });
          answers.add(JSON.stringify(answer));
        }
        expect([...answers]).toHaveLength(1);
        expect([...answers][0]).toContain('X_MCP_CATALOG_UNRESOLVED');
        // Where nobody asked for a result, the catalog of a person is not read for a stranger's tenant.
        const plain = await ask(serving(true, 'error'), 'quote', { project: 'rival/app' });
        expect(plain?.error?.code).toBe(METHOD_NOT_FOUND);
      } finally {
        fails = false;
      }
    });
  });

  test('unsaid, every answer is the protocol error it was', async () => {
    const { server } = twin({ hidden: true, input: { notFound: undefined, tenant: membership } });
    for (const project of ['acme/app', 'rival/app']) {
      const answer = await ask(server, 'read_resource', { project, resource: 'zzz', action: 'q' });
      expect(answer?.error?.code).toBe(METHOD_NOT_FOUND);
    }
  });
});
