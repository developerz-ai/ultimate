// Local extraction keeps the tool's reporting identity without restoring anything the MCP
// answer withheld, even when a route renders the extracted error in HTTP development mode.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  agentActor,
  ctxOf,
  defineError,
  memoryErrorReporter,
  reportError,
  resetErrorReporting,
  runWithContext,
  UltimateError,
} from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import { defineHttpConfig, httpPipeline, httpRouter, toProblem } from '@ultimat3/http';
import type { AnyMcpTool, McpCaller } from './registry';
import { mcpServer } from './server';
import { toolErrorOf } from './tool-thrown';
import { MCP_MODERN_VERSIONS } from './wire';

const caller: McpCaller = {
  actor: agentActor({ id: 'a1', orgId: 'o1', roles: ['member'] }),
  scopes: new Set<string>(),
};
const SECRET = 'private-driver-statement';
const DEV_FIX = 'private-developer-fix';
const hidden = () =>
  new UltimateError({
    code: 'X_DB_STATEMENT_FAILED',
    cause: SECRET,
    fix: DEV_FIX,
    meta: { issues: [{ path: [], message: SECRET, code: 'invalid' }], secret: SECRET },
    sourceError: new TypeError(SECRET),
  });
const Retry = defineError({
  code: 'X_MCP_RETHROW_RETRY',
  title: 'retry the call',
  status: 409,
  cause: 'retry with confirmation',
  fix: DEV_FIX,
  callerFix: 'Confirm before retrying.',
  docs: 'docs://guides/retry-the-call',
  meta: () => ({ allowed: 'visible', secret: SECRET, issues: [{ message: SECRET }] }),
  problemMeta: ['allowed'],
});
const tool = (error: unknown): AnyMcpTool => ({
  name: 'throws.it',
  description: 'throws a fixture',
  inputSchema: { type: 'object', properties: {} },
  async handle() {
    throw error;
  },
});
const body = (modern = false) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: {
    name: 'throws.it',
    arguments: {},
    ...(modern
      ? { _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_MODERN_VERSIONS[0] } }
      : {}),
  },
});
let monitor = memoryErrorReporter();
beforeEach(() => {
  monitor = memoryErrorReporter();
  installErrorReporter(monitor);
});
afterEach(() => resetErrorReporting());

describe('issue #1993: a local route adopts toolErrorOf', () => {
  test.each([false, true])(
    'one tool event through an actual HTTP route, modern: %s',
    async (modern) => {
      const original = Object.freeze(hidden());
      const server = mcpServer({ tools: [tool(original)], errorAudience: 'caller' });
      const pipeline = httpPipeline({
        config: defineHttpConfig({ rateLimit: { scope: 'process' }, dev: true, buildId: null }),
        table: httpRouter([
          {
            method: 'GET',
            path: '/invoke',
            meta: { name: 'invoke', auth: 'public' },
            handler: async () => {
              const answer = await server.handle(body(modern), caller);
              if (modern) expect(answer?.result).toHaveProperty('resultType', 'complete');
              const extracted = toolErrorOf(answer);
              expect(extracted).toBeDefined();
              throw extracted;
            },
          },
        ]),
      });
      const response = await pipeline.handle(
        new Request('http://localhost/invoke', {
          headers: { accept: 'application/json' },
        }),
        { role: 'web' },
      );
      expect(response.status).toBe(500);
      const text = await response.text();
      expect(text).toContain('X_DB_STATEMENT_FAILED');
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(DEV_FIX);
      expect(monitor.events).toHaveLength(1);
      expect(monitor.events[0]?.error).toBe(original);
      expect(monitor.events[0]?.scope.operation).toBe('mcp tools/call');
      expect(monitor.events[0]?.stack).toBe(original.stack);
    },
  );

  test('two distinct tool failures and an unrelated same-code error stay distinct', async () => {
    await runWithContext(ctxOf({ requestId: 'distinct' }), async () => {
      for (let n = 0; n < 2; n += 1) {
        const answer = await mcpServer({ tools: [tool(hidden())], errorAudience: 'caller' }).handle(
          body(),
          caller,
        );
        reportError(toolErrorOf(answer), { source: 'http' });
      }
      reportError(hidden(), { source: 'http' });
    });
    expect(monitor.events).toHaveLength(3);
  });
});

