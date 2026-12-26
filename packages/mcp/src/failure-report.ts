// Single responsibility: what a throw owes the OPERATOR once the caller has been told a fixed
// sentence. The cause goes on the one line the call already writes (`causeFields`), a server fault
// goes to the error monitor once (`reportServerFault`, `mcpThrown` for a route that raises it again),
// and app code whose throw only narrows an answer, such as a visibility rule, is said rarely.
//
// Never the arguments, on any of them: what was thrown, and the names of what threw it.

import type { OutageLog } from '@ultimat3/core';
import {
  describeErrorCode,
  failureFields,
  type LogFields,
  outageLog,
  reportError,
  singleLine,
  stringField,
  tryUseContext,
} from '@ultimat3/core';
import { isCallerAbort, statusFor, toProblem } from '@ultimat3/http';
import type { McpCaller } from './registry';
import type { JsonRpcResponse } from './wire';

/** A thrown value, boxed: `throw undefined` is a failure too, and must not read as "none". */
export interface Thrown {
  readonly error: unknown;
}

/** The cause (and a coded error's fix) as log fields: what the caller was not told. */
export const causeFields = (thrown: Thrown | undefined): LogFields =>
  thrown === undefined ? {} : failureFields(thrown.error);

/** Whether the throw is only this request's own caller hanging up: nobody's fault, and no 5xx. */
export function callerLeft(error: unknown): boolean {
  const signal = tryUseContext()?.signal;
  return signal !== undefined && isCallerAbort(error, signal);
}

/**
 * This server's fault, by the rule `@ultimat3/http` reports by: a 5xx, or a throw with no code.
 * A denial or a 4xx is the caller's, and a client that hung up is nobody's.
 */
function isServerFault(error: unknown, code: string | undefined): boolean {
  if (callerLeft(error)) return false;
  return code === undefined || statusFor(code) >= 500;
}

export interface FaultPlace {
  /** The JSON-RPC method: a monitor's facet, so never a name a caller sent. */
  readonly method: 'tools/call' | 'tools/list' | 'resources/read' | 'prompts/get';
  readonly caller: McpCaller;
  /** The `X_*` code the throw was read as, when it was. */
  readonly code?: string | undefined;
  /** Which tool, resource or prompt — beside the report, never grouped on. */
  readonly subject: Readonly<Record<string, string>>;
}

/** One report for a server fault, none for anything else. Never throws (`reportError`). */
export function reportServerFault({ error }: Thrown, place: FaultPlace): void {
  if (!isServerFault(error, place.code)) return;
  reportError(error, {
    source: 'http',
    scope: {
      operation: `mcp ${place.method}`,
      actorId: place.caller.actor.id,
      extra: { surface: 'mcp', ...place.subject },
    },
  });
}

/** Beside the answer, never in it: a client in another process, or a copy, has the answer alone. */
const answered = new WeakMap<JsonRpcResponse, Thrown>();

/**
 * Whether the HTTP problem a route makes of `error` says only what `answer` said, or what HTTP says
 * of any error with that code. Every member of the document is compared, so one HTTP adds later is
 * withheld until an answer carries it. Not `retry`: when to ask again is no word of what happened.
 */
function toldAlready(answer: JsonRpcResponse, error: unknown): boolean {
  const { retry: _when, ...served } = toProblem(error);
  // Not the whole answer: its `id` and the name in its `message` are the client's own words, and one
  // that guessed a code would be told it was right.
  const said = JSON.stringify(answer.result ?? answer.error?.data ?? null);
  // On one line, as an answer's text has it: a foreign error's words may stand on several.
  const holds = (value: unknown): boolean =>
    typeof value === 'string'
      ? said.includes(JSON.stringify(singleLine(value)).slice(1, -1))
      : said.includes(JSON.stringify(value));
  const named = holds(served.code);
  if (!named && served.code !== 'X_INTERNAL') return false;
  const { title } = describeErrorCode(served.code);
  const ofTheCode = new Map(Object.entries(toProblem({ code: served.code, title })));
  return Object.entries(served).every(
    ([member, value]) =>
      value === undefined ||
      value === ofTheCode.get(member) ||
      holds(value) ||
      // An answer that names the code gave its audience's `fix`; HTTP's is that, or the caller's own.
      (named && member === 'fix'),
  );
}

/**
 * `answer` is what a caller is told of `error`: keep the two together for `mcpThrown`, unless
 * raising the error would tell a client of the route what the answer withheld.
 */
export function answerFor(answer: JsonRpcResponse, error: unknown): JsonRpcResponse {
  if (toldAlready(answer, error)) answered.set(answer, { error });
  return answer;
}

/** `next` is `answer` in another envelope, so it is the answer for the same throw. */
export function sameAnswer(answer: JsonRpcResponse, next: JsonRpcResponse): JsonRpcResponse {
  const thrown = answered.get(answer);
  if (thrown !== undefined) answered.set(next, thrown);
  return next;
}

/**
 * What was thrown behind an answer of `server.handle`, for a route that asked the server in its own
 * process and has to refuse its own request: `throw` its `error`. That is the object the monitor
 * already holds for this request, so the failure stays one event, with the tool's stack. An error
 * made from the answer is a second one.
 *
 * `undefined` when there is nothing to raise: the call worked, the refusal was the server's own (a
 * hidden tool, a missing scope, arguments the schema refuses), the answer came from another process or is a
 * copy, or raising it would tell an HTTP client more than the answer does. Refuse in your own words then.
 */
export function mcpThrown(answer: JsonRpcResponse | null): Thrown | undefined {
  return answer === null ? undefined : answered.get(answer);
}

/** One limiter per function that throws: it runs per tool per list, so a line each is a flood. */
const limiters = new WeakMap<object, OutageLog>();

/**
 * App code threw where the answer is only narrowed: a tool hidden, the flat surface served, the
 * instructions left out. The caller is right to be told nothing, and the operator was told nothing
 * either — a tool missing for everyone. Said on failures 1, 2, 4, 8, … of that one function.
 */
export function narrowed(
  what: 'visibility' | 'surface' | 'instructions',
  rule: object,
  error: unknown,
  subject?: unknown,
): void {
  let limiter = limiters.get(rule);
  if (limiter === undefined) {
    limiter = outageLog({ event: `mcp.${what}.failed`, level: 'error' });
    limiters.set(rule, limiter);
  }
  const name = stringField(subject, 'name');
  limiter.failed({
    surface: 'mcp',
    ...(name === undefined ? {} : { subject: name }),
    ...failureFields(error),
  });
}
