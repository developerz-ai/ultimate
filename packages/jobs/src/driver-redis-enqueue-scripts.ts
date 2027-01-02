// The Redis driver's enqueue, as Lua: the one insert both enqueue scripts call, and the start of an
// edit that waited on a run, which the settle and claim scripts call when they end one. Split off
// `driver-redis-scripts.ts` at its size ceiling; the scripts are re-exported from it unchanged.

import { NEXT_RUN_STEP } from './driver-enqueue';
import { UNWINDING_STEP } from './errors-saga';

/**
 * The live states as a Lua set, the four `LIVE_STATES` names — the idempotency namespace holds a
 * key only while one of them does, exactly as `x_jobs_name_tenant_idempotency_live_idx` does.
 */
export const LIVE = `local LIVE = { ready = true, delayed = true, running = true, suspended = true }`;

/** Whether a cancel is undoing the run whose steps these are (`stopping`, `driver-pg-next-run-sql.ts`). */
const IS_STOPPING = `
local function is_stopping(steps)
  local ok, mark = pcall(cjson.decode, redis.call('HGET', steps, '${UNWINDING_STEP}') or 'null')
  if not ok or type(mark) ~= 'table' or type(mark.output) ~= 'table' then return false end
  return mark.output.cancelled == true or mark.output.stopped == true
end`;

/** Fields one request binds, after the namespace — what `ENQUEUE_ONE` reads from `a[o]` on. */
export const ENQUEUE_ARITY = 16;

/**
 * One enqueue, as a Lua function both enqueue scripts call, so the single and the batch insert are
 * ONE body. `a[o]` onwards, `ENQUEUE_ARITY` fields: id, name, queue, input, idempotency key,
 * runId, maxAttempts, runAt, now, tenant, traceparent, enqueuedBy, namespace field, expiresAt
 * (`''`: none), for `onConflict: 'replace'` an ended row's time to live (`''`: another policy), and
 * `'1'` when the job compensates.
 * Answers `{ outcome, id, runId }`: `published` when the caller-allocated id already names a row
 * (`SQL_ENQUEUE`'s `not exists`), `replaced` when a waiting holder took this input and runAt
 * (`SQL_ENQUEUE_REPLACE`), `deduped` when a live row holds the key otherwise, `created` otherwise.
 *
 * A replace starts a NEW run on a holder ever claimed and leaves an unwinding one alone, as
 * `SQL_ENQUEUE_REPLACE` does and for its reasons; the old run's steps then expire as an ended
 * row's do, where pg's retention sweeps them. For a job that compensates, a WAITING holder ever
 * claimed is left as it is and the request is recorded on its run (`SQL_ENQUEUE_AFTER`): its fields
 * as they came, so `start_next` enqueues exactly what was sent. A running or suspended one with
 * nothing recorded is past replacing on every driver, and answers `deduped` (`ConflictPolicy`).
 *
 * A holder whose run a cancel is undoing (`is_stopping`) takes any request that way, whatever its
 * policy, and answers it `created` under its own ids; one already waiting there is met as a waiting
 * row is — `SQL_ENQUEUE_AFTER_CANCEL`. A 17th field is the newest request whose input it carries.
 *
 * A run started in the place of another, or behind one, has the request's own id for its run id and
 * never the one it names (`EnqueueRequest.runId`).
 *
 * The debounce fence is `SQL_ENQUEUE_REPLACE`'s: a job hash's `debounced` field is the id of the
 * request whose input it holds, and `:debounce:<key>` names the last row a replace wrote — kept
 * past the run, so a replace published again after its holder finished meets it, and expiring WITH
 * that row (`ended`): one key per distinct key ever debounced, kept forever, was the leak. An entry
 * whose row is gone is dropped where it is found, as `newer` stops matching a pruned pg row. A
 * field of the `:debounce` HASH is the same fence as written before 31.x, read until it is moved.
 */
