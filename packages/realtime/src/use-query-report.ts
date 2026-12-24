// What `useQuery` says in development when the server refused the CALL — the name, its `live`, the
// input — and not the reader. The accessor answers `failed` either way, but a call kept for its
// effect renders no state, so a misspelt ref showed nothing anywhere.
//
// `x verify` holds every ref it can read to its declaration (`X_QUERY_REF_DRIFT`); this is the half
// for a ref built at run time. Every caller guards with `process.env.NODE_ENV`, so a production
// island carries none of it.

import { isUltimateError } from '@ultimat3/core/page';
import type { QueryRef } from './use-query';

/** The refusals only an edit to the call site repairs: no such read, or an input it never takes. */
const refusesTheCall = (error: unknown): boolean =>
  isUltimateError(error) &&
  ['X_LIVE_QUERY_UNKNOWN', 'X_ROUTE_NOT_FOUND', 'X_INPUT_INVALID'].includes(error.code);

/** `console.error`, as the page client's own default reporter: core's `logger` writes stderr. */
export function reportRefusal(ref: QueryRef, error: unknown): void {
  if (!refusesTheCall(error)) return;
  const live = ref.live === true ? ', live: true' : '';
  console.error(
    `useQuery({ name: '${ref.name}'${live} }) was refused and shows no row — x queries show ${ref.name} --json prints what it declares:`,
    error,
  );
}
