// Single responsibility: the wrap `invoke` puts around `handle` and `row` for an action declaring
// `errors:`. Core owns the rule (`declared-errors.ts`, shared with `@ultimat3/query`) and
// `@ultimat3/http` the status; the static half is `declared-errors-contract.ts`.

import { ActionErrorsInvalidError, withDeclaredErrors } from '@ultimat3/core';
import { declaredStatusFor } from '@ultimat3/http';
import type { AnyActionDef } from './action';

/** `native.shows`, held to what it is for: codes that answer 5xx. A form shows a 4xx without it. */
export function checkShownOutages(shows: readonly string[] | undefined): void {
  if (shows === undefined) return;
  const refuse = (listed: unknown, why: string): never => {
    throw new ActionErrorsInvalidError(
      'this action (native.shows)',
      listed,
      why,
      "native: { shows: ['X_…'] }   # codes that answer 500 or over, each registered and once; a form shows a 4xx without it",
    );
  };
  if (!Array.isArray(shows)) refuse(shows, 'is not an array');
  const seen = new Set<unknown>();
  for (const code of shows as readonly unknown[]) {
    const status = typeof code === 'string' ? declaredStatusFor(code) : undefined;
    if (status === undefined) refuse(code, 'has no registered HTTP status');
    else if (status < 500) refuse(code, `answers ${status}, and a form shows that without it`);
    if (seen.has(code)) refuse(code, 'is listed twice');
    seen.add(code);
  }
}

/** A throw out of `run` judged against `def.errors`. Undeclared, the call is `run` itself. */
export function judgedHandler<T>(def: AnyActionDef, name: string, run: () => T): Promise<T> | T {
  if (def.errors === undefined) return run();
  return withDeclaredErrors(def.errors, declaredStatusFor, { primitive: 'action', name }, run);
}
