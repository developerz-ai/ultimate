// A seed is the fixture graph, written once and REPLAYED anywhere: a second run writes nothing new
// and raises nothing. Two write verbs, because only the author knows which key identifies a row —
// `insert` where the seed owns the id (`id('post:tenancy')` is a v5 uuid of the label, the same on
// every machine), `upsert` where the table owns it and a natural key is all there is.

import { type Environment, resolveEnvironment } from '@ultimat3/core';
import { conflictOperand, overwrittenBy } from './bulk-write';
import { entityNow } from './clock';
import type { Driver } from './database';
import { memoryDriver } from './database';
import { type EntityCore, SOFT_DELETE_COLUMN } from './entity';
import { EntityError } from './errors';
import type { RepoOptions, Tx } from './repo';
import {
  assertSeesCommitted,
  holdsNullKey,
  keyNeverHeld,
  MAX_KEY_READS,
  type SeedTurn,
  type SeedTurns,
  sayTwoRows,
  seedBody,
  seedTurns,
  updateByNullKey,
  wholeSeed,
} from './seed-null-key';
import type { Predicate } from './tenancy';
import { stampedColumns, touch } from './touch';
import type { ColumnMap, Insertable, RowPatch } from './types';

/** Framework namespace for seed labels. Fixed forever: changing it moves every seeded id. */
const NAMESPACE = 'a3c1f0d6-5c2b-4a3e-9f1b-6d4e7c8a9b02';

/**
 * What a replay never overwrites, unless `preserve` says otherwise. Spelled here as a constant for
 * the reason `SOFT_DELETE_COLUMN` is: the timestamp convention is the framework's, so the column a
 * seed must not reset is decided once.
 */
const CREATED_AT_COLUMN = 'createdAt';

const bytesOf = (uuid: string): Uint8Array =>
  Uint8Array.from((uuid.replaceAll('-', '').match(/../g) ?? []).map((pair) => parseInt(pair, 16)));

