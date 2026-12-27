// Postgres is the measure of the fork detector. Chains drawn from a seed, each branch valid on its own, are
// replayed: one that runs is never refused, and what the merge says it builds is what is there then. Of
// one that stops nothing is asked: Postgres names the statement and why.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { migrationFork } from './migration-fork';
import { chainOf, compared, printed } from './migration-fork-chain-fixture';
import {
  ANEW_UNDER_ITS_NAME,
  DROPPED,
  LINEAR,
  linearChain,
  REMADE,
} from './migration-fork-chains-fixture';
import { type Oracle, openOracle } from './migration-fork-oracle-fixture';
import { statementsOf } from './statement-split';

const url = Bun.env['TEST_DATABASE_URL'];
/** As many as run in some seconds. More by hand: `FORK_SEEDS=4000`, from `FORK_SEED=1000`. */
const COUNT = Number(Bun.env['FORK_SEEDS'] ?? 80);
const FIRST = Number(Bun.env['FORK_SEED'] ?? 1);

describe.skipIf(url === undefined)('migrationFork, by what Postgres says of the chain', () => {
  let oracle: Oracle;
  beforeAll(async () => {
    oracle = await openOracle(url ?? '');
  });
  afterAll(async () => {
    await oracle.close();
  });

  test(
    'no chain that runs is refused, and its merge is what it builds',
    async () => {
      const seen = { ran: 0, merged: 0 };
      for (let seed = FIRST; seed < FIRST + COUNT; seed += 1) {
        const { migrations, linear, stop, result } = await chainOf(oracle, seed);
        const of = `seed ${seed}\n${printed(migrations)}`;
        linear.forEach((each, at) => {
          const fork = migrationFork(linear.slice(0, at + 1));
          expect([of, each.id, fork]).toEqual([of, each.id, undefined]);
        });
        const fork = migrationFork(migrations);
        if (stop !== undefined) continue;
        seen.ran += 1;
        expect([of, fork?.collisions ?? []]).toEqual([of, []]);
        const newest = migrations.at(-1) ?? expect.unreachable('a chain has a migration');
        const snapshot = fork?.merged ?? newest.snapshot ?? { tables: [] };
        expect([of, compared(snapshot)]).toEqual([of, compared(result)]);
        if (fork === undefined) continue;
        seen.merged += 1;
        const repaired = [...migrations.slice(0, -1), { ...newest, snapshot }];
        expect([of, migrationFork(repaired)]).toEqual([of, undefined]);
      }
      // What was asked, was: neither all of them stopped, nor were all of them of one branch.
      expect(seen.ran).toBeGreaterThan(COUNT / 3);
      expect(seen.merged).toBeGreaterThan(COUNT / 5);
    },
    60_000 + COUNT * 500,
  );

  test.each([
    ...LINEAR.map((row) => [row[0], linearChain(row)] as const),
    ['a name that is dropped and made again', REMADE] as const,
    ['what one branch dropped', DROPPED] as const,
    ['what one branch wrote anew', ANEW_UNDER_ITS_NAME] as const,
  ])('a chain written by hand for the tests runs: %s', async (_, chain) => {
    await oracle.within(async () => {
      for (const { id, up } of chain) {
        for (const statement of statementsOf(up)) {
          const refusal = await oracle.run(statement);
          expect([id, statement, refusal]).toEqual([id, statement, undefined]);
        }
      }
    });
  });
});
