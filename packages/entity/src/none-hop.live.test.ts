// `{ none: { column, entity, target }, where }` — the rows with NO related row — on a real server AND
// memory in one assertion. Both `not in` traps are here (a NULL target, a NULL source column), the
// target's own tenant and soft delete, a hop into the row's own table, and the plan Postgres picks.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { DbStatementEvent } from '@ultimat3/core';
import { ctxOf, isUltimateError, runWithContext, subscribe, userActor } from '@ultimat3/core';
import {
  generateMigration,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  statementsOf,
} from '@ultimat3/db';
import { text, timestamp, uuid } from './columns';
import { database, memoryDriver } from './database';
import { entity } from './entity';
import { postgresDriver } from './pg-driver';
import type { PredicateNode } from './predicate-node';
import { clearRegistry } from './registry';

const adminUrl = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof adminUrl === 'string' && adminUrl.length > 0;

const invoices = entity('none_hop_invoices', {
  tenant: 'orgId',
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid(),
    parentId: uuid().nullable(),
    label: text({ max: 20 }),
  },
});
const payments = entity('none_hop_payments', {
  tenant: 'orgId',
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid(),
    invoiceId: uuid().nullable(),
    status: text({ max: 20 }),
    deletedAt: timestamp().nullable(),
  },
  indexes: [{ on: ['invoiceId'] }],
});

const ORG = '00000000-0000-7000-8000-00000000000a';
const OTHER = '00000000-0000-7000-8000-00000000000b';
const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const INVOICES = [
  { id: id(1), orgId: ORG, parentId: null, label: 'paid' },
  { id: id(2), orgId: ORG, parentId: id(1), label: 'refused' },
  { id: id(3), orgId: ORG, parentId: null, label: 'deleted payment' },
  { id: id(4), orgId: ORG, parentId: id(3), label: 'never' },
  { id: id(5), orgId: OTHER, parentId: null, label: 'theirs' },
];
const PAYMENTS = [
  { id: id(11), orgId: ORG, invoiceId: id(1), status: 'ok', deletedAt: null },
  { id: id(12), orgId: ORG, invoiceId: id(2), status: 'refused', deletedAt: null },
  { id: id(13), orgId: ORG, invoiceId: id(3), status: 'ok', deletedAt: new Date(0) },
  // One NULL in the target column: `not in (select …)` answers no row at all from here on.
  { id: id(14), orgId: ORG, invoiceId: null, status: 'ok', deletedAt: null },
  // Another tenant's payment for this tenant's invoice is no payment this tenant can see.
  { id: id(15), orgId: OTHER, invoiceId: id(4), status: 'ok', deletedAt: null },
];

