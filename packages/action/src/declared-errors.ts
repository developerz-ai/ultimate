// Single responsibility: the wrap `invoke` puts around `handle` and `row` for an action declaring
// `errors:`. Core owns the rule (`declared-errors.ts`, shared with `@ultimat3/query`) and
// `@ultimat3/http` the status; the static half is `declared-errors-contract.ts`.

import { ActionErrorsInvalidError, FRAMEWORK_CODE, withDeclaredErrors } from '@ultimat3/core';
import { declaredStatusFor } from '@ultimat3/http';
import type { AnyActionDef } from './action';

const isCode = (listed: unknown): listed is string =>
  typeof listed === 'string' && FRAMEWORK_CODE.test(listed);

/** The line as it should read, to paste: each code of `listed` once, and nothing that is not one. */
const showing = (listed: readonly unknown[]): string =>
  `native: { shows: [${[...new Set(listed.filter(isCode))].map((code) => `'${code}'`).join(', ')}] }`;

/** `native.shows`, held to what it is for: codes that answer 5xx. A form shows a 4xx without it. */
export function checkShownOutages(shows: readonly string[] | undefined): void {
  if (shows === undefined) return;
  const refusal = (listed: unknown, why: string, fix: string): ActionErrorsInvalidError =>
    new ActionErrorsInvalidError('this action (native.shows)', listed, why, fix);
  const list: unknown = shows;
  if (!Array.isArray(list)) throw refusal(list, 'is not an array', showing([list]));
  const seen = new Set<unknown>();
  for (const code of list as readonly unknown[]) {
    const status = typeof code === 'string' ? declaredStatusFor(code) : undefined;
    const without = showing(list.filter((other) => other !== code));
    if (status === undefined) {
      const declared = isCode(code)
        ? `defineError({ code: '${code}', title, status: 503, cause, fix })`
        : without;
      throw refusal(code, 'has no registered HTTP status', declared);
    }
    if (status < 500) {
      throw refusal(code, `answers ${status}, and a form shows that without it`, without);
    }
    if (seen.has(code)) throw refusal(code, 'is listed twice', showing(list));
    seen.add(code);
  }
}

/** A throw out of `run` judged against `def.errors`. Undeclared, the call is `run` itself. */
export function judgedHandler<T>(def: AnyActionDef, name: string, run: () => T): Promise<T> | T {
  if (def.errors === undefined) return run();
  return withDeclaredErrors(def.errors, declaredStatusFor, { primitive: 'action', name }, run);
}
