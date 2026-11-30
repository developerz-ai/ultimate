// Single responsibility: a write whose RESULT the app still has to judge. A rule with no CHECK
// (`kind: 'assert'`) is asserted on the rows a statement returned — after it was sent — so outside
// a transaction the violating row was committed and the refusal arrived too late to matter. A
// FILTERED write judges only the rules its patch can move: an app-only rule reading no column the
// patch sets keeps the stored row's verdict, given when that row was written.

import { type DbClient, withTransaction } from '@ultimat3/db';
import { columnFor, columnName, moneyColumns } from './column';
import type { EntityCore } from './entity';
import { hasJsOnlyInvariant, type Invariant, isAppOnly } from './invariants';
import { namedColumns } from './plan';
import type { QueryPlan } from './tenancy';
import { versionOf } from './version-lock';

/**
 * Runs `work` on the connection its statement and its judgement share. With an app-only rule
 * declared that is one transaction — a SAVEPOINT inside an open one — so the throw takes the write
 * with it. With none, a CHECK already refused the statement and this is `direct` and nothing else:
 * no `BEGIN`, no extra round trip.
 *
 * `direct` is resolved by the CALLER first, so a pinned repository inside a transaction opened on
 * some other client is still refused (`X_REPO_CLIENT_PINNED`) before anything opens. `pinned` is
 * that same client when the repository has one: the transaction is opened on it — a SAVEPOINT when
 * one is already open there — never on the ambient pool.
 */
export const judgedWrite = <Row, T>(
  entity: EntityCore<Row>,
  direct: DbClient,
  pinned: DbClient | undefined,
  work: (send: DbClient) => Promise<T>,
): Promise<T> => {
  if (!hasJsOnlyInvariant(entity.$invariants)) return work(direct);
  return withTransaction((tx) => work(tx), pinned === undefined ? {} : { client: pinned });
};

/**
 * The physical columns a property-keyed patch sets, `undefined` (absent) excluded, plus a declared
 * version lock, which every update advances unnamed. `null` when a key names no column: what it
 * sets is unknown, so every rule is judged.
 */
const writtenColumns = <Row>(entity: EntityCore<Row>, patch: object): Set<string> | null => {
  const written = new Set<string>();
  const lock = versionOf(entity);
  for (const [property] of [...namedColumns(patch), ...(lock === null ? [] : [[lock]])]) {
    const column = property === undefined ? undefined : columnFor(entity.$columns, property);
    if (property === undefined || column === undefined) return null;
    if (column.$meta.kind !== 'money') {
      written.add(columnName(property, column.$meta));
      continue;
    }
    const parts = moneyColumns(property, column.$meta);
    for (const part of [parts.minor, parts.currency, parts.scale]) {
      if (part !== null) written.add(part);
    }
  }
  return written;
};

/**
 * The invariants a write setting `patch` judges on each merged row: every rule a constraint states
 * (Postgres re-checks a CHECK on every row it updates), and each app-only rule that reads a column
 * the patch sets. Fails closed: an app-only rule naming no column, or a patch key naming none,
 * is judged.
 */
export const judgedRules = <Row>(entity: EntityCore<Row>, patch: object): Invariant<Row>[] => {
  const written = writtenColumns(entity, patch);
  return entity.$invariants.filter(
    (rule) =>
      !isAppOnly(rule) ||
      written === null ||
      rule.columns.length === 0 ||
      rule.columns.some((column) => written.has(column)),
  );
};

/** Whether a write setting `patch` has a rule only the app can judge on its rows. */
export const judgesInApp = <Row>(entity: EntityCore<Row>, patch: object): boolean =>
  judgedRules(entity, patch).some(isAppOnly);

/** Whether the plan names every primary key column with `eq`: at most one row can match. */
export const keyedPlan = <Row>(entity: EntityCore<Row>, plan: QueryPlan): boolean =>
  entity.$primaryKey.every((key) =>
    plan.where.some(({ column, op }) => column === key && op === 'eq'),
  );