/** RFC 4122 v5: SHA-1 of namespace + name, with the version and variant bits pinned. */
export const seedId = (label: string): string => {
  const name = new TextEncoder().encode(label);
  const input = new Uint8Array(16 + name.length);
  input.set(bytesOf(NAMESPACE));
  input.set(name, 16);
  const digest = new Uint8Array(new Bun.CryptoHasher('sha1').update(input).digest());
  const bytes = digest.slice(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
};

/**
 * Which deploys a seed belongs to, declared as DATA on the seed and never inferred from its name.
 *
 * `reference` is data the app is wrong without — currencies, plans, service tiers, locations — and
 * it ships to production through this same mechanism. `dev` is fixture data, and production is the
 * one environment it must not reach by accident. The word is the seed's; the refusal is the
 * caller's (`x db seed`), because an app that seeds its own database from its boot code has
 * DECIDED to (axiom 8) and a library that overruled that would break it.
 */
export const SEED_TIERS = ['reference', 'dev'] as const;

export type SeedTier = (typeof SEED_TIERS)[number];

/**
 * The tiers a run takes when nothing asked for one: everything, except that production leaves
 * `dev` out. `requested` is both the selection AND the consent, one word doing one job — a cluster
 * that sets `ULTIMATE_ENV=production` on every box (staging included) still loads its dev seeds by
 * naming the tier, instead of by lying about the environment.
 */
export const seedTiersFor = (
  environment: Environment,
  requested?: SeedTier | undefined,
): readonly SeedTier[] => {
  if (requested !== undefined) return [requested];
  return environment === 'production' ? ['reference'] : [...SEED_TIERS];
};

/** What one `upsert` did. `skipped` is a row already stored with these values — no statement. */
export type SeedWrite = 'inserted' | 'updated' | 'skipped';

/** One run's tally, in the three words every seed report is built from. */
export interface SeedMetrics {
  inserted: number;
  updated: number;
  skipped: number;
}

export interface SeedKey<Row> {
  /**
   * The columns of the unique constraint this row is identified by — its NATURAL key, which is the
   * only key a seed writing into an existing table can know. A target no declared constraint
   * matches is refused by `upsertPlan` before a statement is sent (`42P10` otherwise).
   */
  readonly by: readonly (keyof Row & string)[];
  /**
   * Columns a collision leaves alone. `createdAt` by default, and that default is the point: a
   * replay must not reset when a row first arrived. The conflict target, the primary key and the
   * soft-delete stamp are spared by `upsertPlan` already.
   */
  readonly preserve?: readonly (keyof Row & string)[];
}

export interface SeedContext {
  /**
   * Rows whose ids the SEED chose, written in one statement and replayable by primary key: a row
   * already stored is left exactly as it is (`on conflict … do nothing`). The bulk verb — one
   * statement per call, not one per row.
   */
  insert<Row, C extends ColumnMap>(
    entity: EntityCore<Row, C>,
    rows: readonly Insertable<C>[],
  ): Promise<void>;
  /**
   * One row whose id the TABLE owns, matched on the natural key `by` names. Reads first so the
   * answer can be `'skipped'`, then writes with a single `on conflict … do update`, which is what
   * settles the race between two containers booting at once — the read is for the report, never
   * for the decision. A NULL in the key is the exception: `on conflict` never matches one, so a
   * row already stored is written by its primary key while it still holds that key, and the first
   * one is inserted under the seeds' one lock (`seed-null-key.ts`), which settles that race on
   * every driver that has `lockKey`. On an
   * `appendOnly` entity the write is `on conflict do nothing`: an absent row is appended, and a
   * stored row the seed would CHANGE is refused (`X_ENTITY_APPEND_ONLY`).
   */
  upsert<Row, C extends ColumnMap>(
    entity: EntityCore<Row, C>,
    key: SeedKey<Row>,
    values: Insertable<C>,
  ): Promise<SeedWrite>;
  /**
   * The other unit of idempotency: the FILE. Bulk volume data has no natural key worth upserting
   * ten thousand rows against, so the guard is a sentinel — `if (await exists(reports)) return;`
   * at the top of the seed.
   */
  exists<Row, C extends ColumnMap>(
    entity: EntityCore<Row, C>,
    where?: Partial<Row>,
  ): Promise<boolean>;
  count<Row, C extends ColumnMap>(
    entity: EntityCore<Row, C>,
    where?: Partial<Row>,
  ): Promise<number>;
  /** Scoped wipe before a regenerate. Refused on a soft-deleting entity — see `softDeleteWipe`. */
  deleteWhere<Row, C extends ColumnMap>(
    entity: EntityCore<Row, C>,
    where: Partial<Row>,
  ): Promise<number>;
  /** Deterministic id for a label. Same label, same uuid, every run. */
  id(label: string): string;
  /** One instant for the whole run, so every row a bulk pass stamps carries the same timestamp. */
  readonly now: Date;
  readonly environment: Environment;
  readonly tier: SeedTier;
  /** Every verb runs for real, inside a transaction `run()` rolls back: counted, never kept. */
  readonly dryRun: boolean;
  readonly metrics: SeedMetrics;
}

export interface SeedOptions {
  /** Defaults to a fresh in-memory driver, so a seed runs with no database at all. */
  readonly driver?: Driver;
  readonly dryRun?: boolean;
  /** Injected for a test; `process.env` otherwise. Read once, by `resolveEnvironment`. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface SeedRun {
  readonly name: string;
  readonly tier: SeedTier;
  readonly metrics: SeedMetrics;
}

export interface Seed {
  readonly name: string;
  readonly tier: SeedTier;
  run(options?: SeedOptions): Promise<SeedRun>;
}

export interface SeedInit {
  /** Defaults to `dev`: fixture data is what a seed is until its author says otherwise. */
  readonly tier?: SeedTier;
}

/** What `x db seed` picks out of a module. Same shape rule as `isRouteConfig`. */
export const isSeed = (value: unknown): value is Seed =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { name?: unknown }).name === 'string' &&
  typeof (value as { run?: unknown }).run === 'function' &&
  (SEED_TIERS as readonly unknown[]).includes((value as { tier?: unknown }).tier);

/** Property access on a parsed row without `any`: `$parse` fills every declared column. */
const cellOf = (row: unknown, property: string): unknown =>
  (row as Readonly<Record<string, unknown>>)[property];

