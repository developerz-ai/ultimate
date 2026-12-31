// One policy scope, four readers, the same rows: Postgres, the memory driver, a read composed over an
// in-memory `from()`, and the per-row gate of a live window. Random scopes over nullable columns of
// every comparable kind, because where the four drifted apart was always a NULL nobody had written a
// case for (`eq undefined`: no row in SQL, every row with an empty column on a live screen). A value the
// caller lacks admits no row, but under `neq`, where it admits every row that has a value: so each reader
// is given the scope policy hands down.
// Skips unless `TEST_DATABASE_URL` is set. `SCOPE_PARITY_SEED` replays a failure.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, userActor } from '@ultimat3/core';
import {
  generateMigration,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  statementsOf,
} from '@ultimat3/db';
import {
  bigint,
  boolean,
  clearRegistry,
  database,
  date,
  decimal,
  entity,
  integer,
  memoryDriver,
  postgresDriver,
  text,
  timestamp,
  uuid,
} from '@ultimat3/entity';
import { can, policyScope, type ScopeNode, scoped } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { query } from './query';
import { runQuery } from './read';
import { inLiveScope, readRelation } from './scope-compose';
import { from } from './source';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const TABLE = 'query_scope_parity_live';
const CASES = 300;

const ledger = entity(TABLE, {
  columns: {
    id: uuid().primaryKey(),
    owner: uuid().nullable(),
    note: text({ max: 40 }).nullable(),
    seats: integer().nullable(),
    total: bigint().nullable(),
    rate: decimal({ precision: 20, scale: 4 }).nullable(),
    open: boolean().nullable(),
    at: timestamp().nullable(),
    day: date().nullable(),
  },
});
type Row = typeof ledger.$row;
type Column = Exclude<keyof Row & string, 'id'>;

const A = '00000000-0000-7000-8000-0000000000a1';
const B = '00000000-0000-7000-8000-0000000000b2';
const JAN = new Date('2026-01-01T00:00:00.000Z');
const JUN = new Date('2026-06-01T10:00:00.123Z');

/** What a column holds, and beside it other spellings a scope may ask for the same value by. */
const VALUES: Readonly<Record<Column, { stored: readonly unknown[]; asked: readonly unknown[] }>> =
  {
    owner: { stored: [A, B], asked: [A.toUpperCase()] },
    note: { stored: ['', 'a', 'A', 'é', '10', 'null'], asked: ['b'] },
    seats: { stored: [0, -1, 5, 10], asked: [7] },
    total: { stored: ['9', '10', '100', '-5', '9007199254740993'], asked: [9] },
    rate: { stored: ['2.5000', '10.0000', '-0.5000', '0.0000'], asked: ['2.5', '2.50', 0] },
    open: { stored: [true, false], asked: [] },
    at: { stored: [JAN, JUN], asked: ['2026-01-01T01:00:00+01:00'] },
    day: { stored: ['2026-01-01', '2026-06-01'], asked: [] },
  };
const COLUMNS = Object.keys(VALUES) as readonly Column[];
const COMPARISONS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'] as const;

const SEED = Number(Bun.env['SCOPE_PARITY_SEED'] ?? 20261229);
let state = SEED;
const random = (): number => {
  state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
  return state / 0x7fffffff;
};
/** Of a list that is never empty: `null` and `undefined` are values here, so nothing screens them. */
const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)] as T;

const asked = (column: Column): unknown =>
  pick([null, undefined, ...VALUES[column].stored, ...VALUES[column].asked]);

const condition = (): ScopeNode<Row> => {
  const column = pick(COLUMNS);
  const kind = random();
  if (kind < 0.2) return { column, op: pick(['is-null', 'is-not-null'] as const) };
  if (kind < 0.4) {
    const value = Array.from({ length: Math.floor(random() * 4) }, () => asked(column));
    return { column, op: 'in', value };
  }
  const op = pick(COMPARISONS);
  // Text is ordered by the database's collation there and by code point here: `X_LIVE_ORDER_COLLATION`'s
  // subject, not this one's. Equality is compared on it like on every other.
  const ranged = op !== 'eq' && op !== 'neq';
  return ranged && column === 'note'
    ? { column: 'seats', op, value: asked('seats') }
    : { column, op, value: asked(column) };
};
const node = (depth: number): ScopeNode<Row> => {
  if (depth === 0 || random() < 0.5) return condition();
  const members = Array.from({ length: Math.floor(random() * 4) }, () => node(depth - 1));
  return random() < 0.5 ? { or: members } : { and: members };
};

const rows: readonly Row[] = Array.from({ length: 48 }, (_, index) => ({
  id: `00000000-0000-7000-8000-${String(index).padStart(12, '0')}`,
  ...(Object.fromEntries(
    COLUMNS.map((column) => [column, pick([null, ...VALUES[column].stored])]),
  ) as Omit<Row, 'id'>),
}));

const reader = userActor({ id: 'me', permissions: ['post:read'] });
const over = (scope: ScopeNode<Row>) => scoped(can<unknown, Row>('post:read'), () => [scope]);
const ids = (of: readonly { readonly id: string }[]): readonly string[] =>
  of.map((row) => row.id).toSorted();
/** `undefined` is the subject, and `JSON.stringify` drops it. */
const said = (scope: ScopeNode<Row>): string =>
  JSON.stringify(scope, (_key, value: unknown) => (value === undefined ? '<undefined>' : value));

// File scope and unconditional: a hook inside a skipped block never runs.
afterAll(() => {
  clearRegistry();
});

/**
 * One comparison with no value, and the rows it may admit: none, but for a list's other members. And but
 * for `neq`: "every row that has a value" is what a released app shows, and stays until a major.
 */
