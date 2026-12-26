// One failing tool is one event in the monitor, also for a route that asks the server in its own
// process: `mcpThrown` hands it the very object the tool threw, and core counts an object once per
// request (#1993). Through the real HTTP pipeline, because its report is the second one. Beside each
// case the one that has to stay as it was: another process, a second failure, a silent answer.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { MemoryErrorReporter } from '@ultimat3/core';
import {
  agentActor,
  ctxOf,
  InternalError,
  installLogSink,
  memoryErrorReporter,
  reportError,
  resetErrorReporting,
  runWithContext,
  UltimateError,
} from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import type { RouteHandler } from '@ultimat3/http';
import {
  defineHttpConfig,
  httpPipeline,
  httpRouter,
  jsonResponse,
  registerErrorStatus,
  resetErrorStatus,
} from '@ultimat3/http';
import { clearPermissions, definePermissions } from '@ultimat3/policy';
import type { AnyMcpTool, JsonRpcResponse, McpCaller, McpPrompt } from './index';
import { defineAppMcp, mcpServer, mcpThrown, t } from './index';
import type { McpServerInput } from './server-input';

const caller: McpCaller = {
  actor: agentActor({ id: 'a1', orgId: 'o1', roles: [] }),
  scopes: new Set<string>(),
};
/** What only this process may read of a failure. */
const INTERNAL = 'db-1.internal';
const OVER_MCP = 'mcp tools/call';
const ROUTE = 'GET /reports';

let monitor: MemoryErrorReporter;
let release: () => void = () => undefined;

beforeEach(() => {
  monitor = memoryErrorReporter();
  installErrorReporter(monitor);
  release = installLogSink(() => undefined);
});
afterEach(() => {
  release();
  resetErrorReporting();
  resetErrorStatus();
  clearPermissions();
});

const operations = () => monitor.events.map((event) => event.scope.operation);

/** App code that throws `error` — the input of a case, never its verdict. */
const raising = (error: unknown) => (): never => {
  throw error;
};
const tool = (name: string, error: unknown): AnyMcpTool => ({
  name,
  description: name,
  inputSchema: { type: 'object', properties: {} },
  handle: async () => raising(error)(),
});
const serving = (error: unknown, extra: Partial<McpServerInput> = {}) =>
  mcpServer({ errorAudience: 'caller', tools: [tool('reports.export', error)], ...extra });

const callOf = (name: string) => ({
  jsonrpc: '2.0' as const,
  id: 1,
  method: 'tools/call',
  params: { name, arguments: {} },
});
const ask = (server: ReturnType<typeof mcpServer>, body: unknown = callOf('reports.export')) =>
  server.handle(body, caller);
const inRequest = <T>(run: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ requestId: 'req-1' }), run);

/** All a caller in another process has: the answer, as text. */
const overTheWire = (answer: JsonRpcResponse | null): JsonRpcResponse | null =>
  JSON.parse(JSON.stringify(answer)) as JsonRpcResponse | null;
/** A new error made of the answer, which is what a route raises when there is nothing to raise. */
const fromAnswer = (answer: JsonRpcResponse | null) =>
  new UltimateError({ code: 'X_INTERNAL', cause: JSON.stringify(answer), fix: 'x logs' });
/** A route's whole part in it: raise what the tool threw, or an error of its own. */
const answerOrRaise = (answer: JsonRpcResponse | null): Response => {
  const failed = mcpThrown(answer);
  if (failed !== undefined) throw failed.error;
  throw fromAnswer(answer);
};

const get = async (handler: RouteHandler): Promise<{ status: number; body: string }> => {
  const pipeline = httpPipeline({
    table: httpRouter([
      { method: 'GET', path: '/reports', meta: { name: 'reports', auth: 'public' }, handler },
    ]),
    config: defineHttpConfig({ rateLimit: { scope: 'process' }, dev: false, buildId: null }),
  });
  const answer = await pipeline.handle(new Request('http://app.test/reports'), { role: 'web' });
  return { status: answer.status, body: await answer.text() };
};