/** A plain object's keys in one order: jsonb hands an object back in ITS order, not the seed's. */
const sortedKeys = (_key: string, value: unknown): unknown => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    ),
  );
};

/**
 * Two cells, as a replay has to compare them: a `Date` is not `===` a `Date` and money is an
 * object, so both are compared by value — an object's keys in any order, an array's in its own —
 * and everything else by identity.
 */
const sameCell = (left: unknown, right: unknown): boolean => {
  if (left instanceof Date || right instanceof Date) {
    return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
  }
  if (typeof left === 'object' && left !== null && typeof right === 'object' && right !== null) {
    return JSON.stringify(left, sortedKeys) === JSON.stringify(right, sortedKeys);
  }
  return left === right;
};

/** A soft-deleting entity's row its delete has stamped — what a plain read reads as absent. */
const isStamped = (row: unknown): boolean => {
  const stamp = cellOf(row, SOFT_DELETE_COLUMN);
  return stamp !== null && stamp !== undefined;
};

const equalityPredicates = <Row>(where: Partial<Row>): readonly Predicate[] =>
  Object.entries(where).map(([column, value]): Predicate => ({ column, op: 'eq', value }));

/**
 * The entity's own key as a conflict target. `$primaryKey` is `readonly string[]` because an
 * entity does not know its row type at that field, and `onConflict` is typed by the row.
 */
const primaryKeyTarget = <Row>(entity: EntityCore<Row>): readonly (keyof Row & string)[] =>
  entity.$primaryKey as readonly (keyof Row & string)[];

/**
 * Thrown out of the dry run's own transaction to roll it back; never leaves `run()`. A dry run IS
 * the real run, in a transaction (`Driver.transactor()`) that is then rolled back — one rule, so
 * what it reports is what a real run would do: a key another tenant holds is skipped, a second
 * verb sees the first one's rows, and a seed that would fail fails.
 */
const UNDO = Object.freeze({ seedDryRun: 'undo' });

/**
 * A primary key the row leaves to a GENERATED default is a different id on every run, so the
 * conflict target finds nothing and each replay inserts one more copy. `$parse` refuses a key with
 * no value at all; this is the half it cannot see, because filling that column is what it does.
 */
const generatedKey = (entity: EntityCore, missing: string, position: number): EntityError =>
  new EntityError({
    code: 'X_INVARIANT_VIOLATED',
    cause: `${entity.$name} seed row ${position + 1} leaves "${missing}" to a generated default, and a primary key generated fresh on every run is a row every replay inserts a second copy of`,
    fix: `insert(${entity.$name}, rows.map((row, index) => ({ ...row, ${missing}: id(\`${entity.$name}:\${index}\`) })))   # id() is a uuid v5 of the label: same row, same id, every run`,
  });

/**
 * Deleting from a soft-deleting entity inside a seed, refused rather than documented. The stamp is
 * what makes it unrecoverable: `upsertPlan` spares the soft-delete column on purpose and the stored
 * row still occupies its unique key, so the replay that was supposed to bring the rows back writes
 * nothing at all and the fixture is gone until the database is.
 */
const softDeleteWipe = (entity: EntityCore): EntityError =>
  new EntityError({
    code: 'X_INVARIANT_VIOLATED',
    cause: `${entity.$name} declares ${SOFT_DELETE_COLUMN}, so deleteWhere() would stamp its seeded rows rather than remove them — the stamped row keeps its unique key, and no replay of this seed can clear it`,
    fix: 'x db reset --json   # the only wipe a soft-deleting entity has; drop the deleteWhere() call from the seed',
  });

/** The row an update may write: everything the caller named, less what a match must not move. */
const withoutPreserved = <Row>(row: Row, preserve: readonly string[]): Row => {
  const copy: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const property of preserve) if (Object.hasOwn(copy, property)) delete copy[property];
  // `Repo` is typed for whole rows, and a partial one is exactly what keeps a column OUT of the
  // update set — `namedProperties` reads what the row owns. Same assertion the bulk live test takes.
  return copy as Row;
};

