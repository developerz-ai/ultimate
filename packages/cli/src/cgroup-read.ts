// Reading this process's cgroup files, both versions: which line of `/proc/self/cgroup` names the
// hierarchy, where `/proc/self/mountinfo` says that hierarchy is mounted, and every directory from
// the mount down to it. Shared by `memory-limit.ts` and `cpu-limit.ts`: one ancestry walk.

// why: Bun ships no synchronous file read, and `/proc` and `/sys` must be read at their real size.
import { readFileSync } from 'node:fs';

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

/** Every dir from `mount` down to `path`, the mount itself first. */
export const cgroupChain = (mount: string, path: string): string[] => {
  const dirs = [mount];
  for (const part of path.split('/').filter(Boolean)) dirs.push(`${dirs.at(-1)}/${part}`);
  return dirs;
};

interface CgroupMount {
  /** The hierarchy path mounted here: `/` on a host, the process's own cgroup in some containers. */
  readonly root: string;
  readonly point: string;
  readonly fstype: string;
  readonly options: readonly string[];
}

/** mountinfo escapes space, tab, newline and backslash as `\ooo`. */
const unescapeField = (field: string): string =>
  field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );

/** `id parent maj:min root point opts [optional…] - fstype source super-opts`, cgroup mounts only. */
const cgroupMounts = (read: ReadFile): readonly CgroupMount[] =>
  (read('/proc/self/mountinfo') ?? '').split('\n').flatMap((line) => {
    const [head, tail] = line.split(' - ');
    const fields = head?.split(' ') ?? [];
    const [fstype, , superOptions] = tail?.split(' ') ?? [];
    const [root, point] = [fields[3], fields[4]];
    if (root === undefined || point === undefined || fstype === undefined) return [];
    if (fstype !== 'cgroup' && fstype !== 'cgroup2') return [];
    return [
      {
        root: unescapeField(root),
        point: unescapeField(point),
        fstype,
        options: (superOptions ?? '').split(','),
      },
    ];
  });

/** Whether `mount`'s root covers `path`: the process's cgroup is at or under what it mounts. */
const covers = (mount: CgroupMount, path: string): boolean =>
  mount.root === '/' || path === mount.root || path.startsWith(`${mount.root}/`);

/**
 * The directories from the mount down to `path`, the mount first: a container's limit sits on it.
 * Of the hierarchy's mounts that cover `path`, the WIDEST (shortest root) is walked, so every
 * ancestor it can see — where a tighter cap may sit — stays in the chain; a bind of an unrelated
 * subtree is skipped, and the part the root covers is not repeated. With no mount covering `path`,
 * the first mount alone, as a container's namespaced view shows it.
 */
const chainUnder = (mounts: readonly CgroupMount[], path: string): string[] | undefined => {
  const covering = mounts
    .filter((mount) => covers(mount, path))
    .sort((a, b) => a.root.length - b.root.length)[0];
  if (covering === undefined) return mounts[0] === undefined ? undefined : [mounts[0].point];
  const root = covering.root === '/' ? '' : covering.root;
  return cgroupChain(covering.point, path.slice(root.length));
};

/** v2's one line (`0::/a/b`): its chain under the cgroup2 mounts, or nothing without one. */
export const v2Chain = (lines: readonly string[], read: ReadFile): string[] | undefined => {
  const line = lines.find((candidate) => candidate.startsWith('0::'));
  if (line === undefined) return undefined;
  return chainUnder(
    cgroupMounts(read).filter((candidate) => candidate.fstype === 'cgroup2'),
    line.slice(3).trim(),
  );
};

/**
 * v1: the chain of the line whose controller list names `controller`, under the mount whose super
 * options name it — `cpu,cpuacct` is one mount, at whatever path the host gave it.
 */
export const v1Chain = (
  lines: readonly string[],
  controller: string,
  read: ReadFile,
): string[] | undefined => {
  const line = lines.find((candidate) => candidate.split(':')[1]?.split(',').includes(controller));
  if (line === undefined) return undefined;
  return chainUnder(
    cgroupMounts(read).filter(
      (candidate) => candidate.fstype === 'cgroup' && candidate.options.includes(controller),
    ),
    line.split(':').slice(2).join(':').trim(),
  );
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
