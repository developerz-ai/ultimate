// The redis driver's `tenantJobs`: one Lua script each, fenced on the tenant inside the script, so
// another tenant's row and a missing one are the same nil reply from the same single `HMGET`.
// The cancel is `SQL_CANCEL`'s write in this driver's key layout (`driver-redis.ts`).

import { isJobState } from './driver';
import { NEXT_RUN_STEP } from './driver-enqueue';
import { START_NEXT } from './driver-redis-enqueue-scripts';
import { ENDED, NOW_OF } from './driver-redis-scripts';
import { COMPENSATE_PREFIX, UNWINDING_STEP } from './errors-saga';
import type { JobStatusRow, TenantJobs } from './job-status-port';
import { CANCELLED_UNWIND, OWES_UNDO, OWES_UNDO_ONCE } from './steps-owed';

/** The fields a status reply carries, in this order. `progress` is not kept by this driver. */
const STATUS_FIELDS = `'id', 'name', 'state', 'attempt', 'maxAttempts', 'runAt', 'createdAt', 'updatedAt'`;

/**
 * `ARGV`: namespace, id, tenant, name (`''`: any). An absent `tenantId` field reads `false`, which
 * equals no tenant's string: a row queued for no tenant matches no tenant's call.
 */
const FENCE = `
local P = ARGV[1]
local id = ARGV[2]
local job = P .. ':job:' .. id
local owner = redis.call('HMGET', job, 'tenantId', 'name')
if owner[1] ~= ARGV[3] then return nil end
if ARGV[4] ~= '' and owner[2] ~= ARGV[4] then return nil end
`;

export const REDIS_STATUS_FOR = `
${FENCE}
return redis.call('HMGET', job, ${STATUS_FIELDS})
`.trim();

/** `owedUndos()` over the run's step hash: a completed step whose compensator has not run. */
export const OWES = `
local function owes(steps)
  local done, marked = {}, {}
  for _, text in ipairs(redis.call('HVALS', steps)) do
    local ok, step = pcall(cjson.decode, text)
    if ok and type(step) == 'table' then
      if step.status == 'completed' then done[step.name] = true end
      if (step.event == '${OWES_UNDO}' and step.status == 'completed')
        or (step.event == '${OWES_UNDO_ONCE}' and step.status ~= 'cleared') then
        marked[#marked + 1] = step.name
      end
    end
  end
  for _, name in ipairs(marked) do
    if not done['${COMPENSATE_PREFIX}' .. name] then return true end
  end
  return false
end
`;

/**
 * `SQL_JOB_CANCEL_FOR`. `ARGV`: the fence's four, then the reason (`''`: keep `lastError`), now
 * (`NOW_OF`), a cancelled row's time to live. A live row leaves every queue set and frees its key
 * (`:idem`, as every ending does); a heartbeat or settle of the run's worker then finds it not
 * `running` and stops. A run that owes an undo is turned round instead, as `cancel-pg.ts` does and
 * for its reasons — in the one script, so with no row to hold first — and one already undoing itself
 * is left to finish. The first cancel either meets stops what waited on the run, and what is enqueued
 * from then on runs after it: started here when the cancel that ends the undone row lands (`cancelEnd`). Answers the row as it
 * now stands.
 */