const diskFull = () => new InternalError({ cause: `${INTERNAL}: the disk is full`, fix: 'df -h' });

describe('a tool that fails once', () => {
  test('asked over MCP is one event', async () => {
    await inRequest(() => ask(serving(diskFull())));
    expect(operations()).toEqual([OVER_MCP]);
  });

  // The issue's example: `reportError` stands where the pipeline would for a 5xx.
  test('asked by a route in the same process is one event too, and it is the tool’s', async () => {
    const thrown = diskFull();
    await inRequest(async () => {
      const failed = mcpThrown(await ask(serving(thrown)));
      reportError(failed?.error, { source: 'http', scope: { operation: 'POST /reports' } });
    });
    expect(operations()).toEqual([OVER_MCP]);
    expect(monitor.events[0]?.error).toBe(thrown);
  });

  test.each([
    ['a framework error', diskFull()],
    ['an error nobody coded', new TypeError(`${INTERNAL} is not a function`)],
    ['a driver’s own code', Object.assign(new Error(INTERNAL), { code: '23505' })],
    [
      'a coded 5xx',
      new UltimateError({
        code: 'X_DB_STATEMENT_FAILED',
        cause: INTERNAL,
        fix: `psql ${INTERNAL}`,
      }),
    ],
  ])(
    '%s is one event through the real pipeline, which tells its client nothing of it',
    async (_, thrown) => {
      const answer = await get(async () => answerOrRaise(await ask(serving(thrown))));
      expect(answer.status).toBe(500);
      expect(answer.body).not.toContain(INTERNAL);
      expect(operations()).toEqual([OVER_MCP]);
      expect(monitor.events[0]?.error).toBe(thrown);
    },
  );

  test.each(['flat', 'meta', 'meta-split'] as const)('on the %s surface', async (surface) => {
    const grouped = surface !== 'flat';
    const server = serving(diskFull(), {
      tools: [{ ...tool('export', diskFull()), effect: 'delete' }],
      surface,
      ...(grouped ? { groups: { reports: { description: 'R', tools: ['export'] } } } : {}),
    });
    const door = surface === 'meta' ? 'manage_resource' : 'delete_resource';
    const inner = { resource: 'reports', action: 'export', params: {} };
    const flags = surface === 'meta-split' ? { live: true, confirmed_by_user: true } : {};
    const params = grouped
      ? { name: door, arguments: { ...inner, ...flags } }
      : { name: 'export', arguments: {} };
    await get(async () => answerOrRaise(await ask(server, { ...callOf(''), params })));
    expect(operations()).toEqual([OVER_MCP]);
  });

  test('on the modern era, whose answer is stamped on a new object', async () => {
    const coded = new UltimateError({ code: 'X_DB_STATEMENT_FAILED', cause: 'c', fix: 'f' });
    const body = callOf('reports.export');
    const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
    const modern = { ...body, params: { ...body.params, _meta } };
    await get(async () => {
      const answer = await ask(serving(coded), modern);
      expect(JSON.stringify(answer)).toContain('"resultType":"complete"');
      return answerOrRaise(answer);
    });
    expect(operations()).toEqual([OVER_MCP]);
  });

  test('a resource that cannot be read is one event as well, coded or not', async () => {
    const reading = (error: unknown) => ({
      uri: 'ultimate://notes',
      name: 'notes',
      description: 'notes',
      mimeType: 'text/plain',
      read: raising(error),
    });
    const body = { ...callOf(''), method: 'resources/read', params: { uri: 'ultimate://notes' } };
    const asked = (error: unknown) =>
      ask(serving(undefined, { resources: [reading(error)] }), body);
    for (const thrown of [diskFull(), new TypeError(INTERNAL)]) {
      monitor.reset();
      await get(async () => answerOrRaise(await asked(thrown)));
      expect(operations()).toEqual(['mcp resources/read']);
    }
    // The rule of a tool's throw: not where HTTP would print what the answer withheld.
    registerErrorStatus({ card_declined: 402 });
    const declined = Object.assign(new Error(INTERNAL), { code: 'card_declined' });
    expect(mcpThrown(await inRequest(() => asked(declined)))).toBeUndefined();
  });

  // `tools/list` wrote a log line and told the monitor nothing: a route that raised it was the
  // first to report it, as a failure of its own.
  test('a catalog that cannot be resolved is one event of the server’s, by either method', async () => {
    const catalog = raising(new TypeError(INTERNAL));
    const { server } = defineAppMcp({ include: 'exposed', catalog });
    for (const method of ['tools/list', 'tools/call']) {
      const body = { ...callOf('any'), method };
      monitor.reset();
      const failed = mcpThrown(await inRequest(() => ask(server, body)));
      expect(failed?.error).toMatchObject({ code: 'X_MCP_CATALOG_UNRESOLVED' });
      expect(operations()).toEqual([`mcp ${method}`]);
      expect(monitor.events[0]?.scope.actorId).toBe('a1');
      monitor.reset();
      await get(async () => answerOrRaise(await ask(server, body)));
      expect(operations()).toEqual([`mcp ${method}`]);
    }
  });

  test('a catalog cut short by the caller who hung up is nobody’s failure', async () => {
    const gone = new AbortController();
    const closed = new DOMException('The connection was closed.', 'AbortError');
    const catalog = async () => {
      gone.abort();
      return raising(closed)();
    };
    const { server } = defineAppMcp({ include: 'exposed', catalog });
    const answer = await runWithContext(ctxOf({ requestId: 'req-1', signal: gone.signal }), () =>
      ask(server, { ...callOf('any'), method: 'tools/list' }),
    );
    expect(operations()).toEqual([]);
    // Nor when a route raises it again: that is the hang-up, and not the catalog's 5xx around it.
    expect(mcpThrown(answer)?.error).toBe(closed);
  });

  test('declared by an app, whose handler throws under its own policy', async () => {
    definePermissions(['report:export']);
    const thrown = diskFull();
    const { server } = defineAppMcp({
      tools: {
        export: {
          description: 'Writes a report.',
          input: t.object({}),
          policy: 'report:export',
          handle: raising(thrown),
        },
      },
    });
    const allowed = agentActor({ id: 'a1', orgId: 'o1', permissions: ['report:export'] });
    await get(async () =>
      answerOrRaise(await server.handle(callOf('export'), { ...caller, actor: allowed })),
    );
    expect(operations()).toEqual([OVER_MCP]);
    expect(monitor.events[0]?.error).toBe(thrown);
  });

  test('arguments the schema refuses are no throw; a caller refused before they are judged is one', async () => {
    definePermissions(['report:export']);
    const { server } = defineAppMcp({
      tools: {
        export: {
          description: 'Writes a report.',
          input: t.object({ id: t.string }),
          policy: 'report:export',
          handle: () => ({ ok: true }),
        },
      },
    });
    const allowed = agentActor({ id: 'a1', orgId: 'o1', permissions: ['report:export'] });
    const refusedFor = async (actor: McpCaller['actor']) =>
      mcpThrown(await inRequest(() => server.handle(callOf('export'), { ...caller, actor })));
    expect(await refusedFor(allowed)).toBeUndefined();
    expect((await refusedFor(caller.actor))?.error).toMatchObject({ code: 'X_FORBIDDEN' });
  });
});

