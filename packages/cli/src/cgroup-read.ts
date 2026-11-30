// Reading this process's cgroup files, both versions: which line of `/proc/self/cgroup` names the
// hierarchy, and every directory from the mount down to it. A leaf shared by `memory-limit.ts` and
// `cpu-limit.ts`, so the two limits walk one ancestry the same way.

// why: Bun ships no synchronous file read, and `/proc` and `/sys` must be read at their real size.
import { readFileSync } from 'node:fs';

export const CGROUP_ROOT = '/sys/fs/cgroup';

export type ReadFile = (path: string) => string | undefined;

/** A missing or unreadable file is `undefined`: no cgroup there is an answer, not an error. */
export const readOrNothing: ReadFile = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

/** `/proc/self/cgroup`, a line each; empty off Linux. */
export const cgroupLines = (read: ReadFile): readonly string[] =>
  (read('/proc/self/cgroup') ?? '').split('\n');

/** Every dir from `mount` down to `path`, the mount itself first: a container's limit sits on it. */
export const cgroupChain = (mount: string, path: string): string[] => {
  const dirs = [mount];
  for (const part of path.split('/').filter(Boolean)) dirs.push(`${dirs.at(-1)}/${part}`);
  return dirs;
};

/** v2's one line (`0::/a/b`): its chain under the unified mount, or nothing on a v1-only host. */
export const v2Chain = (lines: readonly string[]): string[] | undefined => {
  const line = lines.find((candidate) => candidate.startsWith('0::'));
  return line === undefined ? undefined : cgroupChain(CGROUP_ROOT, line.slice(3).trim());
};

/** v1: the chain of the line whose controller list names `controller`, under its own mount. */
export const v1Chain = (
  lines: readonly string[],
  controller: string,
  mount: string,
): string[] | undefined => {
  const line = lines.find((candidate) => candidate.split(':')[1]?.split(',').includes(controller));
  return line === undefined
    ? undefined
    : cgroupChain(`${CGROUP_ROOT}/${mount}`, line.split(':').slice(2).join(':').trim());
};

export const numeric = (raw: string | undefined): number | undefined => {
  const value = raw?.trim();
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
};

/** The smallest of the numbers present; `undefined` when none is. */
export const smallest = (values: readonly (number | undefined)[]): number | undefined => {
  const present = values.filter((value): value is number => value !== undefined);
  return present.length === 0 ? undefined : Math.min(...present);
};
