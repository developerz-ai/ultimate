// The redis driver's `tally`: one script per `CHUNK` of ids, so a batch of 10,000 never holds the
// server for all of them at once, and the chunks' answers added up here.

import type { JobEnding, JobTally } from './job-tally';
import { endingOfRow, JOB_TALLY_ENDINGS, JOB_TALLY_ERROR_CHARS } from './job-tally';

const CHUNK = 1_000;

/** `ARGV`: namespace, then the ids. Answers the four counts, the missing ids, the endings. */
export const REDIS_JOB_TALLY = `
local P = ARGV[1]
local live, done, failed, cancelled = 0, 0, 0, 0
local missing, endings = {}, {}
for at = 2, #ARGV do
  local id = ARGV[at]
  local row = redis.call('HMGET', P .. ':job:' .. id, 'state', 'idempotencyKey', 'lastError')
  local state = row[1]
  if not state then missing[#missing + 1] = id
  elseif state == 'done' then done = done + 1
  elseif state == 'ready' or state == 'delayed' or state == 'running' or state == 'suspended' then
    live = live + 1
  else
    if state == 'cancelled' then cancelled = cancelled + 1 else failed = failed + 1 end
    if #endings < ${JOB_TALLY_ENDINGS} * 4 then
      endings[#endings + 1] = id
      endings[#endings + 1] = row[2] or ''
      endings[#endings + 1] = state
      endings[#endings + 1] = string.sub(row[3] or '', 1, ${JOB_TALLY_ERROR_CHARS} * 4)
    end
  end
end
return { live, done, failed, cancelled, missing, endings }
`.trim();

const listOf = (reply: unknown): readonly unknown[] => (Array.isArray(reply) ? reply : []);

function endingsOf(flat: readonly unknown[]): readonly JobEnding[] {
  const found: JobEnding[] = [];
  for (let at = 0; at + 3 < flat.length; at += 4) {
    const [id, key, state, error] = flat.slice(at, at + 4).map(String);
    const ending = endingOfRow({ id: id ?? '', key: key ?? '', state: state ?? '', error });
    if (ending !== undefined) found.push(ending);
  }
  return found;
}

export async function redisTally(
  run: (script: string, args: readonly string[]) => Promise<unknown>,
  ids: readonly string[],
): Promise<JobTally> {
  const counts = { live: 0, done: 0, failed: 0, cancelled: 0 };
  const endings: JobEnding[] = [];
  const missing: string[] = [];
  for (let at = 0; at < ids.length; at += CHUNK) {
    const reply = listOf(await run(REDIS_JOB_TALLY, ids.slice(at, at + CHUNK)));
    const [live, done, failed, cancelled] = reply.slice(0, 4).map(Number);
    counts.live += live ?? 0;
    counts.done += done ?? 0;
    counts.failed += failed ?? 0;
    counts.cancelled += cancelled ?? 0;
    missing.push(...listOf(reply[4]).map(String));
    endings.push(...endingsOf(listOf(reply[5])));
  }
  return { ...counts, endings: endings.slice(0, JOB_TALLY_ENDINGS), missing };
}
