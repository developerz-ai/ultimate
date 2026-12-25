// The three ways a boot meets the framework schema (plan 101, s1-con #5): apply what is missing,
// verify only, or ensure — apply only when this build is absent from the stamp.
//
// `applyLockedSchema` reads the catalog, runs only the DDL it lacks — one table per transaction,
// each behind the migration advisory lock with a short `lock_timeout` — then stamps the build;
// `verifySchema` (`framework-schema-verify.ts`) runs none; `ensureSchema` reads the stamp and
// applies only when this build is absent from it. Which boot takes which is `runtime-queue.ts`'s
// `SchemaMode`.

import {
  assert,
  backoffDelay,
  frameworkVersion,
  isUltimateError,
  logger,
  renderThrowable,
} from '@ultimat3/core';
import type { DbClient } from '@ultimat3/db';
import {
  isRetryableState,
  literal,
  MIGRATION_LOCK_KEY,
  MIGRATION_LOCK_WAIT_MS,
  raw,
  setLocal,
  withTransaction,
} from '@ultimat3/db';
import { missingIndexes, nextSchemaStep, readFrameworkCatalog } from './framework-schema-plan';
import {
  frameworkSchemaHash,
  nextStamp,
  otherMajor,
  parseStamp,
  STAMP_RELATION,
  type StampEntry,
  stampVerdict,
} from './framework-schema-stamp';
import { FrameworkSchemaFailedError } from './schema-errors';

/** This process's build, as the stamp records one. */
export const thisBuild = (): StampEntry => ({
  version: frameworkVersion(),
  schema: frameworkSchemaHash(),
});

/** The stamp as the catalog holds it; `null` when the relation or its comment is absent. */
export async function readStamp(client: DbClient): Promise<string | null> {
  const rows = await client.query<{ readonly stamp: string | null }>(
    raw(`select obj_description(to_regclass('${STAMP_RELATION}'), 'pg_class') as stamp`),
  );
  return rows[0]?.stamp ?? null;
}

/**
 * How long one DDL statement may wait for its table. Under Postgres' own `deadlock_timeout` (1 s by
 * default), so if a cycle ever formed the apply would give up before the server picked a victim —
 * and every query on that table queues behind the wait, so it is also what a job is held for.
 */
export const DDL_LOCK_TIMEOUT_MS = 500;
/** Lost lock waits forgiven per step: with the backoff, about 25 s of trying before the refusal. */
export const DDL_LOCK_RETRIES = 7;

