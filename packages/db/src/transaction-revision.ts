// Single responsibility: the number that says which stretch of the open transaction this is, so a
// value kept from inside one is never answered after something changed the rows it was read from.

import { isPlainRead } from './replica-route';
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

/** Called before the send: a read issued next runs behind `text` on this one connection. */
export function noteStatement(revision: Revision, text: string): void {
  if (!isPlainRead(text)) revise(revision);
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
