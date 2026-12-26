// `mcpThrown` hands a route the object a tool, a resource or a prompt threw, and the HTTP problem
// made of it is read by the route's client. It may say nothing the MCP answer left out: whatever
// `toProblem` serves of an error — its meta, its issues, a foreign error's message or link — is in
// the answer, or the answer has no thrown value (#1993).

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  agentActor,
  ctxOf,
  InternalError,
  installLogSink,
  runWithContext,
  UltimateError,
} from '@ultimat3/core';
import { registerErrorStatus, resetErrorStatus, toProblem } from '@ultimat3/http';
import type { JsonRpcResponse, McpCaller } from './index';
import { mcpServer, mcpThrown } from './index';

/** In every part of an error that only some answers carry. */
const WITHHELD = 'ledger-7';

/** A refusal whose code declares `meta` for the wire (`problem-meta-framework.ts`). */
const withMeta = () =>
  new UltimateError({
    code: 'X_MCP_WRONG_TOOL',
    cause: 'another tool runs it',
    fix: 'x logs',
    meta: { resource: WITHHELD, action: 'a', called: 'b', use_tool: 'c' },
  });
const foreign = (code: string, more: Readonly<Record<string, string>> = {}) =>
  Object.assign(new Error(`${WITHHELD} said no`), { code, ...more });

const caller: McpCaller = {
  actor: agentActor({ id: 'a1', orgId: 'o1', roles: [] }),
  scopes: new Set<string>(),
};
const ASK = {
  'tools/call': { name: 't', arguments: {} },
  'resources/read': { uri: 'ultimate://n' },
  'prompts/get': { name: 'p' },
} as const;
type Method = keyof typeof ASK;
const METHODS = Object.keys(ASK) as readonly Method[];

let release: () => void = () => undefined;
beforeEach(() => {
  release = installLogSink(() => undefined);
  registerErrorStatus({ X_MCP_DISCLOSURE_TEST_TAKEN: 409, X_MCP_DISCLOSURE_TEST_DOWN: 503 });
});
afterEach(() => {
  release();
  resetErrorStatus();
});

const answerTo = (
  method: Method,
  error: unknown,
  errorAudience: 'caller' | 'developer' = 'caller',
  id = '1',
): Promise<JsonRpcResponse | null> => {
  const raise = (): never => {
    throw error;
  };
  const server = mcpServer({
    errorAudience,
    tools: [
      {
        name: 't',
        description: 't',
        inputSchema: { type: 'object', properties: {} },
        handle: async () => raise(),
      },
    ],
    resources: [
      { uri: 'ultimate://n', name: 'n', description: 'n', mimeType: 'text/plain', read: raise },
    ],
    prompts: [{ name: 'p', description: 'p', read: raise }],
  });
  return runWithContext(ctxOf({}), () =>
    server.handle({ jsonrpc: '2.0', id, method, params: ASK[method] }, caller),
  );
};

const ERRORS: readonly (readonly [string, () => unknown])[] = [
  ['meta its code declared for the wire', withMeta],
  [
    'the issues of a validation',
    () =>
      new UltimateError({
        code: 'X_INPUT_INVALID',
        cause: 'q: wrong',
        fix: 'send another q',
        meta: { issues: [{ path: 'q', message: 'wrong', expected: WITHHELD }] },
      }),
  ],
  ['a foreign refusal’s message', () => foreign('X_MCP_DISCLOSURE_TEST_TAKEN')],
  ['a foreign failure’s message, as its title', () => foreign('X_MCP_DISCLOSURE_TEST_DOWN')],
  [
    'a foreign refusal’s link',
    () =>
      foreign('X_MCP_DISCLOSURE_TEST_TAKEN', {
        message: 'taken',
        cause: 'taken',
        title: 'taken',
        docs: `https://${WITHHELD}.example`,
      }),
  ],
  [
    'a refusal’s cause',
    () => new UltimateError({ code: 'X_FORBIDDEN', cause: WITHHELD, fix: 'x' }),
  ],
  [
    'the fix written for the caller',
    () => new InternalError({ cause: 'down', fix: 'x logs', callerFix: `ask ${WITHHELD}` }),
  ],
];

describe.each(ERRORS)('%s', (_name, build) => {
  test.each(METHODS)('is served over HTTP only where the answer to %s said it', async (method) => {
    const error = build();
    // The case is one: raised by a route, this error does tell its client.
    expect(JSON.stringify(toProblem(error))).toContain(WITHHELD);
    const answer = await answerTo(method, error);
    const said = JSON.stringify(answer).includes(WITHHELD);
    expect(mcpThrown(answer)?.error).toBe(said ? error : undefined);
  });
});

test('a code, and its registered title, are withheld by the answer to a prompt', async () => {
  const error = new UltimateError({ code: 'X_DB_STATEMENT_FAILED', cause: 'down', fix: 'x logs' });
  const answer = await answerTo('prompts/get', error);
  expect(JSON.stringify(answer)).not.toContain(error.code);
  expect(mcpThrown(answer)).toBeUndefined();
});

// The request id comes back in every answer: a client that guessed right is not told so.
test('what the client itself sent does not count as told', async () => {
  const coded = new UltimateError({ code: 'X_DB_STATEMENT_FAILED', cause: 'down', fix: 'x logs' });
  const guessed = await answerTo('prompts/get', coded, 'caller', coded.code);
  expect(JSON.stringify(guessed)).toContain(coded.code);
  expect(mcpThrown(guessed)).toBeUndefined();

  const taken = foreign('X_MCP_DISCLOSURE_TEST_TAKEN', { title: 'taken' });
  expect(mcpThrown(await answerTo('tools/call', taken, 'caller', taken.message))).toBeUndefined();
});

describe('an error the answer told in full is still handed over', () => {
  test('a tool’s declared meta, which that answer carries', async () => {
    const error = withMeta();
    expect(mcpThrown(await answerTo('tools/call', error))?.error).toBe(error);
  });

  test.each(['caller', 'developer'] as const)(
    'a failure with a fix of its own for the caller, to the %s audience',
    async (audience) => {
      const error = new UltimateError({
        code: 'X_DB_STATEMENT_FAILED',
        cause: 'line one\nline "two"',
        fix: 'x db migrate',
        callerFix: 'try again later',
      });
      for (const method of ['tools/call', 'resources/read'] as const) {
        expect(mcpThrown(await answerTo(method, error, audience))?.error).toBe(error);
      }
    },
  );

  // An answer's text folds a foreign error's cause onto one line; HTTP serves it as it was.
  test('a refusal whose cause has quotes and lines of its own', async () => {
    const cause = 'the post "a\\b"\nis locked';
    const ours = new UltimateError({
      code: 'X_FORBIDDEN',
      cause,
      fix: 'x policy explain post:edit',
    });
    const theirs = foreign('X_MCP_DISCLOSURE_TEST_TAKEN', {
      message: cause,
      cause,
      title: 'taken',
    });
    for (const method of ['tools/call', 'resources/read'] as const) {
      expect(mcpThrown(await answerTo(method, ours))?.error).toBe(ours);
    }
    expect(mcpThrown(await answerTo('tools/call', theirs))?.error).toBe(theirs);
  });
});