export const REDIS_CANCEL_FOR = `
${NOW_OF}
${ENDED}
${START_NEXT}
${FENCE}
${OWES}
local held = redis.call('HMGET', job, 'state', 'queue', 'nk', 'runId', 'visibleAt')
local steps = P .. ':steps:' .. (held[4] or '')
local owed = LIVE[held[1]] and owes(steps)
if owed and redis.call('HEXISTS', steps, '${UNWINDING_STEP}') == 0 then
  local now = now_of(ARGV[6])
  local runAt = now
  if held[1] == 'running' then runAt = math.max(now, tonumber(held[5] or '0')) end
  local reason = ARGV[5] ~= '' and ARGV[5] or '${CANCELLED_UNWIND}'
  redis.call('HSET', steps, '${UNWINDING_STEP}', cjson.encode({
    runId = held[4], name = '${UNWINDING_STEP}', status = 'completed',
    output = { error = reason, cancelled = true },
    startedAt = now, completedAt = now, attempts = 1 }))
  redis.call('HSET', job, 'state', 'ready', 'runAt', runAt, 'updatedAt', now)
  if ARGV[5] ~= '' then redis.call('HSET', job, 'lastError', ARGV[5]) end
  redis.call('HDEL', job, 'visibleAt', 'claimedBy', 'expiresAt')
  redis.call('ZREM', P .. ':park:' .. held[2], id)
  redis.call('ZREM', P .. ':run:' .. held[2], id)
  redis.call('ZADD', P .. ':wait:' .. held[2], runAt, id)
  redis.call('ZADD', P .. ':behind', now, id)
  redis.call('HDEL', steps, '${NEXT_RUN_STEP}')
elseif owed and not is_stopping(steps) then
  local ok, mark = pcall(cjson.decode, redis.call('HGET', steps, '${UNWINDING_STEP}'))
  if ok and type(mark) == 'table' then
    if type(mark.output) ~= 'table' then mark.output = {} end
    mark.output.stopped = true
    redis.call('HSET', steps, '${UNWINDING_STEP}', cjson.encode(mark))
  end
  redis.call('HDEL', steps, '${NEXT_RUN_STEP}')
elseif LIVE[held[1]] and not owed then
  local now = now_of(ARGV[6])
  redis.call('HSET', job, 'state', 'cancelled', 'updatedAt', now)
  if ARGV[5] ~= '' then redis.call('HSET', job, 'lastError', ARGV[5]) end
  redis.call('HDEL', job, 'visibleAt', 'claimedBy')
  for _, set in ipairs({ 'wait', 'park', 'run' }) do
    redis.call('ZREM', P .. ':' .. set .. ':' .. held[2], id)
  end
  if redis.call('HGET', P .. ':idem', held[3]) == id then redis.call('HDEL', P .. ':idem', held[3]) end
  ended(P, id, held[3], held[4], tonumber(ARGV[7]), nil, now)
  redis.call('ZREM', P .. ':behind', id)
  if is_stopping(steps) then start_next(P, id, held[3], held[4]) end
end
return redis.call('HMGET', job, ${STATUS_FIELDS})
`.trim();

/** An `HMGET` reply in `STATUS_FIELDS` order, or nothing for the nil a fence answers. */
function rowOf(reply: unknown): JobStatusRow | undefined {
  if (!Array.isArray(reply)) return undefined;
  const [id, name, state, attempt, maxAttempts, runAt, createdAt, updatedAt] = reply.map((value) =>
    value === null || value === undefined ? '' : String(value),
  );
  if (id === undefined || id === '') return undefined;
  return {
    id,
    name: name ?? '',
    // A state the list does not know reads as dead, as `toRecord` reads it: never a cast.
    state: state !== undefined && isJobState(state) ? state : 'dead',
    attempt: Number(attempt),
    maxAttempts: Number(maxAttempts),
    runAt: Number(runAt),
    createdAt: Number(createdAt),
    updatedAt: Number(updatedAt),
  };
}

export interface RedisTenantJobsSeams {
  /** One script, routed to the namespace's slot; the namespace is its first `ARGV`. */
  readonly run: (script: string, args: readonly (string | number)[]) => Promise<unknown>;
  /** "Now" as the scripts read it: an injected clock's instant, or `''` for the server's. */
  readonly stamp: () => number | string;
  /** How long a cancelled row outlives its cancel — the dead rows' window, as pg sweeps it. */
  readonly endedTtlMs: number;
}

export function redisTenantJobs({ run, stamp, endedTtlMs }: RedisTenantJobsSeams): TenantJobs {
  return {
    async status(query) {
      return rowOf(await run(REDIS_STATUS_FOR, [query.jobId, query.tenantId, query.name ?? '']));
    },
    async cancel(query, reason) {
      const args = [query.jobId, query.tenantId, query.name ?? '', reason ?? '', stamp()];
      return rowOf(await run(REDIS_CANCEL_FOR, [...args, endedTtlMs]));
    },
  };
}