describe('what stays two events', () => {
  test('a caller in another process, who has the answer and nothing else', async () => {
    await get(async () => {
      const answer = overTheWire(await ask(serving(diskFull())));
      expect(mcpThrown(answer)).toBeUndefined();
      return answerOrRaise(answer);
    });
    expect(operations()).toEqual([OVER_MCP, ROUTE]);
  });

  test('two tools that failed in one request, whichever of them the route raises', async () => {
    const server = serving(undefined, { tools: [tool('a', diskFull()), tool('b', diskFull())] });
    await get(async () => {
      await ask(server, callOf('a'));
      return answerOrRaise(await ask(server, callOf('b')));
    });
    expect(monitor.events.map((event) => event.scope.extra)).toEqual([
      { surface: 'mcp', tool: 'a' },
      { surface: 'mcp', tool: 'b' },
    ]);
  });

  test('a tool, and then the route itself with the same code', async () => {
    await get(async () => {
      await ask(serving(diskFull()));
      throw diskFull();
    });
    expect(operations()).toEqual([OVER_MCP, ROUTE]);
  });
});

describe('the answer', () => {
  test('is the same bytes for every client, and holds nothing of what was thrown', async () => {
    const answer = await inRequest(() => ask(serving(diskFull())));
    expect(mcpThrown(answer)).toBeDefined();
    expect(Reflect.ownKeys(answer ?? {})).toEqual(['jsonrpc', 'id', 'result']);
    expect(Bun.inspect(answer, { depth: 20 })).not.toContain(INTERNAL);
    expect(mcpThrown(structuredClone(answer))).toBeUndefined();
  });

  test('that stands for no throw has none: it worked, the tool is hidden, a call is no call', async () => {
    const works: AnyMcpTool = {
      ...tool('works', undefined),
      handle: async () => ({ content: [] }),
    };
    const hidden: AnyMcpTool = { ...tool('hidden', diskFull()), visibleTo: ['admin'] };
    const server = serving(undefined, { tools: [works, hidden] });
    for (const name of ['works', 'hidden', 'absent']) {
      expect(mcpThrown(await inRequest(() => ask(server, callOf(name))))).toBeUndefined();
    }
    expect(mcpThrown(await ask(server, { not: 'a call' }))).toBeUndefined();
    expect(mcpThrown(null)).toBeUndefined();
  });

  test('for a throw of `undefined`, or of a value that cannot be read, still has one', async () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    for (const thrown of [undefined, proxy]) {
      const failed = mcpThrown(await inRequest(() => ask(serving(thrown))));
      expect(failed !== undefined && Object.is(failed.error, thrown)).toBe(true);
    }
  });
});

