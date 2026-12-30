// What the server keeps of a failure it tells the caller nothing about: the cause on the ONE line
// the call writes, and one report to the monitor — never the arguments. Production, 2026-12: a tool
// failed for days as `mcp.tool-call.failed` with no code and no cause, and nothing else shared its
// trace id.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { MemoryErrorReporter } from '@ultimat3/core';
import {
  agentActor,
  ctxOf,
  installLogSink,
  memoryErrorReporter,
  resetErrorReporting,
  runWithContext,
  UltimateError,
} from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import { registerErrorStatus, resetErrorStatus, routineRefusal } from '@ultimat3/http';
import type { AnyMcpTool, McpCaller } from './registry';
import { mcpServer } from './server';
import type { McpServerInput } from './server-input';

const caller: McpCaller = {
  actor: agentActor({ id: 'a1', orgId: 'o1', roles: ['member'] }),
  scopes: new Set<string>(),
};

const SECRET_ARG = 'argument-the-log-must-not-hold';

let lines: Record<string, unknown>[] = [];
let release: () => void = () => undefined;
let monitor: MemoryErrorReporter;

beforeEach(() => {
  lines = [];
  release = installLogSink((line) => lines.push(JSON.parse(line) as Record<string, unknown>));
  monitor = memoryErrorReporter();
  installErrorReporter(monitor);
});

afterEach(() => {
  release();
  resetErrorReporting();
});

/** App code that throws `error` — the input of a case, never its verdict. */
const raising = (error: unknown) => (): never => {
  throw error;
};

const throwing = (error: unknown): AnyMcpTool => ({
  name: 'logs.read',
  description: 'throws what the test hands it',
  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  handle: async () => raising(error)(),
});

const send = (
  input: McpServerInput,
  method: string,
  params: unknown,
  signal: AbortSignal = new AbortController().signal,
) =>
  runWithContext(ctxOf({ requestId: 'req-1', signal }), () =>
    mcpServer({ errorAudience: 'caller', ...input }).handle(
      { jsonrpc: '2.0', id: 1, method, params },
      caller,
    ),
  );

const callTool = (error: unknown, signal?: AbortSignal) =>
  send(
    { tools: [throwing(error)] },
    'tools/call',
    { name: 'logs.read', arguments: { q: SECRET_ARG } },
    signal,
  );

const failures = () => lines.filter((line) => line['level'] === 'error');

describe('a tool that throws something nobody coded', () => {
  test('one error line: the tool, the request id and the original cause', async () => {
    await callTool(new DOMException('The operation timed out.', 'TimeoutError'));
    expect(failures()).toHaveLength(1);
    expect(failures()[0]).toMatchObject({
      msg: 'mcp.tool-call.failed',
      tool: 'logs.read',
      outcome: 'failed',
      actor: 'a1',
      requestId: 'req-1',
      error: 'TimeoutError: The operation timed out.',
    });
    expect(JSON.stringify(lines)).not.toContain(SECRET_ARG);
  });

  test('one report, holding the value thrown, the request and the tool', async () => {
    const thrown = new TypeError('cannot read rows of undefined');
    await callTool(thrown);
    expect(monitor.events).toHaveLength(1);
    const [report] = monitor.events;
    expect(report?.error).toBe(thrown);
    expect(report?.source).toBe('http');
    expect(report?.scope).toMatchObject({
      requestId: 'req-1',
      operation: 'mcp tools/call',
      actorId: 'a1',
      extra: { tool: 'logs.read' },
    });
    expect(JSON.stringify(report?.scope)).not.toContain(SECRET_ARG);
  });

  test('the caller still reads a fixed sentence and nothing of the throw', async () => {
    const response = await callTool(new TypeError('host db-1.internal refused'));
    expect(JSON.stringify(response)).not.toContain('db-1.internal');
    expect(response?.error?.message).toBe('tool "logs.read" failed unexpectedly');
  });

  test('a value that fights being read is still one line, and the call is answered', async () => {
    const hostile = Object.create(null, {
      message: { get: raising(new TypeError('no')) },
    });
    const response = await callTool(hostile);
    expect(response?.error).toBeDefined();
    expect(failures()).toHaveLength(1);
    expect(typeof failures()[0]?.['error']).toBe('string');
  });
});

