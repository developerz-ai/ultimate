// The memory driver and a real Postgres in-process, one set of scenarios: what an ended scope may no
// longer write, however many statements the write takes. On a server: `write-transaction.live.test.ts`.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { generateMigration, pgliteClient, raw, setDbClient, statementsOf } from '@ultimat3/db';
import { memoryRepo, memoryTransactor } from './memory-repo';
import { postgresRepo } from './pg-driver';
import { postgresTransactor } from './pg-transactor';
import { clearRegistry } from './registry';
import { judged, wide, writesOfAnEndedScope } from './write-transaction-fixture';

const PGLITE_BOOT_MS = 30_000;
const client = pgliteClient();

beforeAll(async () => {
  setDbClient(client);
  const { up } = generateMigration({
    entities: [wide.$describe(), judged.$describe()],
    name: 'write transaction',
  });
  for (const statement of statementsOf(up)) await client.execute(raw(statement));
}, PGLITE_BOOT_MS);

afterAll(async () => {
  setDbClient(undefined);
  await client.close();
});

writesOfAnEndedScope('memory', () => ({
  transactor: memoryTransactor(),
  wide: memoryRepo(wide),
  judged: memoryRepo(judged),
  clear: async () => undefined,
}));

writesOfAnEndedScope('pglite', () => ({
  transactor: postgresTransactor(),
  wide: postgresRepo(wide),
  judged: postgresRepo(judged),
  clear: () => client.execute(raw('truncate wt_wide, wt_judged')),
}));

/** The app's own units of work, and a keyed write that names itself: each opens where there is none. */
const OPENS_A_UNIT = ['pg-transactor.ts', 'write-tag.ts', 'write-transaction.ts'];

test('no write opens a transaction past the one door that asks its scope first', async () => {
  const opening: string[] = [];
  for await (const file of new Bun.Glob('*.ts').scan(import.meta.dir)) {
    if (file.includes('.test.') || file.endsWith('-fixture.ts')) continue;
    const source = await Bun.file(`${import.meta.dir}/${file}`).text();
    const imports = source.matchAll(/^import \{([^}]*)\} from '@ultimat3\/db';/gm);
    if ([...imports].some(([, names = '']) => /\bwithTransaction\b/.test(names)))
      opening.push(file);
  }
  expect(opening.toSorted()).toEqual(OPENS_A_UNIT);
});

afterAll(() => {
  clearRegistry();
});
