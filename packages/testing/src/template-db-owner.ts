// Which worker's database somebody is IN. Workers are numbered 1..N in every run, so two runs of one
// app on one server, two checkouts or two agents, want the same name, and an acquire drops what has
// it: the second run ended the first one's sessions in the middle of its tests. A name in use is now
// left to its owner and the next one taken.
//
// The owner is a setting OF the database, not a field of its mark: other versions compare the mark
// whole, and a setting goes with the database it is on.

// why: Bun reads no link, and answers '' for a file of /proc, which says it is empty.
import { readFileSync, readlinkSync } from 'node:fs';
// why: Bun exposes no hostname().
import { hostname } from 'node:os';
import { renderFixShellArg, UltimateError } from '@ultimat3/core';
import { psqlTo } from './psql-line';
import type { SqlRunner } from './template-db';
import { identifier, literal } from './template-db-mark';

const SETTING = 'ultimate.test_owner';
/** Far past the runs one server holds; a server that answers "in use" to everything ends the walk. */
const MAX_NAMES = 64;
/**
 * How long a claim from another machine holds with no session on the database: past a test run. Its
 * process cannot be asked for, and a live run has none between the clone and its first query, or
 * between two pools. A run that died there costs the next one a name, and no longer than this.
 */
export const FOREIGN_CLAIM_S = 60 * 60;

/**
 * Where this process's pid means something: this boot of the machine, and the PID namespace, behind
 * the host's name for the reader. Two containers may be given one name, and so may two machines, whose
 * kernels give their first namespace one number: by either alone the second asked for the first one's
 * process at home, found none, and dropped its database. The CLI's dev lock says it by the same rule.
 */
export const numberedHere = (proc = '/proc', sysctl = '/usr/sbin/sysctl'): string => {
  try {
    const boot = readFileSync(`${proc}/sys/kernel/random/boot_id`, 'utf8').trim();
    return `${hostname()}/${boot}/${readlinkSync(`${proc}/self/ns/pid`).replace(/\D/g, '')}`;
  } catch {
    // No /proc: macOS names its boot.
  }
  try {
    const { stdout } = Bun.spawnSync([sysctl, '-n', 'kern.bootsessionuuid'], { timeout: 2_000 });
    return `${hostname()}/${stdout.toString().trim()}`;
  } catch {
    // No such program: Windows, whose name does not change.
    return hostname();
  }
};

export interface Claim {
  readonly pid?: number;
  /** `numberedHere()` of the process that claims. */
  readonly host?: string;
  /** Seconds the claim is backdated, for a test of an old one. */
  readonly ago?: number;
}

/** `host/namespace:pid:seconds`, the last by the server's clock: two machines need not agree on the time. */
export const ownSql = (
  name: string,
  { pid = process.pid, host = numberedHere(), ago = 0 }: Claim = {},
): string =>
  `DO ${literal(`BEGIN
  EXECUTE format(${literal(`ALTER DATABASE ${identifier(name).replaceAll('%', '%%')} SET ${SETTING} = %L`)},
    ${literal(`${host}:${String(pid)}:`)} || (extract(epoch FROM now())::bigint - ${String(ago)}));
END`)}`;

export const ownerOfSql = (name: string): string =>
  `SELECT (SELECT split_part(c, '=', 2) FROM pg_db_role_setting s, unnest(s.setconfig) c
    WHERE s.setdatabase = d.oid AND s.setrole = 0 AND c LIKE ${literal(`${SETTING}=%`)}) AS owner,
  EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datid = d.oid) AS entered,
  extract(epoch FROM now())::bigint::text AS now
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

const OWNER = /^(.+):(\d+):(\d+)$/;

/**
 * On this machine the process is asked for. Another machine's, a container's included, is taken at its
 * word while the claim is young, and after that while somebody is on the database. No owner (an older
 * release's clone, a role that may not set one) is no proof of anybody: as before.
 */
export function inUse(row: Readonly<Record<string, unknown>> | undefined): boolean {
  const [, host, claimed, since] = OWNER.exec(String(row?.['owner'] ?? '')) ?? [];
  const pid = Number(claimed);
  if (host === undefined || !Number.isSafeInteger(pid) || pid <= 0) return false;
  if (host === numberedHere()) return pid !== process.pid && running(pid);
  // Written so that a time that does not parse ends the claim, as an unreadable owner does.
  return row?.['entered'] === true || Number(row?.['now']) - Number(since) < FOREIGN_CLAIM_S;
}

/** Every name a worker may take has a run in it. None was dropped: one of them is somebody's. */
export class WorkerNamesTakenError extends UltimateError {
  constructor(name: string, owner: string, adminUrl: string) {
    const [, where, pid] = OWNER.exec(owner) ?? [];
    const host = where?.split('/')[0];
    super({
      code: 'X_TEST_DB_UNAVAILABLE',
      cause: `all ${String(MAX_NAMES)} databases this worker may take are in use, "${name}" by process ${String(pid)} on ${String(host)}, so none was dropped`,
      fix: `${psqlTo(adminUrl)} -c 'DROP DATABASE "${renderFixShellArg(name, '<its name>')}"'   # once that run is over; a claim of another machine ends by itself ${String(FOREIGN_CLAIM_S / 60)} minutes after it was made. Else pass acquireWorkerDatabase another templateName`,
    });
  }
}

/** The first of `nameAt(1)`, `nameAt(2)`, … that nobody is in. Asked under the template's lock. */
export async function freeName(
  admin: SqlRunner,
  adminUrl: string,
  nameAt: (turn: number) => string,
): Promise<string> {
  if (admin.query === undefined) return nameAt(1);
  let first = '';
  for (let turn = 1; turn <= MAX_NAMES; turn += 1) {
    const [row] = await admin.query(ownerOfSql(nameAt(turn)));
    if (!inUse(row)) return nameAt(turn);
    if (turn === 1) first = String(row?.['owner']);
  }
  throw new WorkerNamesTakenError(nameAt(1), first, adminUrl);
}

/** Best effort: a role that may not set it has the clone all the same, without the protection. */
export async function claimClone(admin: SqlRunner, name: string): Promise<void> {
  if (admin.query === undefined) return;
  await admin.exec(ownSql(name)).catch(() => undefined);
}
