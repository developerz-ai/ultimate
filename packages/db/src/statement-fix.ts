// Single responsibility: the fix of a refusal no code of ours names, by its SQLSTATE: the statement's
// own fault, a server that was read-only or going away, or a partition that is missing or in the way.

import { embeddedDev } from './migrate-dev-fix';
import { SQLSTATE } from './sqlstate';

/** `57P01` to `57P03`: told to stop, crashed, or still starting. `08…`: the connection failed. */
const isServerGone = (state: string): boolean =>
  state.startsWith('08') || /^57P0[123]$/.test(state);

/**
 * Postgres' sentences on partitions, whole and each under its own SQLSTATE: a CHECK's refusal has the
 * same state as two of them, and quotes a name its author chose, which can hold any words at all.
 */
const isNoPartition = (code: string, message: string): boolean =>
  code === SQLSTATE.checkViolation &&
  message.startsWith('no partition of relation "') &&
  message.endsWith('" found for row');
const isDefaultInTheWay = (code: string, message: string): boolean =>
  (code === SQLSTATE.checkViolation &&
    message.startsWith('updated partition constraint for default partition "') &&
    message.endsWith('" would be violated by some row')) ||
  (code === '55000' &&
    message === 'cannot detach partitions concurrently when a default partition exists');

/**
 * `message` is the server's own, never an app's row. The embedded development database has no URL to
 * hand psql, so its line names no psql.
 */
export function statementFailedFix(code: string, message = ''): string {
  if (isNoPartition(code, message)) {
    return `await maintainPartitions.enqueue({})   # the app's partitions() job (@ultimat3/jobs): it makes the partitions that are due, daily while a scheduler and a worker run. For rows older than the first partition: enqueue({ from: '<the oldest row, ISO>' })`;
  }
  if (embeddedDev()) {
    return `x errors explain X_DB_STATEMENT_FAILED --json   # SQLSTATE ${code} is the server's verdict on the statement in the cause: fix that SQL, or the rows it names, where it is written`;
  }
  if (isDefaultInTheWay(code, message)) {
    return `psql "$DATABASE_URL" -c "alter table <the table> detach partition <its default partition>"   # as the table's owner: beside a default partition Postgres makes none over rows the default holds, and detaches none concurrently. Then the partitions() job, with { from: '<the oldest row in it, ISO>' } if it holds rows; insert them into the table again, and drop it`;
  }
  if (code === SQLSTATE.readOnlyTransaction) {
    return `psql "$DATABASE_URL" -c "select pg_is_in_recovery()"   # t: this is a standby, so DATABASE_URL must lead to the primary (after a failover the pool moves by itself within seconds of the address); f: the statement ran in a read-only transaction, run it in a writing one`;
  }
  if (isServerGone(code)) {
    const next =
      code === '08007'
        ? 'look at whether it landed before you run any of it again: a COMMIT may have'
        : 'run it again: a transaction whole, a lone write after a look at whether it landed';
    return `psql "$DATABASE_URL" -c "select pg_postmaster_start_time()"   # SQLSTATE ${code}: the server was stopping, starting or closed this session, and the statement is not at fault. Once this answers, ${next}`;
  }
  return `psql "$DATABASE_URL" -c "<the statement in cause>"   # SQLSTATE ${code} is the server's verdict on it: fix the SQL or the data it names, not the connection`;
}
