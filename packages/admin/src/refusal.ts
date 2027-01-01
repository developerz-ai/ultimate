// A write the app refused by THROWING, as its screen answers it: on the form it came from, in the
// admin's frame, in the error's own words. What may be said of an error is the problem document's
// rule (`toProblem`), asked and not written a second time.

import { hasPublicCause, UltimateError } from '@ultimat3/core';
import { toProblem } from '@ultimat3/http';
import type { AdminRouteResponse } from './screen-frame';

export interface AdminRefusal {
  readonly status: number;
  /** What the person reads: the code, its title, the cause, and the fix written for a caller. */
  readonly shown: UltimateError;
  /** The error as it was thrown, for the host: `AdminRouteResponse.refusal`. */
  readonly thrown: unknown;
}

/**
 * `null` for what the host answers better: a fault (a 5xx whose cause is nobody's to read), a caller
 * who is not signed in (401, the app's sign-in page) and one who left (499).
 */
export function refusalOf(thrown: unknown): AdminRefusal | null {
  const { code, title, cause, fix, docs, status } = toProblem(thrown);
  if (status === 401 || status === 499 || (status >= 500 && !hasPublicCause(code))) return null;
  return {
    status,
    shown: new UltimateError({ code, remoteTitle: title, cause, fix, docs }),
    thrown,
  };
}

/** Run a write: what it answered, or its refusal. Anything else it throws stays thrown. */
export async function attempted<T>(
  write: () => Promise<T>,
): Promise<{ readonly value: T } | { readonly refusal: AdminRefusal }> {
  try {
    return { value: await write() };
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal === null) throw error;
    return { refusal };
  }
}

/** `answer`, carrying the error it is the answer to. */
export const answering = (
  refusal: AdminRefusal | undefined,
  answer: AdminRouteResponse,
): AdminRouteResponse =>
  refusal === undefined || answer.kind !== 'document'
    ? answer
    : { ...answer, refusal: refusal.thrown };
