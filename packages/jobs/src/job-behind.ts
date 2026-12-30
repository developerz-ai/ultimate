// Which of these jobs wait behind a run a cancel is undoing (`EnqueueRequest.compensates`): accepted,
// and with no row until that run has ended. `JobDriver.behind` on Postgres and Redis; the memory driver
// keeps the requests in a map of its own (`driver-memory-enqueue.ts`).

import type { PgExecutor } from '@ultimat3/core';
import { NEXT_RUN_STEP } from './driver-enqueue';

/**
 * `$1` the job's name, `$2` the ids. Its candidates are the rows of `x_jobs_debounced_idx` under that
 * name, as `SQL_START_STRANDED`'s are: recording a next run always sets `debounced_id`.
 */
export const SQL_JOBS_BEHIND = `
select n.output->>'id' as id
  from x_jobs j
  join x_job_steps n on n.run_id = j.run_id and n.name = '${NEXT_RUN_STEP}' and n.attempts <= 0
 where j.name = $1 and j.debounced_id is not null and (n.output->>'id')::uuid = any($2::uuid[])
`.trim();

export async function pgBehind(
  exec: PgExecutor,
  name: string,
  ids: readonly string[],
): Promise<readonly string[]> {
  if (ids.length === 0) return [];
  const rows = await exec.query<{ id: string }>(SQL_JOBS_BEHIND, [name, ids]);
  return rows.map((row) => row.id);
}

/** Runs one script looks at. All of them in one, 10,000 held the server for 88 ms a look. */
export const BEHIND_PAGE = 500;

/** `ARGV`: namespace, the job's name, a page of runs. The id of every request of that job behind one. */
export const REDIS_JOBS_BEHIND = `
local P = ARGV[1]
local out = {}
for at = 3, #ARGV do
  local row = redis.call('HMGET', P .. ':job:' .. ARGV[at], 'runId', 'name')
  local runId = row[2] == ARGV[2] and row[1]
  local recorded = runId and redis.call('HGET', P .. ':steps:' .. runId, '${NEXT_RUN_STEP}')
  if recorded then out[#out + 1] = cjson.decode(recorded)[1] end
end
return out
`.trim();

const listOf = (reply: unknown): readonly string[] =>
  Array.isArray(reply) ? reply.map(String) : [];

/**
 * `scan` is one `ZSCAN` of `:behind`: a run that is in the set all the while is seen, however others come
 * and go, where a page by rank skips one. One that leaves it meanwhile has started what waited.
 */
export async function redisBehind(
  run: (script: string, args: readonly string[]) => Promise<unknown>,
  scan: (cursor: string) => Promise<unknown>,
  name: string,
  ids: readonly string[],
): Promise<readonly string[]> {
  const waiting = new Set<string>();
  const left = new Set(ids);
  for (let cursor: string | undefined = '0'; cursor !== undefined && left.size > 0; ) {
    const [next, page]: readonly unknown[] = (await scan(cursor)) as readonly unknown[];
    // Each run with its score behind it.
    const runs = listOf(page).filter((_, at) => at % 2 === 0);
    for (const id of runs.length === 0
      ? []
      : listOf(await run(REDIS_JOBS_BEHIND, [name, ...runs]))) {
      if (left.delete(id)) waiting.add(id);
    }
    cursor = String(next) === '0' ? undefined : String(next);
  }
  return ids.filter((id) => waiting.has(id));
}
