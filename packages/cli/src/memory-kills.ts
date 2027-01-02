// How many processes the kernel has ended for want of memory in this process's cgroup, the ones below
// it included. Read before and after a command, it tells a test that failed from one that was killed:
// both are an exit code, and only one of them is helped by running it again.

import type { ReadFile } from './cgroup-read';
import { cgroupLines, readOrNothing, v1Chain, v2Chain } from './cgroup-read';

/** `memory.events` of v2 and `memory.oom_control` of v1 spell it alike. */
const KILLED = /^oom_kill (\d+)$/m;

/** The file this process's count is in, v2 before v1; `undefined` where neither counts. */
function countFile(read: ReadFile): string | undefined {
  const lines = cgroupLines(read);
  const v2 = v2Chain(lines, read)?.at(-1);
  const v1 = v1Chain(lines, 'memory', read)?.at(-1);
  return [
    ...(v2 === undefined ? [] : [`${v2}/memory.events`]),
    ...(v1 === undefined ? [] : [`${v1}/memory.oom_control`]),
  ].find((file) => KILLED.test(read(file) ?? ''));
}

/** Looked up once: the table of mounts is long, and every command the CLI runs asks. */
const found = new WeakMap<ReadFile, { readonly file: string | undefined }>();

/** The count so far; `undefined` where nobody counts: off Linux, and without the memory controller. */
export function memoryKills(read: ReadFile = readOrNothing): number | undefined {
  const { file } = found.get(read) ?? { file: countFile(read) };
  found.set(read, { file });
  const count = file === undefined ? undefined : KILLED.exec(read(file) ?? '')?.[1];
  return count === undefined ? undefined : Number(count);
}

/** What is counted from here on: 0 where nobody counts. */
export function watchMemoryKills(read: ReadFile = readOrNothing): () => number {
  const before = memoryKills(read);
  return () => Math.max(0, (memoryKills(read) ?? 0) - (before ?? 0));
}
