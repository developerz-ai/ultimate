// A checkpoint of the holder's own, told from a backup copied over the open directory: both write
// PGlite's control file, and `isUntouched` may forgive only the first. The write-ahead log tells
// them apart, because a checkpoint of this session is recorded between the log's end before the
// statement and its end after it, and no file from elsewhere says that.

import type { DbClient } from '@ultimat3/db';
import { sql } from '@ultimat3/db';
import { controlStamp, type DataDirHold } from './dev-data-dir-lock';

/** What a statement is sent on: the client, or the connection a transaction has. */
export type Session = DbClient;

/** Where the log ends. `undefined` where the session does not say: in a transaction that failed. */
const logEnd = async (session: Session): Promise<string | undefined> => {
  const row = await session
    .one<{ at: string }>(sql`select pg_current_wal_insert_lsn()::text as at`)
    .catch(() => null);
  return row?.at;
};

/** Whether the control file on disk names a checkpoint this session has made since `from`. */
const madeSince = async (session: Session, from: string): Promise<boolean> => {
  const row = await session
    .one<{ own: boolean }>(sql`
      select checkpoint_lsn >= ${from}::pg_lsn and checkpoint_lsn < pg_current_wal_insert_lsn() as own
      from pg_control_checkpoint()`)
    .catch(() => null);
  return row?.own === true;
};

/**
 * `send`, a statement on `session` that may checkpoint. The control file it leaves is the holder's
 * own only if nobody had written there before it, the log bears it out, and nobody wrote there
 * while the log was asked. In doubt it is somebody else's, which costs a clean close and no data.
 */
export async function sendCheckpoint<T>(
  session: Session,
  hold: DataDirHold,
  dataDir: string,
  send: () => Promise<T>,
): Promise<T> {
  const from = await logEnd(session);
  // Last, in the turn of the send.
  const untouched = hold.isUntouched();
  const before = controlStamp(dataDir);
  const result = await send();
  const written = controlStamp(dataDir);
  if (from === undefined || !untouched || written === undefined || written === before) {
    return result;
  }
  if ((await madeSince(session, from)) && controlStamp(dataDir) === written) hold.wrote(written);
  return result;
}
