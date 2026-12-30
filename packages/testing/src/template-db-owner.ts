// Which worker's database somebody is IN. Workers are numbered 1..N in every run, so two runs of one
// app on one server, two checkouts or two agents, want the same name, and an acquire drops what has
// it: the second run ended the first one's sessions in the middle of its tests. A name in use is now
// left to its owner and the next one taken.
//
// The owner is a setting OF the database, not a field of its mark: other versions compare the mark
// whole, and a setting goes with the database it is on.

// why: Bun exposes no hostname().
import { hostname } from 'node:os';
import type { SqlRunner } from './template-db';
import { identifier, literal } from './template-db-mark';

const SETTING = 'ultimate.test_owner';
/** Far past the runs one server holds; a server that answers "in use" to everything ends the walk. */
const MAX_NAMES = 64;

export const ownSql = (name: string, pid: number = process.pid): string =>
  `ALTER DATABASE ${identifier(name)} SET ${SETTING} = ${literal(`${hostname()}:${String(pid)}`)}`;

export const ownerOfSql = (name: string): string =>
  `SELECT (SELECT split_part(c, '=', 2) FROM pg_db_role_setting s, unnest(s.setconfig) c
    WHERE s.setdatabase = d.oid AND s.setrole = 0 AND c LIKE ${literal(`${SETTING}=%`)}) AS owner,
  EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datid = d.oid) AS entered
  FROM pg_database d WHERE d.datname = ${literal(name)}`;

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM is a process of somebody else's: running all the same.
    return (error as { readonly code?: unknown }).code !== 'ESRCH';
  }
};

/**
 * On this machine the process is asked for; of another machine's only its sessions can be seen. No
 * owner (an older release's clone, a role that may not set one) is no proof of anybody: as before.
 */
export function inUse(row: Readonly<Record<string, unknown>> | undefined): boolean {
  const owner = row?.['owner'];
  if (typeof owner !== 'string') return false;
  const cut = owner.lastIndexOf(':');
  const pid = Number(owner.slice(cut + 1));
  if (cut < 0 || !Number.isInteger(pid) || pid <= 0) return false;
  if (owner.slice(0, cut) !== hostname()) return row?.['entered'] === true;
  return pid !== process.pid && running(pid);
}

/** The first of `nameAt(1)`, `nameAt(2)`, … that nobody is in. Asked under the template's lock. */
export async function freeName(
  admin: SqlRunner,
  nameAt: (turn: number) => string,
): Promise<string> {
  if (admin.query === undefined) return nameAt(1);
  for (let turn = 1; turn <= MAX_NAMES; turn += 1) {
    const [row] = await admin.query(ownerOfSql(nameAt(turn)));
    if (!inUse(row)) return nameAt(turn);
  }
  return nameAt(1);
}

/** Best effort: a role that may not set it has the clone all the same, without the protection. */
export async function claimClone(admin: SqlRunner, name: string): Promise<void> {
  if (admin.query === undefined) return;
  await admin.exec(ownSql(name)).catch(() => undefined);
}
