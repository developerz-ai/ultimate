// Single responsibility: the number that says which stretch of the open transaction this is, so a
// value kept from inside one is never answered after something changed the rows it was read from.

import { isPlainRead } from './replica-route';
import { callsIn, changesSession } from './row-security-calls';
import { stripSqlNoiseKeepingIdentifiers } from './sql-noise';
import { storage } from './transaction-guard';

/** One per root transaction, shared by reference across nesting: a savepoint is on its connection. */
export type Revision = { value: number };

let revisions = 0;

/** Process-wide, so a number names one stretch of one transaction and is never seen again. */
export function revise(revision: Revision): void {
  revisions += 1;
  revision.value = revisions;
}

export function newRevision(): Revision {
  const revision: Revision = { value: 0 };
  revise(revision);
  return revision;
}

/** Verdicts kept, by text: a repository sends the same few over and over, and a scan is ~20 µs. */
const VERDICTS_KEPT = 256;
const verdicts = new Map<string, boolean>();

/**
 * Whether a `select` calls something this package cannot vouch for: an app's function, or a
 * built-in off `row-security-calls.ts`'s lists. `select raise_price(30)` opens with a read's verb and
 * writes. A name that only looks unknown costs a repeated read inside one transaction, never an old
 * answer; a view or an operator over a writing function is not in the text, and is not seen.
 */
function callsUnknown(text: string): boolean {
  const known = verdicts.get(text);
  if (known !== undefined) return known;
  if (verdicts.size >= VERDICTS_KEPT) verdicts.clear();
  const verdict = callsIn(stripSqlNoiseKeepingIdentifiers(text)).some(changesSession);
  verdicts.set(text, verdict);
  return verdict;
}

/** Called before the send: a read issued next runs behind `text` on this one connection. */
export function noteStatement(revision: Revision, text: string): void {
  if (!isPlainRead(text) || callsUnknown(text)) revise(revision);
}

/**
 * Which stretch of the OPEN transaction this is, or `undefined` outside one: it moves with every
 * statement that is not provably a plain read, a lock and a `ROLLBACK TO` included. What a reader
 * keeps under it is answered again only while nothing here has changed the rows, and never after
 * the transaction ends — `@ultimat3/query` keys its request memo by it.
 */
export function transactionRevision(): number | undefined {
  const state = storage.get();
  return state?.live.value === true ? state.revision.value : undefined;
}

/**
 * The OPEN transaction's own mark, or `undefined` outside one: `value` turns `false` when the root
 * ends, however it ends, a COMMIT whose answer was lost included, where no `onCommit` or
 * `onRollback` runs. For a caller that has to ask later, and from outside it.
 */
export function transactionLive(): { readonly value: boolean } | undefined {
  const live = storage.get()?.live;
  return live?.value === true ? live : undefined;
}
