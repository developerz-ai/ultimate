// What `x retire` asks the kernel about its target before each signal: who the pid is (its start
// time, so a recycled pid is never signalled) and whether it has armed the retire (SIGUSR2 in its
// caught set, so a signal never lands on a process whose default action for it is to die).

/** One read of `/proc/<pid>`: `undefined` where there is no procfs, or the pid is gone. */
export interface ProcFacts {
  /** `starttime`, field 22 of `/proc/<pid>/stat`: two processes sharing a pid never share it. */
  readonly start: string;
  /** SIGUSR2 is in `SigCgt`: a listener is installed, so the signal retires rather than kills. */
  readonly armed: boolean;
}

/** SIGUSR2 on Linux, the only platform with the procfs this reads: bit 11 of the caught mask. */
const LINUX_SIGUSR2 = 12n;

/**
 * `starttime` follows the `(comm)` field, which may itself hold spaces and parentheses, so the
 * fields are counted from its LAST `)`: state is field 3 there, so starttime is the 20th after it.
 */
function startTime(stat: string): string | undefined {
  const close = stat.lastIndexOf(')');
  if (close < 0) return undefined;
  return stat
    .slice(close + 1)
    .trim()
    .split(/\s+/)[19];
}

function caughtUsr2(status: string): boolean | undefined {
  const line = /^SigCgt:\s*([0-9a-f]+)$/im.exec(status);
  if (line?.[1] === undefined) return undefined;
  return ((BigInt(`0x${line[1]}`) >> (LINUX_SIGUSR2 - 1n)) & 1n) === 1n;
}

/** One process's facts from its `stat` and `status` text; either unparsed is `undefined`. */
export function parseProcFacts(stat: string, status: string): ProcFacts | undefined {
  const start = startTime(stat);
  const armed = caughtUsr2(status);
  return start === undefined || armed === undefined ? undefined : { start, armed };
}

/** Reads `/proc/<pid>/{stat,status}`; anything unreadable or unparsed is `undefined`, never a guess. */
export async function readProcFacts(pid: number): Promise<ProcFacts | undefined> {
  try {
    const [stat, status] = await Promise.all([
      Bun.file(`/proc/${String(pid)}/stat`).text(),
      Bun.file(`/proc/${String(pid)}/status`).text(),
    ]);
    return parseProcFacts(stat, status);
  } catch {
    // No procfs (macOS), or the pid left between the two reads: no facts, and the caller's
    // liveness probe answers which.
    return undefined;
  }
}
