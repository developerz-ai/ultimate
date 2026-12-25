// `tenant.resolve` throws (#1877). The app's own 4xx is its answer to a member who may not act now
// (no paid plan, a locked account): told as itself, audited as a refusal, never an error line.
// Everything else a lookup can throw was never written for this caller, and stays
// X_MCP_TENANT_UNRESOLVED with nothing of it on the wire.

import { beforeEach, describe, expect, test } from 'bun:test';
import { RemoteActionError } from '@ultimat3/action';
import {
  agentActor,
  ctxOf,
  defineError,
  type ErrorAudience,
  installLogSink,
  runWithContext,
  UltimateError,
} from '@ultimat3/core';
import { notFound, tenancyActorOrgRequired } from '@ultimat3/entity';
import { registerErrorStatus } from '@ultimat3/http';
import type { McpAuditEvent } from './audit-hook';
import type { AnyMcpTool, McpCaller } from './registry';
import { textResult } from './registry';
import { mcpServer } from './server';
import type { McpTenant } from './tenant';
import type { JsonRpcResponse } from './wire';

const PlanRequired = defineError<{ readonly org: string }>({
  code: 'X_TENANT_TEST_PLAN_REQUIRED',
  title: 'this project has no paid plan',
  status: 402,
  cause: (p) => `project ${p.org} has no paid plan, so nothing runs in it`,
  fix: 'x actions show startPlan --json',
  callerFix: 'ask the project owner to choose a plan, then send the same call again',
  meta: (p) => ({ org: p.org, invoice: 'in_operator_only' }),
  problemMeta: ['org'],
});
const Suspended = defineError({
  code: 'X_TENANT_TEST_SUSPENDED',
  title: 'this project is suspended',
  status: 403,
  cause: 'the project is suspended',
  fix: 'x actions show unsuspend --json',
});
const OrgNotFound = defineError({
  code: 'X_TENANT_TEST_ORG_NOT_FOUND',
  title: 'no such organisation',
  status: 404,
  cause: 'SECRET no organisation has that slug',
  fix: 'SECRET x queries show orgBySlug --json',
});
const DirectoryDown = defineError({
  code: 'X_TENANT_TEST_DIRECTORY_DOWN',
  title: 'the directory is down',
  status: 503,
  cause: 'SECRET the directory at db.internal is down',
  fix: 'SECRET restart it',
});
// The other way an app gives its own code a status.
registerErrorStatus({ X_TENANT_TEST_LOCKED: 423, TENANT_TEST_FOREIGN: 403 });

const person: McpCaller = { actor: agentActor({ id: 'p_ada' }), scopes: new Set() };

let ran = 0;
beforeEach(() => {
  ran = 0;
});
const tool = (name: string): AnyMcpTool => ({
  name,
  description: name,
  destructive: false,
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handle: async () => {
    ran += 1;
    return textResult('ran');
  },
});

interface Answered {
  readonly answer: JsonRpcResponse | null;
  readonly text: string;
  readonly structured: unknown;
  readonly events: readonly McpAuditEvent[];
  readonly lines: readonly Record<string, unknown>[];
}

/** One call in project `acme` on a server whose lookup throws `thrown`. */
async function calling(
  thrown: unknown,
  name = 'whoami',
  args: Record<string, unknown> = {},
  errorAudience: ErrorAudience = 'caller',
): Promise<Answered> {
  const tenant: McpTenant = {
    arg: 'project',
    resolve: () => {
      throw thrown;
    },
    list: () => [{ value: 'acme' }],
    discover: 'list_resources',
  };
  const events: McpAuditEvent[] = [];
  const lines: Record<string, unknown>[] = [];
  const mcp = mcpServer({
    tenant,
    errorAudience,
    surface: 'meta',
    groups: { crm: { description: 'The CRM', tools: ['find'] } },
    tools: [tool('find'), tool('whoami')],
    onAudit: (event) => {
      events.push(event);
    },
  });
  const release = installLogSink((line) => lines.push(JSON.parse(line) as Record<string, unknown>));
  try {
    const answer = await runWithContext(ctxOf({}), () =>
      mcp.handle(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: { project: 'acme', ...args } },
        },
        person,
      ),
    );
    const result = (answer?.result ?? {}) as {
      content?: { text: string }[];
      structuredContent?: unknown;
    };
    return {
      answer,
      text: result.content?.[0]?.text ?? '',
      structured: result.structuredContent,
      events,
      lines,
    };
  } finally {
    release();
  }
}

