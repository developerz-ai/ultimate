// Single responsibility: what a throw owes the OPERATOR once the caller has been told a fixed
// sentence. The cause goes on the one line the call already writes (`causeFields`), a server fault
// goes to the error monitor once (`reportServerFault`),
// and app code whose throw only narrows an answer, such as a visibility rule, is said rarely.
//
// Never the arguments, on any of them: what was thrown, and the names of what threw it.

import type { OutageLog } from '@ultimat3/core';
import {
  failureFields,
  type LogFields,
  outageLog,
  reportError,
  stringField,
  tryUseContext,
} from '@ultimat3/core';
import { errorLogLevel, isCallerAbort, statusFor } from '@ultimat3/http';
import type { McpCaller } from './registry';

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
 * The request's own hang-up where `error` is it surfacing. What a route may raise in place of an error made
 * of the answer: HTTP answers it 499 and reports it to nobody, and it holds nothing of what threw.
 */
export const hangUpOf = (error: unknown): Thrown | undefined =>
  callerLeft(error) ? { error: tryUseContext()?.signal.reason } : undefined;

/**
 * A 5xx that is no failure, by http's own rule (`errorLogLevel`): the 503 an app marks with
 * `routineRefusal` and says when to end. Its line is `warn`, as the same throw is over HTTP. A 4xx is
 * never this one: what level a caller's mistake gets here is the outcome's to say (`audit.ts`).
 */
export function refusedOnPurpose(error: unknown, code: string | undefined): boolean {
  if (code === undefined) return false;
  const status = statusFor(code);
  return status >= 500 && errorLogLevel(status, error) !== 'error';
}

/**
 * This server's fault, by the rule `@ultimat3/http` reports by: a 5xx, or a throw with no code.
 * A denial or a 4xx is the caller's, a client that hung up is nobody's, and a refusal made on
 * purpose is one that worked.
 */
function isServerFault(error: unknown, code: string | undefined): boolean {
  if (callerLeft(error)) return false;
  return code === undefined || errorLogLevel(statusFor(code), error) === 'error';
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
