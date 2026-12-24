// Whose the open network is: a mock or an allowed host made in a test ends with the test, one made
// outside any test ends with its file, and a preload's is every file's. The process has one gate, so
// each used to answer for every later test on the worker.

import { currentOwner, leftBy, type TestOwner } from './test-owner';

interface Made {
  readonly owner: TestOwner;
}

export const madeHere = (): Made => ({ owner: currentOwner() });

/** Who a host opened twice belongs to: a test asking again never narrows what its file opened. */
export const widerOf = (before: Made | undefined): Made =>
  before !== undefined && before.owner.span === undefined && leftBy(before.owner) === undefined
    ? before
    : madeHere();

/** Whether what `made` records is still its maker's: a test's until the test ends, a file's likewise. */
export const stillOpen = (made: Made | undefined): boolean => leftBy(made?.owner) === undefined;

export type { Made };