interface Missing {
  readonly name: string;
  readonly scope: ScopeNode<Row>;
  readonly admits: (row: Row) => boolean;
}
const MISSING: readonly Missing[] = COLUMNS.flatMap((column) => {
  const [known] = VALUES[column].stored;
  const none = () => false;
  return [
    ...COMPARISONS.map((op) => ({
      name: `${column} ${op} undefined`,
      scope: { column, op, value: undefined },
      admits: op === 'neq' ? (row: Row) => row[column] !== null : none,
    })),
    { name: `${column} in undefined`, scope: { column, op: 'in', value: undefined }, admits: none },
    {
      name: `${column} in [undefined]`,
      scope: { column, op: 'in', value: [undefined] },
      admits: none,
    },
    {
      name: `${column} in [undefined, a value]`,
      scope: { column, op: 'in', value: [undefined, known] },
      admits: (row: Row) => row[column] !== null && String(row[column]) === String(known),
    },
  ] as const;
});
const OWN: ScopeNode<Row> = { column: 'owner', op: 'eq', value: A };
const isOwn = (row: Row): boolean => row.owner === A;

describe.skipIf(!hasPostgres)('live · postgres · one scope, four readers', () => {
  let client: PostgresClient;
  let plain: readonly Row[];
  let postgresRows: (scope: ScopeNode<Row>) => Promise<readonly string[]>;
  let memoryRows: (scope: ScopeNode<Row>) => Promise<readonly string[]>;
  let count = 0;

  beforeAll(async () => {
    client = postgresClient({ url: url ?? '' });
    setDbClient(client);
    await client.execute(raw(`drop table if exists "${TABLE}"`));
    const { up } = generateMigration({
      entities: [ledger.$describe()],
      name: 'scope-parity',
      now: JAN,
    });
    for (const statement of statementsOf(up)) await client.execute(raw(statement));
    const stored = database({ ledger }, { driver: postgresDriver({ client }) });
    const memory = database({ ledger }, { driver: memoryDriver() });
    for (const row of rows) {
      await stored.ledger.insert(row);
      await memory.ledger.insert(row);
    }
    plain = await stored.ledger.limit(100).all();
    postgresRows = async (scope) => ids(await stored.ledger.andWhereNode(scope).limit(100).all());
    memoryRows = async (scope) => ids(await memory.ledger.andWhereNode(scope).limit(100).all());
  });
  afterAll(async () => {
    await client.execute(raw(`drop table if exists "${TABLE}"`));
    await client.close();
    setDbClient(undefined);
  });

  /** The rows each reader answers for a policy with this scope, by its name. */
  const answersOf = async (scope: ScopeNode<Row>): Promise<Record<string, readonly string[]>> => {
    const policy = over(scope);
    const [handed] = policyScope(policy, reader) ?? [];
    if (handed === undefined) return expect.unreachable('a scoped policy hands its scope down');
    const given = handed as ScopeNode<Row>;
    const composed = query({ input: t.object({}), policy, sql: () => from<Row>(TABLE, plain) });
    count += 1;
    const read = runQuery(
      composed.named(`scope-parity-${count}`),
      {},
      {
        ctx: ctxOf({ actor: reader }),
      },
    );
    return {
      postgres: await postgresRows(given),
      memory: await memoryRows(given),
      composed: ids((await read) as readonly Row[]),
      // A live window takes a flat scope alone; a group is refused at subscribe.
      ...('column' in scope
        ? {
            live: ids(
              plain.filter((row) =>
                inLiveScope(
                  policy,
                  { actor: reader, query: 'scope-parity' },
                  row,
                  readRelation(TABLE),
                ),
              ),
            ),
          }
        : {}),
    };
  };
  const agree = (
    scope: ScopeNode<Row>,
    answers: Record<string, readonly string[]>,
    rows: unknown,
  ) =>
    expect({ scope: said(scope), answers }).toEqual({
      scope: said(scope),
      answers: Object.fromEntries(
        Object.keys(answers).map((name) => [name, rows as readonly string[]]),
      ),
    });

  test(`${CASES} random scopes admit the same rows to each (seed ${SEED})`, async () => {
    for (let index = 0; index < CASES; index += 1) {
      const scope = node(2);
      const answers = await answersOf(scope);
      agree(scope, answers, answers['postgres']);
      // Closing a comparison only ever takes rows away from what the scope says as it was written.
      const written = await postgresRows(scope);
      expect({
        scope: said(scope),
        added: answers['postgres']?.filter((id) => !written.includes(id)),
      }).toEqual({ scope: said(scope), added: [] });
    }
  }, 60_000);

  test('a value the caller lacks: every operator, every column, alone or in a group', async () => {
    // Rows each could wrongly admit: an empty column, and a filled one.
    for (const column of COLUMNS) {
      expect(plain.some((row) => row[column] === null)).toBe(true);
      expect(plain.some((row) => row[column] !== null)).toBe(true);
    }
    for (const { scope, admits } of MISSING) {
      const places: readonly (readonly [ScopeNode<Row>, (row: Row) => boolean])[] = [
        [scope, admits],
        [{ or: [scope, OWN] }, (row) => admits(row) || isOwn(row)],
        [{ and: [scope, OWN] }, (row) => admits(row) && isOwn(row)],
        [{ or: [{ and: [OWN, { or: [scope] }] }] }, (row) => admits(row) && isOwn(row)],
      ];
      for (const [placed, admitted] of places) {
        agree(placed, await answersOf(placed), ids(plain.filter(admitted)));
      }
    }
  }, 60_000);
});