describe('a tool that throws a framework error', () => {
  test('a hidden 5xx keeps its cause and fix on the line, and is reported once', async () => {
    const error = new UltimateError({
      code: 'X_DB_STATEMENT_FAILED',
      cause: 'relation "invoices" does not exist',
      fix: 'x db migrate',
    });
    const response = await callTool(error);
    expect(JSON.stringify(response)).not.toContain('invoices');
    expect(failures()).toHaveLength(1);
    expect(failures()[0]).toMatchObject({
      code: 'X_DB_STATEMENT_FAILED',
      cause: 'relation "invoices" does not exist',
      fix: 'x db migrate',
    });
    expect(monitor.events.map((event) => event.code)).toEqual(['X_DB_STATEMENT_FAILED']);
  });

  test('a denial names its code and never its reason, and is not reported', async () => {
    await callTool(
      new UltimateError({ code: 'X_FORBIDDEN', cause: 'post p_42 is in org o_9', fix: 'x policy' }),
    );
    expect(lines.map((line) => line['msg'])).toEqual(['mcp.tool-call.policy-denied']);
    expect(JSON.stringify(lines)).not.toContain('p_42');
    expect(monitor.events).toHaveLength(0);
  });

  test("the caller's own hang-up is not reported as this server's failure", async () => {
    const gone = new AbortController();
    gone.abort();
    await callTool(gone.signal.reason, gone.signal);
    expect(monitor.events).toHaveLength(0);
    // Named as HTTP names it, and below every alert's level: it read as an uncoded bug.
    expect(lines.map((line) => [line['msg'], line['level'], line['code']])).toEqual([
      ['mcp.tool-call.failed', 'info', 'X_ABORTED'],
    ]);
  });

  test('a deadline of the tool’s own is its failure: the caller is still there', async () => {
    const live = new AbortController();
    const late = new UltimateError({ code: 'X_ABORTED', cause: 'past 20 ms', fix: 'x logs' });
    await callTool(late, live.signal);
    expect(lines.map((line) => [line['msg'], line['level'], line['code']])).toEqual([
      ['mcp.tool-call.failed', 'error', 'X_ABORTED'],
    ]);
  });

  test('a real failure while the caller hangs up is still an error', async () => {
    const gone = new AbortController();
    gone.abort();
    await callTool(new TypeError('cannot read rows of undefined'), gone.signal);
    expect(failures().map((line) => [line['msg'], line['code']])).toEqual([
      ['mcp.tool-call.failed', undefined],
    ]);
    expect(monitor.events).toHaveLength(1);
  });
});

describe('the other surfaces that answer a fixed sentence', () => {
  test('a resource provider: the cause on the audit line, and one report', async () => {
    const response = await send(
      {
        resources: [
          {
            uri: 'ultimate://boom',
            name: 'boom',
            description: 'its provider fails',
            mimeType: 'text/plain',
            read: raising(new Error('ENOENT: x.manifest.json')),
          },
        ],
      },
      'resources/read',
      { uri: 'ultimate://boom' },
    );
    expect(JSON.stringify(response)).not.toContain('ENOENT');
    expect(failures()).toHaveLength(1);
    expect(failures()[0]).toMatchObject({
      msg: 'mcp.resource-read.failed',
      resource: 'ultimate://boom',
      error: 'Error: ENOENT: x.manifest.json',
    });
    expect(monitor.events[0]?.scope).toMatchObject({
      operation: 'mcp resources/read',
      extra: { resource: 'ultimate://boom' },
    });
  });

  test('a prompt reader, which wrote no line at all', async () => {
    const response = await send(
      {
        prompts: [
          {
            name: 'triage',
            description: 'its reader fails',
            read: () => Promise.reject(new Error('ENOENT: triage.md')),
          },
        ],
      },
      'prompts/get',
      { name: 'triage', arguments: { q: SECRET_ARG } },
    );
    expect(JSON.stringify(response)).not.toContain('ENOENT');
    expect(failures()).toHaveLength(1);
    expect(failures()[0]).toMatchObject({
      msg: 'mcp.prompt-get.failed',
      prompt: 'triage',
      actor: 'a1',
      error: 'Error: ENOENT: triage.md',
    });
    expect(JSON.stringify(lines)).not.toContain(SECRET_ARG);
    expect(monitor.events).toHaveLength(1);
  });

  test('a prompt whose caller hung up is no error, as a tool’s is not', async () => {
    const gone = new AbortController();
    gone.abort();
    await send(
      {
        prompts: [
          { name: 'triage', description: 'left', read: () => Promise.reject(gone.signal.reason) },
        ],
      },
      'prompts/get',
      { name: 'triage' },
      gone.signal,
    );
    expect(lines.map((line) => [line['msg'], line['level'], line['code']])).toEqual([
      ['mcp.prompt-get.failed', 'info', 'X_ABORTED'],
    ]);
    expect(monitor.events).toHaveLength(0);
  });
});