describe('extraction is local and never broader than the answer', () => {
  test.each([hidden, () => new Retry(undefined)])(
    'a stable safe error carries only disclosed fields',
    async (make) => {
      const original = make();
      const answer = await mcpServer({ tools: [tool(original)], errorAudience: 'caller' }).handle(
        body(),
        caller,
      );
      const extracted = toolErrorOf(answer);
      expect(extracted).toBeInstanceOf(UltimateError);
      expect(toolErrorOf(answer)).toBe(extracted);
      expect(extracted).not.toBe(original);
      expect(JSON.stringify(extracted)).not.toContain(SECRET);
      expect(JSON.stringify(extracted)).not.toContain(DEV_FIX);
      expect(toProblem(extracted, { dev: true }).issues).toBeUndefined();
      expect(JSON.stringify(toProblem(extracted, { dev: true }))).not.toContain(SECRET);
      if (extracted instanceof UltimateError) {
        const result = answer?.result;
        if (typeof result !== 'object' || result === null || !('content' in result)) {
          expect.unreachable('expected tool result');
        }
        const content = result.content;
        if (!Array.isArray(content)) expect.unreachable('expected tool content');
        const text: unknown = content[0]?.text;
        if (typeof text !== 'string') expect.unreachable('expected error text');
        expect(extracted.message).toBe(text);
        expect(text.split('\n')).toEqual([
          `${extracted.code}: ${extracted.title}`,
          `  cause: ${extracted.cause}`,
          `  fix:   ${extracted.fix}`,
          ...(extracted.docs === undefined ? [] : [`  docs:  ${extracted.docs}`]),
        ]);
        expect(extracted.stack).toBeUndefined();
        expect(extracted.sourceError).toBeUndefined();
        if (original.code === Retry.code) {
          expect(extracted.docs).toBe('docs://guides/retry-the-call');
          expect(extracted.fix).toBe('Confirm before retrying.');
          expect(extracted.meta).toEqual({ allowed: 'visible' });
        }
      }
      expect(toolErrorOf(JSON.parse(JSON.stringify(answer)))).toBeUndefined();
    },
  );

  test.each(['application/json', 'text/html'])(
    'dev HTTP rendering cannot restore secrets (%s)',
    async (accept) => {
      const server = mcpServer({ tools: [tool(hidden())], errorAudience: 'caller' });
      const pipeline = httpPipeline({
        config: defineHttpConfig({ rateLimit: { scope: 'process' }, dev: true, buildId: null }),
        table: httpRouter([
          {
            method: 'GET',
            path: '/safe',
            meta: { name: 'safe', auth: 'public' },
            handler: async () => {
              throw toolErrorOf(await server.handle(body(), caller));
            },
          },
        ]),
      });
      const response = await pipeline.handle(
        new Request('http://localhost/safe', {
          headers: { accept },
        }),
        { role: 'web', ip: '127.0.0.1' },
      );
      expect(response.status).toBe(500);
      const text = await response.text();
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(DEV_FIX);
      expect(text).not.toContain('tool-thrown.test.ts');
    },
  );

  test('developer extraction may retain the original', async () => {
    const original = hidden();
    const answer = await mcpServer({ tools: [tool(original)], errorAudience: 'developer' }).handle(
      body(),
      caller,
    );
    expect(toolErrorOf(answer)).toBe(original);
  });

  test('unexpected objects get a safe protocol-message projection', async () => {
    const original = Object.freeze(new TypeError(SECRET));
    const answer = await mcpServer({ tools: [tool(original)], errorAudience: 'caller' }).handle(
      body(),
      caller,
    );
    expect(toolErrorOf(answer)).toBeInstanceOf(UltimateError);
    expect(JSON.stringify(toolErrorOf(answer))).not.toContain(SECRET);
    const extracted = toolErrorOf(answer);
    const expected = new UltimateError({ code: 'X_INTERNAL', cause: '', fix: '' });
    expect(expected.title).not.toBe('');
    expect(toProblem(extracted, { dev: true }).title).toBe(expected.title);
  });

  test('primitives, success and unrelated protocol refusals have no provenance', async () => {
    const server = mcpServer({ tools: [tool('primitive')] });
    expect(toolErrorOf(await server.handle(body(), caller))).toBeUndefined();
    for (const value of [null, undefined, 'answer', 1, {}, { result: { isError: true } }]) {
      expect(toolErrorOf(value)).toBeUndefined();
    }
    expect(
      toolErrorOf(await server.handle({ jsonrpc: '2.0', id: 2, method: 'ping' }, caller)),
    ).toBeUndefined();
    expect(
      toolErrorOf(await server.handle({ jsonrpc: '2.0', id: 3, method: 'missing' }, caller)),
    ).toBeUndefined();
  });
});