describe('the app’s own 4xx is the answer', () => {
  test('a 402 is told as itself on a tool, list_resources and describe_resource, and nothing runs', async () => {
    for (const [name, args] of [
      ['whoami', {}],
      ['list_resources', {}],
      ['describe_resource', { resources: ['crm'] }],
      ['manage_resource', { resource: 'crm', action: 'find' }],
    ] as const) {
      const { answer, text, structured } = await calling(
        new PlanRequired({ org: 'acme' }),
        name,
        args,
      );
      expect(answer?.error).toBeUndefined();
      expect(answer?.result).toMatchObject({ isError: true });
      expect(text).toBe(
        [
          'X_TENANT_TEST_PLAN_REQUIRED: this project has no paid plan',
          '  cause: project acme has no paid plan, so nothing runs in it',
          '  fix:   ask the project owner to choose a plan, then send the same call again',
        ].join('\n'),
      );
      // The declared `meta` alone, as on every other refusal.
      expect(structured).toEqual({ code: 'X_TENANT_TEST_PLAN_REQUIRED', meta: { org: 'acme' } });
    }
    expect(ran).toBe(0);
  });

  test('a developer audience reads the developer’s fix', async () => {
    const { text } = await calling(new PlanRequired({ org: 'acme' }), 'whoami', {}, 'developer');
    expect(text).toContain('  fix:   x actions show startPlan --json');
  });

  test('it is audited as refused under its own code, and no line is an error', async () => {
    const { events, lines } = await calling(new Suspended());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'tool-call',
      tool: 'whoami',
      outcome: 'refused',
      code: 'X_TENANT_TEST_SUSPENDED',
    });
    expect(lines.map((line) => [line['level'], line['msg']])).toEqual([
      ['warn', 'mcp.tool-call.refused'],
    ]);
  });

  test('a code of the app’s own given its status by registerErrorStatus counts too', async () => {
    const locked = new UltimateError({
      code: 'X_TENANT_TEST_LOCKED',
      cause: 'the project is locked for a legal reason',
      fix: 'x actions show unlock --json',
    });
    expect((await calling(locked)).text).toStartWith('X_TENANT_TEST_LOCKED: ');
  });

  test('one that wraps what a library threw says its own words alone', async () => {
    const wrapped = new PlanRequired(
      { org: 'acme' },
      { sourceError: new Error('SECRET billing.internal answered 404') },
    );
    const { answer, text } = await calling(wrapped);
    expect(text).toStartWith('X_TENANT_TEST_PLAN_REQUIRED: ');
    expect(JSON.stringify(answer)).not.toContain('SECRET');
  });
});

describe('everything else a lookup throws stays X_MCP_TENANT_UNRESOLVED', () => {
  const trap = new Error('SECRET trap');
  const hostile = new Proxy(new Suspended(), {
    get(target, key, receiver) {
      if (key === 'meta') throw trap;
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  const cases: readonly (readonly [string, unknown])[] = [
    ['a plain Error', new Error('SECRET pool exhausted at db.internal')],
    ['nothing at all', undefined],
    ['the app’s own 5xx', new DirectoryDown()],
    // A framework 4xx is a library answering the resolver's own question, not this caller's.
    ['the entity layer’s row not found (404)', notFound('SECRET Org', 'org_7f3')],
    [
      'the tenancy guard on a read as the person (403)',
      tenancyActorOrgRequired({
        entityName: 'SECRET Org',
        operation: 'findMany',
        actorId: 'p_ada',
        actorKind: 'agent',
      }),
    ],
    [
      'the policy layer’s denial (403)',
      new UltimateError({ code: 'X_FORBIDDEN', cause: 'SECRET org:read denied', fix: 'SECRET' }),
    ],
    // `null` is how an app says "no such tenant for you"; a 404 beside it would tell which exist.
    ['the app’s own 404', new OrgNotFound()],
    // Another service's answer to this server, whose code this app happens to own as well.
    [
      'a remote 402 of the same code',
      new RemoteActionError({
        action: 'billing',
        status: 402,
        code: 'X_TENANT_TEST_PLAN_REQUIRED',
        cause: 'SECRET the caller’s own service has no plan',
        fix: 'SECRET',
      }),
    ],
    [
      'a code nobody gave a status',
      new UltimateError({ code: 'X_TENANT_TEST_UNDECLARED', cause: 'SECRET', fix: 'SECRET' }),
    ],
    // A tool result has no place for it, so it would have been answered `failed unexpectedly`.
    [
      'a code that is not X_SCREAMING_SNAKE',
      new UltimateError({ code: 'TENANT_TEST_FOREIGN', cause: 'SECRET', fix: 'SECRET' }),
    ],
    // Not built in this process: its cause and fix are somebody else's text.
    [
      'an object that only carries the code',
      { code: 'X_TENANT_TEST_SUSPENDED', cause: 'SECRET', fix: 'SECRET' },
    ],
    ['a value that refuses to be read', hostile],
  ];
  for (const [what, thrown] of cases) {
    test(what, async () => {
      const { answer, text, events, lines } = await calling(thrown);
      expect(text).toStartWith('X_MCP_TENANT_UNRESOLVED: ');
      expect(JSON.stringify(answer)).not.toContain('SECRET');
      expect(events[0]).toMatchObject({ outcome: 'failed', code: 'X_MCP_TENANT_UNRESOLVED' });
      expect(lines.map((line) => [line['level'], line['msg']])).toEqual([
        ['error', 'mcp.tenant.unresolved'],
        ['error', 'mcp.tool-call.failed'],
      ]);
      expect(ran).toBe(0);
    });
  }
});