/** What a replay overwrites: the columns the seed named and the `onUpdateNow()` ones, never `preserve`. */
const seedOverwrites = <Row>(
  entity: EntityCore<Row>,
  values: unknown,
  preserve: readonly string[],
): readonly (keyof Row & string)[] =>
  [...overwrittenBy(entity, [values as RowPatch<Row>]), ...stampedColumns(entity)].filter(
    (property) => !preserve.includes(property),
  ) as (keyof Row & string)[];

export const defineSeed = (
  name: string,
  build: (context: SeedContext) => Promise<void>,
  init: SeedInit = {},
): Seed => {
  const tier = init.tier ?? 'dev';
  return {
    name,
    tier,
    run: async (options = {}) => {
      const driver = options.driver ?? memoryDriver();
      const dryRun = options.dryRun ?? false;
      const metrics: SeedMetrics = { inserted: 0, updated: 0, skipped: 0 };
      /** The context a seed body writes through; `tx` is the dry run's, and absent otherwise. */
      const contextFor = (tx: Tx | undefined, given: SeedTurns | undefined): SeedContext => {
        // The in-memory driver undoes through the `tx` a write is handed; Postgres finds the open
        // transaction itself and ignores it.
        const undo: RepoOptions = tx === undefined ? {} : { tx };
        const turns = given ?? seedTurns();
        const said = new Set<string>();
        /**
         * One read of the key and, in a turn (`seedTurns`), the write it asks for. `undefined` when
         * the row went in between, and with no turn when there is something to write: what is read
         * outside one decides nothing else.
         */
        const upsertOnce = async <Row, C extends ColumnMap>(
          entity: EntityCore<Row, C>,
          key: SeedKey<Row>,
          values: Insertable<C>,
          row: Row,
          turn?: SeedTurn,
        ): Promise<SeedWrite | undefined> => {
          const repo = driver.repo(entity);
          const where = equalityPredicates(
            Object.fromEntries(
              key.by.map((property) => [
                property,
                conflictOperand(entity, property, cellOf(row, property)),
              ]),
            ),
          );
          // `includeDeleted`: a stamped row is still the row the key names. Read without it, it
          // was absent, the write landed on it with `deleted_at` spared, and every replay said
          // `'inserted'` for a row nobody can see. A soft delete is a decision a seed replayed on
          // every boot does not undo — skipped, as `insert`'s do-nothing conflict skips it.
          // Two of them, where a NULL in the key lets no index refuse the second.
          const nullKey = holdsNullKey(entity, row, key.by);
          const limit = nullKey ? 2 : 1;
          const { rows } = await repo.findMany({ where, limit, includeDeleted: true });
          const [stored, other] = rows;
          const isGone = (each: Row) => entity.$softDelete && isStamped(each);
          if (stored !== undefined && isGone(stored)) return 'skipped';
          if (stored !== undefined && other !== undefined) {
            // A deleted one behind the first may stand before a second that is live.
            const next = isGone(other) ? (await repo.findMany({ where, limit })).rows[1] : other;
            if (next !== undefined) sayTwoRows(said, entity, [stored, next]);
          }
          const preserve: readonly string[] = key.preserve ?? [CREATED_AT_COLUMN];
          // Only what the CALLER named, and never a key the table generates: `$parse` fills a
          // fresh uuid and a `defaultNow()` into `row`, which no stored row can equal — so a
          // re-run reported every row `'updated'` and never once `'skipped'`.
          const compared = Object.keys(row as Record<string, unknown>).filter(
            (property) =>
              !preserve.includes(property) &&
              (values as Readonly<Record<string, unknown>>)[property] !== undefined &&
              (!entity.$primaryKey.includes(property) || key.by.includes(property as never)),
          );
          if (
            stored !== undefined &&
            compared.every((property) => sameCell(cellOf(stored, property), cellOf(row, property)))
          ) {
            return 'skipped';
          }
          if (turn === undefined) return undefined;
          if (stored === undefined && nullKey) assertSeesCommitted(entity.$name, turn);
          if (stored === undefined && entity.$appendOnly) {
            // An appendOnly table refuses `do update` outright, even with nothing to update; a
            // do-nothing conflict still settles two boots racing on the key, and the loser's row
            // was the winner's — the same seed — so it is reported skipped, never a refusal.
            // A CHANGED stored row still falls through below, to the append-only refusal.
            const written = await repo.upsertAll([row], {
              ...turn.undo,
              onConflict: key.by,
              onMatch: 'nothing',
            });
            return written.length > 0 ? 'inserted' : 'skipped';
          }
          // What the caller named, as `db.*.upsertAll` does: `$parse` filled the rest, and a
          // re-run must not reset a column this seed never mentioned to its default.
          const overwrites = seedOverwrites(entity, values, preserve);
          if (stored !== undefined && nullKey) {
            const write = { stored, row, by: key.by, where, overwrites, undo: turn.undo };
            return (await updateByNullKey(entity, repo, write)) ? 'updated' : undefined;
          }
          await repo.upsertAll(
            [touch(entity, stored === undefined ? row : withoutPreserved(row, preserve))],
            { ...turn.undo, onConflict: key.by, onMatch: 'update', overwrites },
          );
          return stored === undefined ? 'inserted' : 'updated';
        };
        const context: SeedContext = {
          insert: async (entity, rows) => {
            // Judged on the row as WRITTEN, before `$parse` fills the column that would hide it.
            for (const [position, row] of rows.entries()) {
              const missing = entity.$primaryKey.find(
                (property) =>
                  entity.$columns[property]?.$meta.default?.kind === 'generated' &&
                  !Object.hasOwn(row, property),
              );
              if (missing !== undefined) throw generatedKey(entity, missing, position);
            }
            const parsed = rows.map((row) => entity.$parse(row));
            const repo = driver.repo(entity);
            const written = await turns.write(repo, undo, false, (turn) =>
              repo.upsertAll(parsed, {
                ...turn.undo,
                onConflict: primaryKeyTarget(entity),
                // Never `'update'`: a do-nothing conflict needs no tenant column in the target, so
                // this is the one form that replays on a tenant-scoped entity whose unique keys are
                // global.
                onMatch: 'nothing',
              }),
            );
            metrics.inserted += written.length;
            metrics.skipped += parsed.length - written.length;
          },

          upsert: async (entity, key, values) => {
            const row = entity.$parse(values);
            const inTurn = async (turn: SeedTurn): Promise<SeedWrite> => {
              for (let read = 0; read < MAX_KEY_READS; read += 1) {
                const write = await upsertOnce(entity, key, values, row, turn);
                if (write !== undefined) return write;
              }
              throw keyNeverHeld(entity.$name);
            };
            // A row that is as asked already needs no write, and waits for no lock.
            const seen = turns.isHeld() ? undefined : await upsertOnce(entity, key, values, row);
            const needsLock = holdsNullKey(entity, row, key.by);
            const write = seen ?? (await turns.write(driver.repo(entity), undo, needsLock, inTurn));
            metrics[write] += 1;
            return write;
          },

          count: async (entity, where) =>
            driver
              .repo(entity)
              .count(where === undefined ? {} : { where: equalityPredicates(where) }),

          exists: async (entity, where) => (await context.count(entity, where)) > 0,

          deleteWhere: async (entity, where) => {
            if (entity.$softDelete) throw softDeleteWipe(entity);
            const repo = driver.repo(entity);
            return turns.write(repo, undo, false, (turn) => repo.deleteWhere(where, turn.undo));
          },

          id: seedId,
          now: entityNow(),
          environment: resolveEnvironment({ env: options.env }),
          tier,
          dryRun,
          metrics,
        };
        return context;
      };
      const body = (tx: Tx | undefined) =>
        seedBody(driver, (turns) => build(contextFor(tx, turns)));
      const rolledBack = async (): Promise<void> => {
        try {
          await driver.transactor().run(async (tx) => {
            await body(tx);
            throw UNDO;
          });
        } catch (thrown) {
          if (thrown !== UNDO) throw thrown;
        }
      };
      await wholeSeed(driver, () => (dryRun ? rolledBack() : body(undefined)));
      return { name, tier, metrics };
    },
  };
};