// `routineRefusal()` over HTTP is one `warn` line and no event (`errorLogLevel`). Over MCP the same
// throw was an error line and an event in the monitor, once per call for as long as the breaker was open.
describe('a 503 the app refuses on purpose', () => {
  const PARTNER = 'X_PARTNER_DEGRADED';
  const refusal = (meta?: Record<string, unknown>, code = PARTNER) =>
    new UltimateError({
      code,
      cause: 'the partner breaker is open',
      fix: 'partner.status()',
      ...(meta === undefined ? {} : { meta }),
    });
  const later = { retryAfterSeconds: 30 };

  beforeEach(() => registerErrorStatus({ [PARTNER]: 503, X_PARTNER_BROKEN: 500 }));
  afterEach(resetErrorStatus);

  const readResource = (error: unknown) =>
    send(
      {
        tools: [],
        resources: [
          {
            uri: 'app://partner',
            name: 'partner',
            description: 'p',
            mimeType: 'text/plain',
            read: raising(error),
          },
        ],
      },
      'resources/read',
      { uri: 'app://partner' },
    );
  const getPrompt = (error: unknown) =>
    send(
      { tools: [], prompts: [{ name: 'partner', description: 'p', read: raising(error) }] },
      'prompts/get',
      { name: 'partner' },
    );

  test.each([
    ['a tool', callTool, 'mcp.tool-call.failed'],
    ['a resource', readResource, 'mcp.resource-read.failed'],
    ['a prompt', getPrompt, 'mcp.prompt-get.failed'],
  ] as const)('%s: one warn line that keeps the cause, and no event', async (_, ask, msg) => {
    await ask(routineRefusal(refusal(later)));
    const said = lines.filter((line) => line['msg'] === msg);
    expect(said.map((line) => line['level'])).toEqual(['warn']);
    expect(said[0]).toMatchObject({ code: PARTNER, cause: 'the partner breaker is open' });
    expect(failures()).toEqual([]);
    expect(monitor.events).toEqual([]);
  });

  test.each([
    ['not marked', () => refusal(later)],
    ['marked, with no word of when to come back', () => routineRefusal(refusal())],
    ['marked, but a 500', () => routineRefusal(refusal(later, 'X_PARTNER_BROKEN'))],
    [
      'marked, with no code',
      () => routineRefusal(Object.assign(new TypeError('boom'), { meta: later })),
    ],
  ])('%s: still a fault, on every surface', async (_, thrown) => {
    for (const ask of [callTool, readResource, getPrompt]) await ask(thrown());
    expect(failures()).toHaveLength(3);
    expect(monitor.events).toHaveLength(3);
  });

  test('a code the caller got wrong stays the line it was, marked or not', async () => {
    await callTool(routineRefusal(refusal(later, 'X_NOT_FOUND')));
    expect(failures().map((line) => line['msg'])).toEqual(['mcp.tool-call.failed']);
    expect(monitor.events).toEqual([]);
  });
});

describe('app code whose throw is answered with less', () => {
  test('a visibility rule that throws hides the tool, and says so on failures 1, 2, 4, 8', async () => {
    const tool: AnyMcpTool = {
      ...throwing(undefined),
      visibleTo: raising(new Error('role lookup failed')),
    };
    const server = mcpServer({ tools: [tool] });
    for (let n = 0; n < 9; n += 1) expect(server.list(caller)).toEqual([]);
    const said = lines.filter((line) => line['msg'] === 'mcp.visibility.failed');
    expect(said.map((line) => line['failures'])).toEqual([1, 2, 4, 8]);
    expect(said[0]).toMatchObject({ subject: 'logs.read', error: 'Error: role lookup failed' });
  });

  test('instructions that throw leave the handshake answered, and say why they are missing', async () => {
    const response = await send(
      {
        instructions: raising(new Error('catalog missing')),
      },
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    );
    expect(response?.result).toBeDefined();
    expect(failures().map((line) => [line['msg'], line['error']])).toEqual([
      ['mcp.instructions.failed', 'Error: catalog missing'],
    ]);
  });
});