const ENQUEUE_ONE = `
${LIVE}
local function stamp_of(job, id)
  return redis.call('HGET', job, 'debounced') or id
end
${IS_STOPPING}
local function enqueue_one(P, a, o)
  local id = a[o]
  local job = P .. ':job:' .. id
  if redis.call('EXISTS', job) == 1 then
    return { 'published', id, redis.call('HGET', job, 'runId') }
  end
  local nk = a[o + 12]
  local replace = a[o + 14] ~= ''
  local fence = P .. ':debounce:' .. nk
  if replace then
    local last = redis.call('GET', fence) or redis.call('HGET', P .. ':debounce', nk)
    if last then
      local row = redis.call('HMGET', P .. ':job:' .. last, 'debounced', 'runId')
      if not row[1] then
        redis.call('DEL', fence)
        redis.call('HDEL', P .. ':debounce', nk)
      elseif row[1] >= id then return { 'deduped', last, row[2] } end
    end
  end
  local now = tonumber(a[o + 8])
  local runAt = tonumber(a[o + 7])
  local state = 'ready'
  if runAt > now then state = 'delayed' end
  local holder = redis.call('HGET', P .. ':idem', nk)
  if holder then
    local held = P .. ':job:' .. holder
    local row = redis.call('HMGET', held, 'state', 'runId', 'queue', 'claim')
    if row[1] and LIVE[row[1]] then
      local steps = P .. ':steps:' .. row[2]
      local waiting = row[1] == 'ready' or row[1] == 'delayed'
      local claimed = tonumber(row[4] or '0') > 0
      if is_stopping(steps) then
        local stamp = redis.call('HGET', held, 'debounced')
        local waits = redis.call('HGET', steps, '${NEXT_RUN_STEP}')
        if waits then waits = cjson.decode(waits) end
        if waits and waits[1] == id then return { 'published', id, waits[6] } end
        if not waits and stamp == id then return { 'deduped', holder, row[2] } end
        if waits and not replace then return { 'deduped', waits[1], waits[6] } end
        local request = {}
        for i = 0, ${ENQUEUE_ARITY} - 1 do request[i + 1] = a[o + i] end
        request[6], request[${ENQUEUE_ARITY + 1}] = id, id
        if waits then request[1], request[6] = waits[1], waits[6] end
        redis.call('HSET', steps, '${NEXT_RUN_STEP}', cjson.encode(request))
        redis.call('ZADD', P .. ':behind', a[o + 8], holder)
        if not stamp or stamp < id then redis.call('HSET', held, 'debounced', id) end
        redis.call('SET', fence, holder)
        redis.call('HDEL', P .. ':debounce', nk)
        return { waits and 'deduped' or 'created', request[1], request[6] }
      end
      local newest = replace and stamp_of(held, holder) < id
      if newest and a[o + 15] == '1'
        and ((waiting and claimed) or redis.call('HEXISTS', steps, '${NEXT_RUN_STEP}') == 1) then
        local request = {}
        for i = 0, ${ENQUEUE_ARITY} - 1 do request[i + 1] = a[o + i] end
        request[6] = id
        redis.call('HSET', steps, '${NEXT_RUN_STEP}', cjson.encode(request))
        redis.call('ZADD', P .. ':behind', a[o + 8], holder)
        redis.call('HSET', held, 'debounced', id)
        redis.call('SET', fence, holder)
        redis.call('HDEL', P .. ':debounce', nk)
      elseif newest and waiting and redis.call('HEXISTS', steps, '${UNWINDING_STEP}') == 0 then
        local runId = row[2]
        if claimed then
          runId = id
          local ttl = tonumber(a[o + 14])
          if ttl > 0 then redis.call('PEXPIRE', steps, ttl) end
        end
        redis.call('HSET', held, 'input', a[o + 3], 'runAt', a[o + 7], 'state', state,
          'updatedAt', a[o + 8], 'debounced', id, 'runId', runId, 'attempt', '0')
        redis.call('HDEL', held, 'lastError', 'lastErrorStack')
        if a[o + 13] ~= '' then redis.call('HSET', held, 'expiresAt', a[o + 13])
        else redis.call('HDEL', held, 'expiresAt') end
        redis.call('ZADD', P .. ':wait:' .. row[3], runAt, holder)
        redis.call('SET', fence, holder)
        redis.call('HDEL', P .. ':debounce', nk)
        return { 'replaced', holder, runId }
      end
      return { 'deduped', holder, row[2] }
    end
  end
  local queue = a[o + 2]
  redis.call('HSET', job,
    'id', id, 'name', a[o + 1], 'queue', queue, 'input', a[o + 3], 'idempotencyKey', a[o + 4],
    'runId', a[o + 5], 'attempt', '0', 'maxAttempts', a[o + 6], 'state', state,
    'runAt', a[o + 7], 'createdAt', a[o + 8], 'updatedAt', a[o + 8], 'claim', '0', 'nk', nk)
  if a[o + 9] ~= '' then redis.call('HSET', job, 'tenantId', a[o + 9]) end
  if a[o + 10] ~= '' then redis.call('HSET', job, 'traceparent', a[o + 10]) end
  if a[o + 11] ~= '' then redis.call('HSET', job, 'enqueuedBy', a[o + 11]) end
  if a[o + 13] ~= '' then redis.call('HSET', job, 'expiresAt', a[o + 13]) end
  if replace then
    redis.call('HSET', job, 'debounced', id)
    redis.call('SET', fence, id)
    redis.call('HDEL', P .. ':debounce', nk)
  end
  redis.call('ZADD', P .. ':wait:' .. queue, runAt, id)
  redis.call('SADD', P .. ':queues', queue)
  redis.call('HSET', P .. ':idem', nk, id)
  return { 'created', id, a[o + 5] }
end
`;

/**
 * `startNextRun`: `id`'s run just ENDED, its key already given up — take the edit recorded on it, if
 * one is, and enqueue it as the row it was sent to be. Debounced under its own id, as a replace's
 * insert is. No `not exists` for newer input, as pg has: this driver has no `x jobs retry` to bring a
 * cancelled row back. `started`: whether a run has a step of its own, which that record is not.
 */