describe('raising it tells an HTTP client no more than the answer did', () => {
  test('a refusal is raised as it is: the status, the caller’s fix and the cause the answer gave', async () => {
    const refusal = new UltimateError({
      code: 'X_FORBIDDEN',
      cause: 'the post is locked',
      fix: `psql ${INTERNAL}`,
      callerFix: 'ask its author',
    });
    const answer = await get(async () => answerOrRaise(await ask(serving(refusal))));
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body)).toMatchObject({
      code: 'X_FORBIDDEN',
      cause: 'the post is locked',
      fix: 'ask its author',
    });
    expect(operations()).toEqual([]);
  });

  // HTTP serves the text of a library's error once the app gave its code a status; MCP never does.
  test('a library’s error with a status of the app’s own is not handed over', async () => {
    registerErrorStatus({ card_declined: 402 });
    const declined = Object.assign(new Error(`${INTERNAL} said no`), { code: 'card_declined' });
    const answer = await get(async () => answerOrRaise(await ask(serving(declined))));
    expect(answer.status).toBe(500);
    expect(answer.body).not.toContain(INTERNAL);
    // So the route's own error is an event of its own here, as it always was.
    expect(operations()).toEqual([OVER_MCP, ROUTE]);
  });

  test('nor is a coded throw of a prompt’s reader, which that answer never names', async () => {
    const prompt = (error: unknown): McpPrompt => ({
      name: 'p',
      description: 'p',
      read: raising(error),
    });
    const body = { ...callOf(''), method: 'prompts/get', params: { name: 'p' } };
    const asked = (error: unknown) =>
      inRequest(() => ask(serving(undefined, { prompts: [prompt(error)] }), body));
    const coded = new UltimateError({ code: 'X_FORBIDDEN', cause: INTERNAL, fix: 'x policy' });
    expect(mcpThrown(await asked(coded))).toBeUndefined();
    const plain = new TypeError(INTERNAL);
    expect(mcpThrown(await asked(plain))?.error).toBe(plain);
  });

  test('a route that answers for itself is left alone', async () => {
    const answer = await get(async () => jsonResponse(await ask(serving(diskFull()))));
    expect(answer.status).toBe(200);
    expect(answer.body).not.toContain(INTERNAL);
    expect(operations()).toEqual([OVER_MCP]);
  });
});
