// Single responsibility: the boundary between a schema's lockdown (`SCHEMA_LOCKDOWN_SQL`) and the
// migration that holds it. A revoke is seen by nobody before it commits, and never by a transaction
// that is open: so it is committed first, and those are waited for. The migration then starts with
// the same block, whose look at what a serving role owns there has nothing left to miss.

import { singleLine } from '@ultimat3/core';
import type { DbClient } from './client';
import { psqlCommand } from './dependent-view';
import { DbError, driverError } from './errors';
import { expectedQueryLoop } from './expected-loop';
import { setLocal } from './local-settings';
import { actsAsSql, SCHEMA_LOCKDOWN, servingSql } from './row-security';
import { servingRoleOwns } from './row-security-role';
import { APP_ROLE } from './row-security-roles';
import { literal, raw, sql } from './sql';
import { blockLabel } from './sql-tokens';
import { SQLSTATE } from './sqlstate';
import { statementsOf } from './statement-split';
import { withTransaction } from './transaction';

/** A transaction is asked about this often: most are over before the first time. */
const POLL_MS = 25;

export interface ClosedSchemaStep {
  readonly id: string;
  readonly up: string;
  /** The bound of each wait, as every lock of the migration has it. `0` waits for good. */
  readonly lockTimeoutMs: number;
}

interface OpenTransaction {
  readonly at: string;
  readonly who: string;
}

/**
 * The open transactions of the roles that serve, in a schema that is closed by now: one that is not,
 * since the migrator does not own it, is as open after them as before. Nobody sees whom another
 * session acts as after `set role`, so each login that may act as one of them counts, a superuser
 * too, once its transaction has written: a backup reads for hours, and what it makes from here on is
 * refused. `pg_locks` shows both to every role, where `pg_stat_activity` hides another role's.
 */
const openTransactionsSql = (homes: string): string => `
  with serving as materialized (${servingSql(homes, 'current_user::regrole')})
  select l.virtualtransaction as at, format('%I (pid %s)', r.rolname, l.pid) as who
  from pg_locks l join pg_stat_activity s on s.pid = l.pid join pg_roles r on r.oid = s.usesysid
  where l.locktype = 'virtualxid' and l.mode = 'ExclusiveLock' and l.granted
  and s.datid = (select d.oid from pg_database d where d.datname = current_database())
  and l.pid <> pg_backend_pid() and (r.oid in (select v.oid from serving v)
    or exists (select from serving v where ${actsAsSql('r.oid', 'v.oid')}) and exists (
      select from pg_locks w where w.virtualtransaction = l.virtualtransaction
      and w.locktype = 'transactionid' and w.mode = 'ExclusiveLock' and w.granted))
  and exists (select from pg_namespace n where n.nspname = any (${homes}) and not exists (
    select from aclexplode(n.nspacl) a left join pg_roles g on g.oid = a.grantee
    where a.privilege_type = 'CREATE' and (a.grantee = 0 or g.rolname = '${APP_ROLE}')))
  order by l.pid`;

/** No wait ends one, so it is no lock's timeout, which is sent again. `gids` as SQL spells them. */
function preparedBefore(id: string, gids: readonly string[]): DbError {
  const [first = ''] = gids;
  return new DbError({
    code: 'X_DB_ROW_SECURITY_BYPASSED',
    cause: `migration "${singleLine(id)}": the prepared transaction ${singleLine(gids.join(', '))} may have made something the migration would run, and nobody can look before it ends`,
    fix: `${psqlCommand(`commit prepared ${first}`)}   # as its owner, connected to this database; x db migrate then looks at what it made. To undo it instead: ${psqlCommand(`rollback prepared ${first}`)}`,
    meta: { id, prepared: gids.length },
  });
}

/**
 * Each transaction of a serving role that was open when this began, over; or `55P03`, naming them.
 * Listed once the revoke is committed and not before it: one that began in between has the right as
 * well, and to wait for one that began just after costs that one's time.
 */
async function awaitOpenOnes(session: DbClient, step: ClosedSchemaStep): Promise<void> {
  const started = performance.now();
  await withTransaction(
    async (tx) => {
      const path = await tx.one<{ readonly homes: string }>(
        raw('select pg_catalog.current_schemas(false)::text as homes'),
      );
      // For the lockdown's own reason: a name here means the database's own function.
      await tx.execute(raw('set local search_path = pg_catalog, pg_temp'));
      await setLocal(tx, { 'ultimate.homes': path?.homes ?? '{}' });
      const homes = `current_setting('ultimate.homes')::name[]`;
      let open = await tx.query<OpenTransaction>(raw(openTransactionsSql(homes)));
      while (open.length > 0) {
        if (step.lockTimeoutMs > 0 && performance.now() - started > step.lockTimeoutMs) {
          throw driverError(`migration "${step.id}": close the schema`, {
            code: SQLSTATE.lockNotAvailable,
            message: `the transaction of ${open.map(({ who }) => who).join(', ')} was open before the right to create was taken from its role, and may have made something the migration would run`,
          });
        }
        await Bun.sleep(POLL_MS);
        const held = await tx.query<{ readonly at: string }>(
          sql`select virtualtransaction as at from pg_locks where locktype = 'virtualxid' and virtualtransaction = any(${open.map(({ at }) => at)}::text[])`,
        );
        const still = new Set(held.map(({ at }) => at));
        open = open.filter(({ at }) => still.has(at));
      }
      // Asked last: one of those may have ended so, and it has no session to wait for.
      const prepared = await tx.query<{ readonly gid: string }>(
        raw('select gid from pg_prepared_xacts where database = current_database() order by gid'),
      );
      if (prepared.length > 0) {
        throw preparedBefore(
          step.id,
          prepared.map(({ gid }) => literal(gid).text),
        );
      }
    },
    { client: session, isolation: 'read committed' },
  );
}

/** Nothing for a migration that does not hold the block: one in an app's life does. */
export async function closeSchemaFirst(session: DbClient, step: ClosedSchemaStep): Promise<void> {
  if (!step.up.includes(SCHEMA_LOCKDOWN)) return;
  const block = statementsOf(step.up).find((each) => blockLabel(each) === SCHEMA_LOCKDOWN);
  if (block === undefined) return;
  await withTransaction(
    async (tx) => {
      if (step.lockTimeoutMs > 0) {
        await tx.execute(raw(`set local lock_timeout = ${Math.round(step.lockTimeoutMs)}`));
      }
      await tx.execute(raw(block));
    },
    { client: session, isolation: 'read committed' },
  ).catch((error: unknown) => {
    throw servingRoleOwns(step.id, error) ?? error;
  });
  await expectedQueryLoop(
    'an open transaction cannot be waited on by a role that may not end it, so its end is polled',
    () => awaitOpenOnes(session, step),
  );
}
