// The scripts a 33.1.4 worker claims and ends a run with on Redis, as that release sent them:
// generated from the tag `v33.1.4`, never edited. In a roll they run beside this build's on one queue.

export const OLD_REDIS_ACK = `
local function now_of(arg)
  if arg ~= '' then return tonumber(arg) end
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end


local function ended(P, id, nk, runId, ttl, set, now)
  if ttl <= 0 then return end
  redis.call('PEXPIRE', P .. ':job:' .. id, ttl)
  redis.call('PEXPIRE', P .. ':steps:' .. runId, ttl)
  local fence = P .. ':debounce:' .. nk
  if redis.call('GET', fence) == id then redis.call('PEXPIRE', fence, ttl) end
  if redis.call('HGET', P .. ':debounce', nk) == id then
    redis.call('HDEL', P .. ':debounce', nk)
    redis.call('SET', fence, id, 'PX', ttl)
  end
  if set then redis.call('ZREMRANGEBYSCORE', set, '-inf', '(' .. (now - ttl)) end
end


local P = ARGV[1]
local id = ARGV[2]
local job = P .. ':job:' .. id
local held = redis.call('HMGET', job, 'state', 'claimedBy', 'claim', 'queue', 'nk', 'runId')
if held[1] ~= 'running' or held[2] ~= ARGV[3] or held[3] ~= ARGV[4] then return 0 end
local queue = held[4]
redis.call('HDEL', job, 'visibleAt', 'claimedBy')
redis.call('ZREM', P .. ':run:' .. queue, id)

local now = now_of(ARGV[5])
redis.call('HSET', job, 'state', 'done', 'updatedAt', now)
if ARGV[7] == '1' then redis.call('ZADD', P .. ':owed', now, id)
else redis.call('ZREM', P .. ':owed', id) end
if ARGV[7] == '1' and ARGV[8] ~= '' then redis.call('HSET', job, 'settleResult', ARGV[8])
else redis.call('HDEL', job, 'settleResult') end
redis.call('HDEL', P .. ':idem', held[5])
ended(P, id, held[5], held[6], tonumber(ARGV[6]), nil, now)
return 1
`;

export const OLD_REDIS_NACK = `
local function now_of(arg)
  if arg ~= '' then return tonumber(arg) end
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end


local function ended(P, id, nk, runId, ttl, set, now)
  if ttl <= 0 then return end
  redis.call('PEXPIRE', P .. ':job:' .. id, ttl)
  redis.call('PEXPIRE', P .. ':steps:' .. runId, ttl)
  local fence = P .. ':debounce:' .. nk
  if redis.call('GET', fence) == id then redis.call('PEXPIRE', fence, ttl) end
  if redis.call('HGET', P .. ':debounce', nk) == id then
    redis.call('HDEL', P .. ':debounce', nk)
    redis.call('SET', fence, id, 'PX', ttl)
  end
  if set then redis.call('ZREMRANGEBYSCORE', set, '-inf', '(' .. (now - ttl)) end
end


local P = ARGV[1]
local id = ARGV[2]
local job = P .. ':job:' .. id
local held = redis.call('HMGET', job, 'state', 'claimedBy', 'claim', 'queue', 'nk', 'runId')
if held[1] ~= 'running' or held[2] ~= ARGV[3] or held[3] ~= ARGV[4] then return 0 end
local queue = held[4]
redis.call('HDEL', job, 'visibleAt', 'claimedBy')
redis.call('ZREM', P .. ':run:' .. queue, id)

local now = now_of(ARGV[5])
local runAt = now + tonumber(ARGV[7])
local state = ARGV[6]
local attempt = tonumber(redis.call('HGET', job, 'attempt'))
if ARGV[8] ~= '1' then attempt = math.max(0, attempt - 1) end
redis.call('HSET', job, 'state', state, 'runAt', runAt, 'attempt', attempt, 'updatedAt', now)
if ARGV[9] == '1' then
  redis.call('HSET', job, 'lastError', ARGV[10])
  if ARGV[11] == '' then redis.call('HDEL', job, 'lastErrorStack')
  else redis.call('HSET', job, 'lastErrorStack', ARGV[11]) end
end
if state == 'ready' then
  redis.call('ZADD', P .. ':wait:' .. queue, runAt, id)
elseif state == 'suspended' then
  redis.call('ZADD', P .. ':park:' .. queue, runAt, id)
else
  local set = P .. ':' .. state .. ':' .. queue
  redis.call('ZADD', set, now, id)
  redis.call('HDEL', P .. ':idem', held[5])
  ended(P, id, held[5], held[6], tonumber(ARGV[13]), set, now)
end
redis.call('HDEL', job, 'settleResult')
if ARGV[12] == '1' and state ~= 'ready' and state ~= 'suspended' then
  redis.call('ZADD', P .. ':owed', now, id)
else redis.call('ZREM', P .. ':owed', id) end
return 1
`;

