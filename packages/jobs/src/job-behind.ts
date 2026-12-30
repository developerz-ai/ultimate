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

/** `ARGV`: namespace, the job's name. The id of every request of that job recorded behind a run. */
export const REDIS_JOBS_BEHIND = `
local P = ARGV[1]
local out = {}
for _, holder in ipairs(redis.call('ZRANGE', P .. ':behind', 0, -1)) do
  local row = redis.call('HMGET', P .. ':job:' .. holder, 'runId', 'name')
  local runId = row[2] == ARGV[2] and row[1]
  local recorded = runId and redis.call('HGET', P .. ':steps:' .. runId, '${NEXT_RUN_STEP}')
  if recorded then out[#out + 1] = cjson.decode(recorded)[1] end
end
return out
`.trim();

export async function redisBehind(
  run: (script: string, args: readonly string[]) => Promise<unknown>,
  name: string,
  ids: readonly string[],
): Promise<readonly string[]> {
  if (ids.length === 0) return [];
  const reply = await run(REDIS_JOBS_BEHIND, [name]);
  const waiting = new Set(Array.isArray(reply) ? reply.map(String) : []);
  return ids.filter((id) => waiting.has(id));
}
