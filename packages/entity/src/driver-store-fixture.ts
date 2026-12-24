// Test-only: a `defineDriver` store over arrays, with upserts and transactions, and nothing of its own
// about tenants or references: whatever is refused through it, the kit refused. A write in a
// transaction is seen by a read that carries that transaction and by no other until it commits.

import { type DriverDefinition, type DriverRepo, defineDriver, selectRows } from './adapter';
import { conflictKeyOf } from './bulk-write';
import type { Driver } from './database';
import type { EntityCore } from './entity';
import type { Tx } from './repo';
import { rowKey } from './row-key';

interface Read {
  readonly entity: string;
  readonly columns: readonly string[];
  readonly limit: number;
}

export interface StoreFixture {
  readonly driver: Driver;
  /** Every `select` the kit sent. */
  readonly reads: Read[];
  /** Rows as another program left them in the store: no guard of the kit's has seen them. */
  put(entity: EntityCore, rows: readonly object[]): void;
}

export interface StoreFixtureOptions {
  /** Text is compared as a case-insensitive collation compares it, which the contract allows. */
  readonly foldsCase?: boolean;
  /** Most rows a page holds, whatever `limit` says. */
  readonly capsAt?: number;
  /** Every page is the first one, which the contract does not allow. */
  readonly ignoresCursor?: boolean;
  /** Told the count after each `select` has answered: where another writer lands. */
  readonly afterRead?: (reads: number) => void;
}

const folded = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(folded)
    : typeof value === 'string'
      ? value.toLowerCase()
      : value;

export const storeFixture = (options: StoreFixtureOptions = {}): StoreFixture => {
  type Table = Map<string, unknown>;
  const committed = new Map<string, Table>();
  const staged = new Map<Tx, Map<string, Table>>();
  const reads: Read[] = [];
  const tableIn = (tables: Map<string, Table>, name: string): Table => {
    const table = tables.get(name) ?? new Map<string, unknown>();
    tables.set(name, table);
    return table;
  };
  const repo = <Row>(entity: EntityCore<Row>): DriverRepo<Row> => {
    const seen = (tx: Tx | undefined): Row[] => {
      const own = tx === undefined ? undefined : staged.get(tx)?.get(entity.$name);
      return [...new Map([...tableIn(committed, entity.$name), ...(own ?? [])]).values()] as Row[];
    };
    const put = (tx: Tx | undefined, rows: readonly Row[]): readonly Row[] => {
      const open = tx === undefined ? undefined : staged.get(tx);
      const table = tableIn(open ?? committed, entity.$name);
      for (const row of rows) table.set(rowKey(entity, row), row);
      return rows;
    };
    const matched = (filter: Parameters<DriverRepo<Row>['count']>[0]): Row[] =>
      selectRows(entity, seen(filter.tx), { ...filter, after: undefined, limit: 1_000_000 });
    const loosely = (read: Parameters<DriverRepo<Row>['select']>[0]): Row[] => {
      const stored = new Map(seen(read.tx).map((row) => [rowKey(entity, row), row]));
      const where = read.plan.where.map((each) => ({ ...each, value: folded(each.value) }));
      const rows = [...stored.values()].map((row) =>
        Object.fromEntries(
          Object.entries(row as object).map(([key, value]) => [key, folded(value)]),
        ),
      ) as Row[];
      return selectRows(entity, rows, { ...read, plan: { ...read.plan, where } }).map(
        (row) => stored.get(rowKey(entity, row)) as Row,
      );
    };
    return {
      select: async (read) => {
        const columns = read.plan.where.map((predicate) => predicate.column);
        reads.push({ entity: entity.$name, columns, limit: read.limit });
        const asked = options.ignoresCursor === true ? { ...read, after: undefined } : read;
        const answer =
          options.foldsCase === true ? loosely(asked) : selectRows(entity, seen(read.tx), asked);
        options.afterRead?.(reads.length);
        return answer.slice(0, options.capsAt);
      },
      count: async (filter) => matched(filter).length,
      insert: async (rows, { tx }) => put(tx, rows),
      update: async (filter, patch) =>
        put(
          filter.tx,
          matched(filter).map((row) => ({ ...row, ...patch })),
        ).length,
      delete: async () => 0,
      upsert: async (rows, plan, { tx }) =>
        rows.flatMap((row) => {
          const key = conflictKeyOf(entity, plan.on, row);
          const held = seen(tx).find((each) => conflictKeyOf(entity, plan.on, each) === key);
          if (key === undefined || held === undefined) return put(tx, [row]);
          const given = row as Readonly<Record<string, unknown>>;
          const set = Object.fromEntries(plan.set.map((property) => [property, given[property]]));
          return plan.set.length === 0 ? [] : put(tx, [{ ...held, ...set }]);
        }),
    };
  };
  const definition: DriverDefinition = {
    name: 'store-fixture',
    capabilities: ['transactions', 'upsert'],
    repo,
    transactor: () => ({
      run: async (work) => {
        const tx: Tx = { id: crypto.randomUUID(), onRollback: () => undefined };
        staged.set(tx, new Map());
        try {
          const result = await work(tx);
          for (const [name, table] of staged.get(tx) ?? []) {
            for (const [key, row] of table) tableIn(committed, name).set(key, row);
          }
          return result;
        } finally {
          staged.delete(tx);
        }
      },
    }),
  };
  const put = (entity: EntityCore, rows: readonly object[]): void => {
    const table = tableIn(committed, entity.$name);
    for (const row of rows) table.set(rowKey(entity, row), row);
  };
  return { driver: defineDriver(definition), reads, put };
};
