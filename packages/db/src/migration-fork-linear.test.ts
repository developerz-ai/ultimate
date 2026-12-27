// One branch is no fork, however its SQL is written: `x db migrate` refuses what is taken for one, and a
// chain that runs has nothing to merge.

import { describe, expect, test } from 'bun:test';
import { migrationFork } from './migration-fork';
import { ITS_OWN_INDEX, LINEAR, linearChain, REMADE } from './migration-fork-chains-fixture';
import type { Migration } from './migration-ledger';

/** At every point of it: each of them was the newest once. */
const isNoFork = (chain: readonly Migration[]): void => {
  chain.forEach((each, at) => {
    expect([each.id, migrationFork(chain.slice(0, at + 1))]).toEqual([each.id, undefined]);
  });
};

// Each is refused by `x db migrate` where it is taken for a fork: a chain that runs is none.
describe('migrationFork: one branch, whatever way its SQL is written, is no fork', () => {
  test.each(LINEAR.map((row) => [row[0], row] as const))('%s', (_, row) => {
    isNoFork(linearChain(row));
  });

  test('a name that is dropped and made again in a straight line is there', () => {
    isNoFork(REMADE);
    isNoFork(ITS_OWN_INDEX);
  });
});