describe.skipIf(!hasPostgres)('live · postgres · a none hop', () => {
  let client: PostgresClient;
  const memory = database({ invoices, payments }, { driver: memoryDriver() });
  const postgres = database({ invoices, payments }, { driver: postgresDriver() });
  const drop = async (): Promise<void> => {
    for (const { $table } of [payments, invoices]) {
      await client.execute(raw(`drop table if exists "${$table}" cascade`));
    }
  };
  const inOrg = <T>(orgId: string, work: () => Promise<T>): Promise<T> =>
    runWithContext(ctxOf({ actor: userActor({ id: id(99), orgId }) }), work);

  beforeAll(async () => {
    client = postgresClient({ url: adminUrl ?? '' });
    setDbClient(client);
    await drop();
    const migration = generateMigration({
      entities: [invoices.$describe(), payments.$describe()],
      name: 'live none hop',
      now: new Date('2026-11-11T00:00:00.000Z'),
    });
    for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
    for (const db of [memory, postgres]) {
      for (const orgId of [ORG, OTHER]) {
        await inOrg(orgId, async () => {
          await db.invoices.insertAll(INVOICES.filter((row) => row.orgId === orgId));
          await db.payments.insertAll(PAYMENTS.filter((row) => row.orgId === orgId));
        });
      }
    }
  });

  afterAll(async () => {
    await drop();
    await client.close();
    setDbClient(undefined);
  });

  type InvoiceNode = PredicateNode<typeof invoices.$row>;
  const labels = async (node: InvoiceNode, expected: readonly string[]): Promise<void> => {
    for (const db of [memory, postgres]) {
      const chain = () => db.invoices.andWhereNode(node);
      const rows = await inOrg(ORG, () => chain().orderBy('id').limit(50).all());
      expect(rows.map((row) => row.label)).toEqual([...expected]);
      expect(await inOrg(ORG, () => chain().count())).toBe(expected.length);
    }
  };

  const unpaid = { column: 'id', entity: 'none_hop_payments', target: 'invoiceId' } as const;

  test('answers the rows with no such row, a NULL target and a deleted one not counting', async () => {
    await labels({ none: unpaid, where: [] }, ['deleted payment', 'never']);
    await labels({ none: unpaid, where: [{ column: 'status', op: 'eq', value: 'ok' }] }, [
      'refused',
      'deleted payment',
      'never',
    ]);
  });

  test('a NULL in the row’s own column names nothing, so the row is answered', async () => {
    const parentPaid = { column: 'parentId', entity: 'none_hop_payments', target: 'invoiceId' };
    await labels({ none: parentPaid as typeof unpaid & { column: 'parentId' }, where: [] }, [
      'paid',
      'deleted payment',
      'never',
    ]);
  });

  test('a hop into the row’s own table compares the two rows, never one with itself', async () => {
    const child = { column: 'id', entity: 'none_hop_invoices', target: 'parentId' } as const;
    await labels({ none: child, where: [] }, ['refused', 'never']);
  });

  test('inside an or, under a via and around another hop it is one predicate like any other', async () => {
    await labels(
      {
        or: [
          { column: 'label', op: 'eq', value: 'paid' },
          { none: unpaid, where: [] },
        ],
      },
      ['paid', 'deleted payment', 'never'],
    );
    // The invoices whose parent was never paid: `via` to the parent, `none` from there.
    const parent = { column: 'parentId', entity: 'none_hop_invoices', target: 'id' } as const;
    await labels({ via: parent, where: [{ none: unpaid, where: [] }] }, ['never']);
    await labels({ none: parent, where: [{ none: unpaid, where: [] }] }, [
      'paid',
      'refused',
      'deleted payment',
    ]);
  });

  test('a filtered write takes it, and only this tenant’s rows move', async () => {
    for (const db of [memory, postgres]) {
      const chain = () => db.invoices.andWhereNode({ none: unpaid, where: [] });
      expect(await inOrg(ORG, () => chain().updateAll({ label: 'due' }))).toBe(2);
      const theirs = await inOrg(OTHER, () => db.invoices.orderBy('id').limit(5).all());
      expect(theirs.map((row) => row.label)).toEqual(['theirs']);
      expect(await inOrg(ORG, () => chain().deleteAll())).toBe(2);
      expect(await inOrg(ORG, () => db.invoices.count())).toBe(2);
      await inOrg(ORG, () =>
        db.invoices.insertAll([INVOICES[2], INVOICES[3]].flatMap((row) => row ?? [])),
      );
    }
  });

  test('a write whose hop can find no row is refused: it would reach every one', async () => {
    for (const db of [memory, postgres]) {
      const blind = () =>
        db.invoices
          .andWhereNode({ none: unpaid, where: [{ column: 'id', op: 'eq', value: 'me' }] })
          .deleteAll();
      const code = await inOrg(ORG, blind).then(
        () => 'written',
        (error: unknown) => (isUltimateError(error) ? error.code : String(error)),
      );
      expect(code).toBe('X_WRITE_UNFILTERED');
    }
  });

  test('Postgres plans what the repository sends as an anti-join over the target’s index', async () => {
    const sent: DbStatementEvent[] = [];
    const off = subscribe('db.statement', (event) => void sent.push(event.payload));
    try {
      await inOrg(ORG, () =>
        postgres.invoices.andWhereNode({ none: unpaid, where: [] }).limit(50).all(),
      );
    } finally {
      off();
    }
    const [read] = sent.filter(({ text: each }) => each.includes('not exists'));
    if (read === undefined) expect.unreachable('the read sent no `not exists`');
    using pin = await client.reserve();
    await pin.execute(raw('begin'));
    try {
      // Enough payments that reading them all is the dearer plan, and gone with the transaction.
      await pin.execute(
        raw(
          `insert into "none_hop_payments" (id, org_id, invoice_id, status) select gen_random_uuid(), '${ORG}', gen_random_uuid(), 'ok' from generate_series(1, 20000)`,
        ),
      );
      await pin.execute(raw('analyze "none_hop_payments"'));
      const rows = await pin.query<{ 'QUERY PLAN': string }>({
        text: `explain ${read.text}`,
        values: read.values,
      });
      const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
      expect(plan).toContain('Anti Join');
      expect(plan).toMatch(/Index (?:Only )?Scan using \S*invoice_id\S* on none_hop_payments/);
      expect(plan).not.toContain('SubPlan');
      expect(plan).not.toContain('Seq Scan on none_hop_payments');
    } finally {
      await pin.execute(raw('rollback'));
    }
  });
});

afterAll(() => {
  clearRegistry();
});