export const OLD_REDIS_CLAIM = `
local function now_of(arg)
  if arg ~= '' then return tonumber(arg) end
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end


local function ended(P, id, nk, runId, ttl, set, now)
  if ttl <= 0 then return end
  redis.call('PEXPIRE', P .. ':job:' .. id, ttl)
  redis.call('PEXPIRE', P .. ':steps:' .. runId, ttl)
  local fence = P .. ':debounce:' .. nk
  if redis.call('GET', fence) == id then redis.call('PEXPIRE', fence, ttl) end
  if redis.call('HGET', P .. ':debounce', nk) == id then
    redis.call('HDEL', P .. ':debounce', nk)
    redis.call('SET', fence, id, 'PX', ttl)
  end
  if set then redis.call('ZREMRANGEBYSCORE', set, '-inf', '(' .. (now - ttl)) end
end

local P = ARGV[1]
local now = now_of(ARGV[2])
local limit = tonumber(ARGV[3])
local visibility = tonumber(ARGV[4])
local worker = ARGV[5]
local horizon = ARGV[6] == '1'
local endedTtl = tonumber(ARGV[7])
local dropCount = tonumber(ARGV[8])
local drop = {}
for i = 1, dropCount do drop[ARGV[8 + i]] = true end
local owesCount = tonumber(ARGV[9 + dropCount])
local owes = {}
for i = 1, owesCount do owes[ARGV[9 + dropCount + i]] = true end
local first = 10 + dropCount + owesCount
local function bury(id, name, nk, runId, set)
  if owes[name] then redis.call('ZADD', P .. ':owed', now, id)
  else redis.call('ZREM', P .. ':owed', id) end
  ended(P, id, nk, runId, endedTtl, set, now)
end
local candidates = {}
if limit > 0 then
  for i = first, #ARGV do
    local queue = ARGV[i]
    for _, source in ipairs({ 'wait', 'park' }) do
      local found = redis.call('ZRANGEBYSCORE', P .. ':' .. source .. ':' .. queue, '-inf', now,
        'WITHSCORES', 'LIMIT', 0, limit)
      for j = 1, #found, 2 do
        table.insert(candidates, { id = found[j], runAt = tonumber(found[j + 1]) })
      end
    end
    local lapsed = redis.call('ZRANGEBYSCORE', P .. ':run:' .. queue, '-inf', now, 'LIMIT', 0, limit)
    for _, id in ipairs(lapsed) do
      local runAt = tonumber(redis.call('HGET', P .. ':job:' .. id, 'runAt'))
      if runAt and runAt <= now then table.insert(candidates, { id = id, runAt = runAt }) end
    end
  end
end
table.sort(candidates, function(a, b)
  if a.runAt == b.runAt then return a.id < b.id end
  return a.runAt < b.runAt
end)
local out = {}
for i = 1, math.min(limit, #candidates) do
  local id = candidates[i].id
  local job = P .. ':job:' .. id
  local row = redis.call('HMGET', job, 'state', 'attempt', 'maxAttempts', 'name', 'queue', 'claim', 'nk',
    'runId', 'expiresAt')
  local state, attempt, maxAttempts, name, queue = row[1], tonumber(row[2]), tonumber(row[3]), row[4], row[5]
  local expiresAt = tonumber(row[9])
  if (state == 'ready' or state == 'delayed') and attempt == 0 and expiresAt and expiresAt <= now then
    redis.call('ZREM', P .. ':wait:' .. queue, id)
    redis.call('HDEL', job, 'lastErrorStack')
    redis.call('HSET', job, 'state', 'failed', 'lastError', 'expired', 'updatedAt', now)
    redis.call('ZADD', P .. ':failed:' .. queue, now, id)
    redis.call('HDEL', P .. ':idem', row[7])
    bury(id, name, row[7], row[8], P .. ':failed:' .. queue)
    table.insert(out, { 'b', redis.call('HGETALL', job) })
  elseif state == 'running' and attempt >= maxAttempts then
    local final = 'dead'
    if drop[name] then final = 'failed' end
    redis.call('ZREM', P .. ':run:' .. queue, id)
    redis.call('HDEL', job, 'visibleAt', 'claimedBy', 'lastErrorStack')
    redis.call('HSET', job, 'state', final, 'lastError', 'the lease lapsed on the final attempt: the worker holding this job stopped renewing it and never settled it, and no attempts remain',
      'updatedAt', now)
    redis.call('ZADD', P .. ':' .. final .. ':' .. queue, now, id)
    redis.call('HDEL', P .. ':idem', row[7])
    bury(id, name, row[7], row[8], P .. ':' .. final .. ':' .. queue)
    table.insert(out, { 'b', redis.call('HGETALL', job) })
  else
    redis.call('ZREM', P .. ':wait:' .. queue, id)
    redis.call('ZREM', P .. ':park:' .. queue, id)
    local visibleAt = now + visibility
    redis.call('HSET', job, 'state', 'running', 'attempt', attempt + 1,
      'claim', tonumber(row[6]) + 1, 'claimedBy', worker, 'claimedAt', now,
      'visibleAt', visibleAt, 'updatedAt', now)
    redis.call('ZADD', P .. ':run:' .. queue, visibleAt, id)
    table.insert(out, { 'c', redis.call('HGETALL', job), redis.call('HVALS', P .. ':steps:' .. row[8]) })
  end
end
if #out == 0 and horizon then
  local soonest = nil
  for i = first, #ARGV do
    for _, source in ipairs({ 'wait', 'park', 'run' }) do
      local head = redis.call('ZRANGE', P .. ':' .. source .. ':' .. ARGV[i], 0, 0, 'WITHSCORES')
      local at = tonumber(head[2])
      if at and (soonest == nil or at < soonest) then soonest = at end
    end
  end
  if soonest == nil then return { { 'h' } } end
  return { { 'h', soonest - now } }
end
return out
`;
