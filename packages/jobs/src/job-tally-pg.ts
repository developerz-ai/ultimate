// The pg driver's `tally`: one statement, one row, a primary-key probe per id. The counts are taken in
// the database, so a batch of 10,000 asks for a line and not for 10,000 rows.

import type { PgExecutor } from '@ultimat3/core';
import { num } from './driver-pg-rows';
import type { JobEnding, JobTally } from './job-tally';
import { endingOfRow, JOB_TALLY_ENDINGS, JOB_TALLY_ERROR_CHARS } from './job-tally';

/** `$1` the ids. `ordinality` keeps their order in what is named. */
export const SQL_JOB_TALLY = `
with asked as (
  select a.id, a.place, j.state, j.idempotency_key as key, left(j.last_error, ${JOB_TALLY_ERROR_CHARS}) as error
    from unnest($1::uuid[]) with ordinality as a(id, place)
    left join x_jobs j on j.id = a.id
), named as (
  select id, place, state, key, error from asked
   where state in ('dead', 'failed', 'cancelled')
   order by place limit ${JOB_TALLY_ENDINGS}
)
select (count(*) filter (where state in ('ready', 'delayed', 'running', 'suspended')))::int as live,
       (count(*) filter (where state = 'done'))::int as done,
       (count(*) filter (where state in ('dead', 'failed')))::int as failed,
       (count(*) filter (where state = 'cancelled'))::int as cancelled,
       coalesce(json_agg(id order by place) filter (where state is null), '[]') as missing,
       (select coalesce(json_agg(json_build_object(
                 'id', n.id, 'key', n.key, 'state', n.state, 'error', n.error) order by n.place), '[]')
          from named n) as endings
  from asked
`.trim();

interface TallyRow {
  readonly live: number | string;
  readonly done: number | string;
  readonly failed: number | string;
  readonly cancelled: number | string;
  readonly missing: unknown;
  readonly endings: unknown;
}

/** A `json` column, from a client that parses it or one that does not. */
function listOf<T>(raw: unknown): readonly T[] {
  const value: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return Array.isArray(value) ? (value as readonly T[]) : [];
}

export async function pgTally(exec: PgExecutor, ids: readonly string[]): Promise<JobTally> {
  const [row] = await exec.query<TallyRow>(SQL_JOB_TALLY, [ids]);
  return {
    live: num(row?.live),
    done: num(row?.done),
    failed: num(row?.failed),
    cancelled: num(row?.cancelled),
    endings: listOf<Parameters<typeof endingOfRow>[0]>(row?.endings)
      .map(endingOfRow)
      .filter((ending): ending is JobEnding => ending !== undefined),
    missing: listOf<string>(row?.missing),
  };
}
