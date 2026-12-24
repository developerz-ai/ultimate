// `driver-pg-stranded.ts` for Redis: the runs a worker of an older release ended without starting what
// waited behind them. Redis has no index to ask, so a row is put in `:behind` when a run is recorded
// behind it or a cancel turns it round, and taken out by the script of this release that ends it.

import { NEXT_RUN_STEP } from './driver-enqueue';
import { START_NEXT } from './driver-redis-enqueue-scripts';
import { NOW_OF } from './driver-redis-scripts';
import { UNWINDING_STEP } from './errors-saga';
import { OWES } from './job-status-redis';

/**
 * `ARGV`: namespace, now (`NOW_OF`), the most rows to look at. A row still live is looked at again
 * after the others: its score is the last look. Answers how many runs were started.
 */
export const REDIS_START_STRANDED = `
${NOW_OF}
${START_NEXT}
${OWES}
local P = ARGV[1]
local now = now_of(ARGV[2])
local behind = P .. ':behind'
local count = 0
for _, id in ipairs(redis.call('ZRANGE', behind, 0, tonumber(ARGV[3]) - 1)) do
  local job = P .. ':job:' .. id
  local row = redis.call('HMGET', job, 'state', 'queue', 'nk', 'runId')
  local steps = P .. ':steps:' .. (row[4] or '')
  if not row[1] then
    redis.call('ZREM', behind, id)
  elseif LIVE[row[1]] then
    redis.call('ZADD', behind, now, id)
  else
    local ok, mark = pcall(cjson.decode, redis.call('HGET', steps, '${UNWINDING_STEP}') or 'null')
    local cancelled = ok and type(mark) == 'table' and type(mark.output) == 'table'
      and mark.output.cancelled == true
    if cancelled and (row[1] == 'dead' or row[1] == 'failed') and not owes(steps) then
      redis.call('ZREM', P .. ':' .. row[1] .. ':' .. row[2], id)
      redis.call('ZREM', P .. ':owed', id)
      redis.call('HSET', job, 'state', 'cancelled')
    end
    local recorded = redis.call('HGET', steps, '${NEXT_RUN_STEP}')
    local request = recorded and cjson.decode(recorded)
    local stamp = request and (request[17] or request[1])
    local holder = redis.call('HGET', P .. ':idem', row[3])
    local live = holder and LIVE[redis.call('HGET', P .. ':job:' .. holder, 'state') or '']
    local last = redis.call('GET', P .. ':debounce:' .. row[3])
    local newest = last and stamp_of(P .. ':job:' .. last, last)
    if request and request[15] ~= '' and newest and newest > stamp then
      redis.call('HDEL', steps, '${NEXT_RUN_STEP}')
      redis.call('ZREM', behind, id)
    elseif request and live then
      redis.call('ZADD', behind, now, id)
    else
      if request and redis.call('EXISTS', P .. ':job:' .. request[1]) == 0 then
        start_next(P, id, row[3], row[4])
        count = count + 1
      end
      redis.call('ZREM', behind, id)
    end
  end
end
return count
`.trim();