export interface SchemaApplyOptions {
  /** Defaults to `DDL_LOCK_RETRIES`. */
  readonly retries?: number | undefined;
  /** Seam: a test asserts the schedule rather than sleeping through it. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** A lock not granted in time, or a deadlock: the transaction rolled back whole and may run again. */
const lostLock = (error: unknown): boolean =>
  (isUltimateError(error) && error.code === 'X_DB_LOCK_TIMEOUT') || isRetryableState(error);

/** Whether the last build to apply is this one; a version with the same DDL is the same build. */
function stampIsMine(stamp: string | null, mine: StampEntry): boolean {
  const newest = parseStamp(stamp)[0];
  return newest?.schema === mine.schema && !otherMajor(newest, mine);
}

/** The statement that stamps the build, up to the stamp itself. */
const STAMP_SQL = `comment on table ${STAMP_RELATION} is `;

/** One statement of the next transaction: DDL the catalog lacks, or the stamp once none is missing. */
interface SchemaStep {
  readonly pkg: string;
  readonly tables: readonly string[];
  readonly text: string;
}

/** What is left to do, read without locking a framework table. Empty: the schema is current. */
async function pendingStep(
  client: DbClient,
  mine: StampEntry,
  ran: ReadonlySet<string>,
): Promise<readonly SchemaStep[]> {
  const stamp = await readStamp(client);
  const stamped = stampIsMine(stamp, mine);
  const step = nextSchemaStep({ catalog: await readFrameworkCatalog(client), stamped, ran });
  if (step.length > 0 || stamped) return step;
  // Once per apply: two migrators of different builds each find the other's stamp newest, and would
  // go on correcting it for as long as both ran. Either order lists both builds, which is enough.
  if ([...ran].some((text) => text.startsWith(STAMP_SQL))) return [];
  const text = `${STAMP_SQL}${literal(nextStamp(stamp, mine)).text}`;
  return [{ pkg: '@ultimat3/jobs', tables: [STAMP_RELATION], text }];
}

/** A step whose transaction rolled back for a lock: the refusal it becomes, once out of retries. */
interface LostStep {
  readonly refusal: unknown;
  readonly cause: string;
}

/**
 * The migration lock, not a lock of its own: a second migrator — another `ROLE=migrate` pod, an
 * `x db migrate` — waits behind this one instead of racing its `create table`s into `23505`. A
 * transaction-scoped lock (`pg_advisory_xact_lock`), so no pinned session: COMMIT releases it. What
 * is missing is read AGAIN under it, so what another migrator just applied is not applied twice.
 *
 * Two `lock_timeout`s: the lock wait is the migrator's own (`MIGRATION_LOCK_WAIT_MS`), and every
 * DDL statement after it is `DDL_LOCK_TIMEOUT_MS`. No `statement_timeout`, whichever role asked: the
 * `migrate` pool has none, but `x db migrate` runs as whatever ROLE the shell has, and an index that
 * takes longer to build than a request may run would be refused on every try.
 */
async function runStep(
  client: DbClient,
  mine: StampEntry,
  ran: Set<string>,
): Promise<LostStep | undefined> {
  // What the statement met, kept apart from the refusal it is rendered into.
  const met: { error?: unknown } = {};
  try {
    const done = await withTransaction(
      async (tx) => {
        await setLocal(tx, { statement_timeout: '0' });
        await tx.execute(raw(`set local lock_timeout = ${Math.round(MIGRATION_LOCK_WAIT_MS)}`));
        await tx.execute(raw(`select pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`));
        await tx.execute(raw(`set local lock_timeout = ${DDL_LOCK_TIMEOUT_MS}`));
        const step = await pendingStep(tx, mine, ran);
        for (const { pkg, tables, text } of step) {
          try {
            await tx.execute(raw(text));
          } catch (error) {
            met.error = error;
            throw new FrameworkSchemaFailedError({ pkg, tables, cause: error });
          }
        }
        return step;
      },
      { client },
    );
    for (const { text } of done) ran.add(text);
    return undefined;
  } catch (refusal) {
    if (!lostLock(met.error)) throw refusal;
    return { refusal, cause: renderThrowable(met.error) };
  }
}

/**
 * Says which indexes this apply is about to build again: one a hand dropped or renamed since this
 * build was applied, or one a concurrent build left INVALID. Rebuilt in silence, whatever removed
 * it would remove it again, and every read it served meanwhile scanned the table unnoticed.
 */
async function warnLostIndexes(client: DbClient, mine: StampEntry): Promise<void> {
  const stamped = stampIsMine(await readStamp(client), mine);
  const lost = missingIndexes(await readFrameworkCatalog(client)).filter(
    (index) => stamped || index.invalid,
  );
  if (lost.length === 0) return;
  logger.warn('ultimate framework index rebuilt', {
    indexes: lost.map(({ name, table, invalid }) => ({ name, table, invalid })),
    cause:
      'the framework declares them and this database had lost them: dropped or renamed since this build was applied, or left INVALID by a create index concurrently that failed',
  });
}

/**
 * Bring the framework schema to this build. A schema that is already current costs two catalog
 * reads: no transaction, no advisory lock, no lock on any framework table — a deploy that changed
 * no framework DDL is invisible to the jobs running through it.
 *
 * When DDL is missing, each step is its own short transaction on ONE table (`nextSchemaStep`), so
 * the apply never holds one table while it waits for another and no running job can be its deadlock
 * victim. A step that cannot have its table in time gives it back, waits, and asks again. Steps
 * commit as they go: an apply that is refused half way is resumed by the next one, and no role
 * serves the half — the stamp is written last.
 */
export async function applyLockedSchema(
  client: DbClient,
  options: SchemaApplyOptions = {},
): Promise<void> {
  const mine = thisBuild();
  const retries = options.retries ?? DDL_LOCK_RETRIES;
  assert(
    Number.isFinite(retries),
    `applyLockedSchema was given retries: ${String(retries)}, so a lock never granted would be asked for without end`,
    'applyLockedSchema(client, { retries: 7 })   // or leave it out',
  );
  const sleep = options.sleep ?? Bun.sleep;
  const ran = new Set<string>();
  if ((await pendingStep(client, mine, ran)).length === 0) return;
  await warnLostIndexes(client, mine);
  let lost = 0;
  while ((await pendingStep(client, mine, ran)).length > 0) {
    const step = await runStep(client, mine, ran);
    if (step === undefined) {
      lost = 0;
      continue;
    }
    lost += 1;
    if (lost > retries) throw step.refusal;
    const waitMs = backoffDelay({ attempt: lost, base: 500, max: 5_000, jitter: 'equal' });
    logger.warn('ultimate framework schema lock wait timed out, trying again', {
      attempt: lost,
      of: retries + 1,
      waitMs,
      cause: step.cause,
    });
    await sleep(waitMs);
  }
}

/**
 * A CLI command's boot — `x db backfill`, `x jobs`, `x auth`: no DDL when this build's stamp is
 * already there, the locked apply when it is not.
 *
 * The stamp is read FIRST because re-applying idempotent DDL is not idempotent for every role.
 * Postgres checks ownership before existence, so `create index if not exists` on a table the role
 * does not own is `42501 must be owner` even when the index is there. A production runtime role
 * holds DML only, and the PostSync backfill Job ran as it: every deploy's `x db backfill --all
 * --write` died in the jobs entry and no sweep was ever enqueued. When the stamp is absent the
 * apply still runs, so a fresh dev database needs no separate step — and a role that cannot apply
 * it is refused with `X_FRAMEWORK_SCHEMA_FAILED`, whose fix is the migrate step.
 */
export async function ensureSchema(client: DbClient): Promise<void> {
  const mine = thisBuild();
  const verdict = stampVerdict(parseStamp(await readStamp(client)), mine);
  if (!verdict.applied) {
    await applyLockedSchema(client);
    return;
  }
  reportSkew(mine, verdict.skew);
}

/**
 * A fleet straddling a major is reported once and served — refusing it would crash-loop the old
 * pods of every rolling deploy across a breaking release.
 */
export function reportSkew(mine: StampEntry, skew: StampEntry | undefined): void {
  if (skew === undefined) return;
  logger.warn('ultimate framework major skew', {
    cause: `this process runs ${mine.version} and the database's framework schema was last applied by ${skew.version}: a fleet across a major boundary is mid-rollout or half rolled back`,
    fix: 'kubectl rollout status deployment --selector app.kubernetes.io/component=web',
  });
}
