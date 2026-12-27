// Postgres is the measure of the fork detector. Chains drawn from a seed, each branch valid on its own, are
// replayed: one that runs is never refused, and what the merge says it builds is what is there then. Of
// one that stops nothing is asked: Postgres names the statement and why.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { migrationFork } from './migration-fork';
import { chainOf, compared, isRenaming, printed } from './migration-fork-chain-fixture';
import {
  ANEW_UNDER_ITS_NAME,
  CASCADED,
  DROPPED,
  EACH_ITS_OWN,
  ITS_OWN_INDEX,
  LINEAR,
  linearChain,
  REMADE,
  UNDER_A_PATH,
  VIEW_BESIDE_A_RENAME,
} from './migration-fork-chains-fixture';
import { schema, step, table } from './migration-fork-fixture';
import { type Oracle, openOracle } from './migration-fork-oracle-fixture';
import { statementsOf } from './statement-split';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
/** As many as run in some seconds. More by hand: `FORK_SEEDS=4000`, from `FORK_SEED=1000`. */
const COUNT = Number(Bun.env['FORK_SEEDS'] ?? 80);
const FIRST = Number(Bun.env['FORK_SEED'] ?? 1);

describe.skipIf(url === '')('migrationFork, by what Postgres says of the chain', () => {
  let oracle: Oracle;
  beforeAll(async () => {
    oracle = await openOracle(url);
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
        const isRenamed = isRenaming(migrations);
        expect([of, compared(snapshot, isRenamed)]).toEqual([of, compared(result, isRenamed)]);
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

  test('two branches that rename one column: the second is named where it stops', async () => {
    const renamed = (to: string) => `alter table posts rename column title to ${to};`;
    const [base, left, right] = [
      step(
        '1_a',
        'create table posts (id text, title text);',
        schema(table('posts', ['id', 'title'])),
      ),
      step('2_left', renamed('headline'), schema(table('posts', ['headline', 'id']))),
      step('3_right', renamed('subject'), schema(table('posts', ['id', 'subject']))),
    ];
    if (base === undefined || left === undefined || right === undefined)
      return expect.unreachable('there are three');
    await oracle.within(async () => {
      expect(await oracle.run(base.up)).toBeUndefined();
      expect(await oracle.run(left.up)).toBeUndefined();
      expect(await oracle.run(right.up)).toStartWith('42703');
    });
    expect(migrationFork([base, left, right])?.collisions).toEqual([
      {
        ...{ kind: 'column', table: 'posts', name: 'title', missing: true },
        ...{ first: '2_left', again: '3_right' },
      },
    ]);
  });

  test.each([
    ...LINEAR.map((row) => [row[0], linearChain(row)] as const),
    ['a name that is dropped and made again', REMADE] as const,
    ['a search path of its own', UNDER_A_PATH] as const,
    ['a column of two tables of one name', EACH_ITS_OWN] as const,
    ['an index of its own table', ITS_OWN_INDEX] as const,
    ['a view beside a rename', VIEW_BESIDE_A_RENAME] as const,
    ['constraints that go with `cascade`', CASCADED] as const,
    ['what one branch dropped', DROPPED] as const,
    ['what one branch wrote anew', ANEW_UNDER_ITS_NAME] as const,
  ])(
    'a chain written by hand for the tests runs, and leaves what it says: %s',
    async (_, chain) => {
      await oracle.within(async () => {
        for (const [at, { id, up, snapshot = { tables: [] } }] of chain.entries()) {
          for (const statement of statementsOf(up)) {
            const refusal = await oracle.run(statement);
            expect([id, statement, refusal]).toEqual([id, statement, undefined]);
          }
          const fork = migrationFork(chain.slice(0, at + 1));
          expect([id, fork?.collisions ?? []]).toEqual([id, []]);
          expect([id, compared(fork?.merged ?? snapshot)]).toEqual([
            id,
            compared(await oracle.sidecar()),
          ]);
        }
      });
    },
  );
});
