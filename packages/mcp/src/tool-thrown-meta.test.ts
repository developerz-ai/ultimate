// A thrown error's declared `meta` reaches the MCP caller as it reaches the HTTP one: the keys the
// code declared (`problemMeta`), on the `isError` result's `structuredContent` and in its text, and
// nothing `toProblem` would withhold — an undeclared key, a value JSON cannot carry, an
// unclassified failure's meta (#1519).

import { describe, expect, test } from 'bun:test';
import { agentActor, ctxOf, defineError, runWithContext, UltimateError } from '@ultimat3/core';
import { registerProblemMeta, toProblem } from '@ultimat3/http';
import type { AnyMcpTool, McpCaller } from './registry';
import { mcpServer } from './server';

const caller: McpCaller = {
  actor: agentActor({ id: 'a1', orgId: 'o1', roles: ['member'] }),
  scopes: new Set<string>(),
};

const RetryWith = defineError({
  code: 'X_MCP_META_TEST_RETRY',
  title: 'the call needs one more field',
  status: 409,
  cause: 'the preview was not confirmed',
  fix: 'x errors explain X_MCP_META_TEST_RETRY',
  callerFix: 'Retry with the call in retry_with.',
  meta: (call: Readonly<Record<string, unknown>>) => ({
    retry_with: call,
    preview: 'the preview the call confirms',
    internal: 'an operator-only note',
  }),
  problemMeta: ['retry_with', 'preview'],
});

/** Keys declared, but no HTTP status: an unclassified 5xx, whose meta is blanked with its cause. */
const UNCLASSIFIED = 'X_MCP_META_TEST_UNCLASSIFIED';
registerProblemMeta({ [UNCLASSIFIED]: ['retry_with'] });

const Undeclared = defineError({
  code: 'X_MCP_META_TEST_PLAIN',
  title: 'a refusal that declares no meta',
  status: 409,
  cause: 'refused',
  fix: 'x verify',
  meta: () => ({ retry_with: { name: 'nope' } }),
});

const throwing = (error: unknown): AnyMcpTool => ({
  name: 'throws.it',
  description: 'throws what the test hands it',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  async handle() {
    throw error;
  },
});

interface ToolResult {
  readonly isError?: boolean;
  readonly content?: readonly { readonly type: string; readonly text: string }[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
}

const callWith = async (
  error: unknown,
  errorAudience: 'caller' | 'developer' = 'caller',
): Promise<ToolResult> => {
  const server = mcpServer({ tools: [throwing(error)], errorAudience });
  const response = await runWithContext(ctxOf({}), () =>
    server.handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'throws.it', arguments: {} } },
      caller,
    ),
  );
  return (response?.result ?? {}) as ToolResult;
};

const RETRY = { name: 'write_resource', arguments: { id: 'r1', confirmed_by_user: true } };

describe('a thrown error with declared meta', () => {
  test('reaches the caller on structuredContent, as the problem document carries it', async () => {
    const error = new RetryWith(RETRY);
    const result = await callWith(error);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      code: 'X_MCP_META_TEST_RETRY',
      meta: { retry_with: RETRY, preview: 'the preview the call confirms' },
    });
    // The same members HTTP serves for the same throw: one contract, two transports.
    expect(result.structuredContent?.['meta']).toEqual(toProblem(error).meta);
  });

  // A client that hands the model only text blocks still gets the value it is told to retry with.
  test('is in the text the model reads, after the three lines the contract renders', async () => {
    const result = await callWith(new RetryWith(RETRY));
    const [head, data] = result.content ?? [];
    expect(head?.text.split('\n')).toEqual([
      'X_MCP_META_TEST_RETRY: the call needs one more field',
      '  cause: the preview was not confirmed',
      '  fix:   Retry with the call in retry_with.',
    ]);
    expect(data?.type).toBe('text');
    expect(JSON.parse(data?.text ?? '')).toEqual(result.structuredContent);
  });

  test('never carries an undeclared key', async () => {
    const result = await callWith(new RetryWith(RETRY));
    expect(JSON.stringify(result)).not.toContain('operator-only');
  });
});

describe('meta HTTP would withhold stays withheld', () => {
  test('a code that declared no keys carries none, and the result is text alone', async () => {
    const result = await callWith(new Undeclared(undefined));
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('nope');
  });

  // All-or-nothing, as `wireMeta` is: a value JSON cannot carry drops the whole member.
  test('a declared value JSON cannot carry drops the member whole, its valid sibling too', async () => {
    const result = await callWith(new RetryWith({ at: () => 'a function' }));
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('the preview the call confirms');
  });

  // Past `MAX_PROBLEM_META_BYTES` the member is dropped whole, never cut.
  test('declared meta past 4 KiB is dropped whole', async () => {
    const result = await callWith(
      new RetryWith({ name: 'write_resource', pad: 'x'.repeat(5_000) }),
    );
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toHaveLength(1);
  });

  // The opacity rule is the transport's, not the audience's: a developer server hides it too.
  test.each(['caller', 'developer'] as const)(
    "an unclassified failure's declared meta is withheld (%s audience)",
    async (audience) => {
      const error = new UltimateError({
        code: UNCLASSIFIED,
        cause: 'a driver failed',
        fix: 'x verify',
        meta: { retry_with: { name: 'leak-unclassified' } },
      });
      const result = await callWith(error, audience);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('leak-unclassified');
    },
  );

  // A framework code's `meta` is operator-only (`bodyInvalid` keeps the body excerpt there).
  test("a framework error's meta never leaves the process", async () => {
    const error = new UltimateError({
      code: 'X_INTERNAL',
      cause: 'a driver failed',
      fix: 'x verify',
      meta: { retry_with: { name: 'leak' }, statement: 'SELECT secret' },
    });
    const result = await callWith(error);
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('SELECT secret');
  });
});