export const START_NEXT = `
${ENQUEUE_ONE}
local function started(P, runId)
  local steps = P .. ':steps:' .. runId
  return redis.call('HLEN', steps) > redis.call('HEXISTS', steps, '${NEXT_RUN_STEP}')
end
local function start_next(P, id, nk, runId)
  local steps = P .. ':steps:' .. runId
  redis.call('ZREM', P .. ':behind', id)
  local recorded = redis.call('HGET', steps, '${NEXT_RUN_STEP}')
  if not recorded then return end
  redis.call('HDEL', steps, '${NEXT_RUN_STEP}')
  local request = cjson.decode(recorded)
  local nextId = request[1]
  request[15] = ''
  enqueue_one(P, request, 1)
  redis.call('HSET', P .. ':job:' .. nextId, 'debounced', request[${ENQUEUE_ARITY + 1}] or nextId)
  redis.call('SET', P .. ':debounce:' .. nk, nextId)
end
`;

/**
 * `SQL_ENQUEUE`. `ARGV`: namespace, one request's `ENQUEUE_ARITY` fields, then, for a request with a
 * `place`, the score it waits at in place of its runAt. Behind the fields and none of them, because
 * another release reads those back (`START_NEXT`); `XX`, because a row recorded behind another run
 * waits in no set yet.
 */
export const REDIS_ENQUEUE = `
${ENQUEUE_ONE}
local answer = enqueue_one(ARGV[1], ARGV, 2)
local score = ARGV[${ENQUEUE_ARITY + 2}]
if score and answer[1] == 'created' then
  redis.call('ZADD', ARGV[1] .. ':wait:' .. ARGV[4], 'XX', score, answer[2])
end
return answer
`.trim();

/**
 * `SQL_ENQUEUE_MANY`: every request in ONE script, so the batch is atomic on the server and a key
 * twice in it is one job — the second request meets the first's `idem` entry. `ARGV`: namespace,
 * then `ENQUEUE_ARITY` fields per request, in request order. Answers the three fields
 * `enqueue_one` answers, per request, flat and in order.
 */
export const REDIS_ENQUEUE_MANY = `
${ENQUEUE_ONE}
local out = {}
for o = 2, #ARGV, ${ENQUEUE_ARITY} do
  local answer = enqueue_one(ARGV[1], ARGV, o)
  table.insert(out, answer[1])
  table.insert(out, answer[2])
  table.insert(out, answer[3])
end
return out
`.trim();

/**
 * A batch with a `StepAlong`: `REDIS_ENQUEUE_MANY` under a claim (`REDIS_STEP_PUT_FENCED`'s fence), and
 * the step that sends them put with them where each request added a row. `ARGV`: namespace, job id, worker,
 * claim, runId, step name, the record as JSON, then the requests. Answers whether the claim stands and
 * whether the step was put, `1` or `0` each, then as that one does; `0` alone for a claim that is gone.
 */
export const REDIS_ENQUEUE_MANY_RECORDED = `
${ENQUEUE_ONE}
local P = ARGV[1]
local held = redis.call('HMGET', P .. ':job:' .. ARGV[2], 'state', 'claimedBy', 'claim')
if held[1] ~= 'running' or held[2] ~= ARGV[3] or held[3] ~= ARGV[4] then return { 0 } end
local out = { 1, 1 }
for o = 8, #ARGV, ${ENQUEUE_ARITY} do
  local answer = enqueue_one(P, ARGV, o)
  if answer[1] ~= 'created' then out[2] = 0 end
  table.insert(out, answer[1])
  table.insert(out, answer[2])
  table.insert(out, answer[3])
end
if out[2] == 1 then redis.call('HSET', P .. ':steps:' .. ARGV[5], ARGV[6], ARGV[7]) end
return out
`.trim();

/**
 * `JobDriver.holderIds`. `ARGV`: namespace, then the id (`''`: none) and the namespace field of each
 * request. Answers an id each, `''` for a request that would add a row.
 */
export const REDIS_HOLDER_IDS = `
${LIVE}
${IS_STOPPING}
local P = ARGV[1]
local out = {}
for o = 2, #ARGV, 2 do
  local found = ''
  if ARGV[o] ~= '' and redis.call('EXISTS', P .. ':job:' .. ARGV[o]) == 1 then
    found = ARGV[o]
  else
    local holder = redis.call('HGET', P .. ':idem', ARGV[o + 1])
    if holder then
      local row = redis.call('HMGET', P .. ':job:' .. holder, 'state', 'runId')
      if row[1] and LIVE[row[1]] then
        local steps = P .. ':steps:' .. row[2]
        if is_stopping(steps) then
          local waits = redis.call('HGET', steps, '${NEXT_RUN_STEP}')
          found = waits and cjson.decode(waits)[1] or ''
        else
          found = holder
        end
      end
    end
  end
  out[#out + 1] = found
end
return out
`.trim();
