// Memory and Postgres hold the same rows and are asked the same questions, which nobody chose
// (`driver-agreement-fixture.ts`): any difference is a wrong answer in a unit test or in production.
// On PGlite here; on a server and over more seeds in `driver-agreement.live.test.ts`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateMigration, pgliteClient, raw, setDbClient, statementsOf } from '@ultimat3/db';
import { database, memoryDriver } from './database';
import {
  agreementCase,
  agreementEntities,
  answered,
  disagreements,
} from './driver-agreement-fixture';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';

const PGLITE_BOOT_MS = 30_000;
const ASKING_MS = 60_000;
const SEEDS = 30;
const QUESTIONS = 40;

describe('memory and Postgres answer alike', () => {
  const client = pgliteClient();
  const entities = agreementEntities();

  beforeAll(async () => {
    setDbClient(client);
    const { up } = generateMigration({
      entities: [entities.heads.$describe(), entities.lines.$describe()],
      name: 'agreement',
    });
    for (const statement of statementsOf(up)) await client.execute(raw(statement));
  }, PGLITE_BOOT_MS);

  afterAll(async () => {
    setDbClient(undefined);
    await client.close();
  });

  test(
    `${SEEDS * QUESTIONS} questions of ${SEEDS} tables`,
    async () => {
      const apart: unknown[] = [];
      for (let seed = 1; seed <= SEEDS; seed += 1) {
        await client.execute(raw('truncate agreement_heads, agreement_lines'));
        apart.push(
          ...(await disagreements(
            entities,
            () => [memoryDriver(), postgresDriver()],
            seed,
            QUESTIONS,
          )),
        );
      }
      expect(apart).toEqual([]);
    },
    ASKING_MS,
  );

  test('a seed is the whole case: the same one asks the same questions of the same rows', () => {
    expect(agreementCase(7, QUESTIONS)).toEqual(agreementCase(7, QUESTIONS));
    expect(agreementCase(7, QUESTIONS)).not.toEqual(agreementCase(8, QUESTIONS));
  });

  test('a call neither driver has is no agreement of theirs', async () => {
    const { heads } = database(entities, { driver: memoryDriver() });
    const table = { ...heads } as unknown as Parameters<typeof answered>[0];
    const { aggregate: _, ...without } = table;
    const question = {
      of: 'heads',
      call: 'aggregate',
      where: [],
      measures: { n: { fn: 'count' } },
    };
    expect(await answered(table, { ...question, of: 'heads' })).toContain('n: 0');
    await expect(answered(without, { ...question, of: 'heads' })).rejects.toThrow('aggregate()');
  });

  test('every call, every node and every operator is among them', () => {
    const asked = JSON.stringify(
      Array.from({ length: SEEDS }, (_, at) => agreementCase(at + 1, QUESTIONS).questions),
      (_key, value: unknown) => (typeof value === 'bigint' ? String(value) : value),
    );
    for (const word of [
      ...['page', 'count', 'countBy', 'aggregate', 'aggregateBy', 'latestBy', 'series'],
      ...['or', 'and', 'via', 'none', 'bucket', 'countDistinct', 'price.currency'],
      ...['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte', 'like', 'is-null', 'is-not-null'],
      ...['contains', 'contained-by', 'overlaps', 'has-key'],
    ]) {
      expect([word, asked.includes(`"${word}"`)]).toEqual([word, true]);
    }
  });
});

afterAll(() => {
  clearRegistry();
});
