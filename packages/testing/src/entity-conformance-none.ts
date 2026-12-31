// Entity conformance · the ANTI-JOIN: `andWhereNode({ none: hop, where })` answers the rows with NO
// related row. A NULL on either side names nothing, which is where `not in (select …)` answers no
// row at all, and the hop reads its target under that table's tenant and soft delete.

import { expect } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import type { Database } from '@ultimat3/entity';
import { entity, text, timestamp, uuid } from '@ultimat3/entity';
import { remember } from './entity-conformance-entities';
import { checkOver, codeOf, idAt, inOrg } from './entity-conformance-support';
import type { EntityDriverCheck } from './entity-driver-conformance';

const invoices = remember(
  entity('ec_none_invoices', {
    columns: {
      id: uuid().primaryKey(),
      orgId: uuid().tenant(),
      parentId: uuid().nullable(),
      label: text({ max: 20 }),
    },
  }),
);

const payments = remember(
  entity('ec_none_payments', {
    columns: {
      id: uuid().primaryKey(),
      orgId: uuid().tenant(),
      invoiceId: uuid().nullable(),
      status: text({ max: 10 }),
      deletedAt: timestamp().nullable(),
    },
  }),
);

const SET = { invoices, payments };
type Db = Database<typeof SET>;
type Chain = ReturnType<Db['invoices']['andWhereNode']>;
const [ORG, OTHER_ORG] = [idAt('a1'), idAt('a2')];
const [PAID, REFUSED, REFUNDED, UNPAID] = [idAt('a11'), idAt('a12'), idAt('a13'), idAt('a14')];

const seed = async (db: Db): Promise<void> => {
  const invoice = (id: string, label: string, parentId: string | null = null, orgId = ORG) =>
    db.invoices.insert({ id, orgId, parentId, label });
  await invoice(PAID, 'paid');
  await invoice(REFUSED, 'refused', PAID);
  await invoice(REFUNDED, 'refunded');
  await invoice(UNPAID, 'unpaid', REFUNDED);
  await invoice(idAt('a15'), 'theirs', null, OTHER_ORG);
  const payment = (n: number, invoiceId: string | null, over: object = {}) =>
    db.payments.insert({
      id: idAt(`a2${n}`),
      orgId: ORG,
      invoiceId,
      status: 'ok',
      deletedAt: null,
      ...over,
    });
  await payment(1, PAID);
  await payment(2, REFUSED, { status: 'refused' });
  await payment(3, REFUNDED, { deletedAt: new Date('2026-01-01T00:00:00.000Z') });
  // One NULL target: `not in (select …)` answers no row at all from here on.
  await payment(4, null);
  // Another org's payment of this org's invoice is none this org can see.
  await payment(5, UNPAID, { orgId: OTHER_ORG });
};

const noPayment = {
  none: { column: 'id', entity: 'ec_none_payments', target: 'invoiceId' },
  where: [],
} as const;

/**
 * Whether the store refused the hop by name, as every `defineDriver` store does: no capability asks
 * for one, so a store that IGNORED it would hand back the very rows it exists to leave out.
 */
const refusesHops = async (db: Db): Promise<boolean> => {
  try {
    await inOrg(ORG, () => db.invoices.andWhereNode(noPayment).all());
    return false;
  } catch (error) {
    if (!isUltimateError(error) || error.meta?.['capability'] !== 'none') throw error;
    expect(error.code).toBe('X_DRIVER_UNSUPPORTED');
    return true;
  }
};

const labels = async (read: () => Chain): Promise<readonly string[]> => {
  const rows = await inOrg(ORG, () => read().all());
  expect(await inOrg(ORG, () => read().count())).toBe(rows.length);
  return rows.map((row) => row.label).sort();
};

const check = (name: string, run: (db: Db) => Promise<void>): EntityDriverCheck => ({
  ...checkOver(SET, name, async (db) => {
    await seed(db);
    if (!(await refusesHops(db))) await run(db);
  }),
  addedInMinor: true,
});

export const NONE_CHECKS: readonly EntityDriverCheck[] = [
  check(
    'a none hop answers the rows with no related row, a NULL, a deleted one and another org’s not counting',
    async (db) => {
      expect(await labels(() => db.invoices.andWhereNode(noPayment))).toEqual([
        'refunded',
        'unpaid',
      ]);
      const settled = {
        ...noPayment,
        where: [{ column: 'status', op: 'eq', value: 'ok' }],
      } as const;
      expect(await labels(() => db.invoices.andWhereNode(settled))).toEqual([
        'refunded',
        'refused',
        'unpaid',
      ]);
    },
  ),
  check(
    'a none hop answers a row whose own column is NULL: it names nothing, so nothing is related',
    async (db) => {
      const parentUnpaid = {
        none: { column: 'parentId', entity: 'ec_none_payments', target: 'invoiceId' },
        where: [],
      } as const;
      expect(await labels(() => db.invoices.andWhereNode(parentUnpaid))).toEqual([
        'paid',
        'refunded',
        'unpaid',
      ]);
      // Into the row's own table: the two rows are compared, never one with itself.
      const childless = {
        none: { column: 'id', entity: 'ec_none_invoices', target: 'parentId' },
        where: [],
      } as const;
      expect(await labels(() => db.invoices.andWhereNode(childless))).toEqual([
        'refused',
        'unpaid',
      ]);
    },
  ),
  check(
    'a none hop out of a request must name its target’s tenant, as a read of it must',
    async (db) => {
      const unnamed = () => db.invoices.where({ orgId: ORG }).andWhereNode(noPayment).all();
      expect(await codeOf(unnamed)).toBe('X_TENANCY_UNSCOPED');
    },
  ),
];
