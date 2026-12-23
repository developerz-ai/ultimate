// What a `bun.lock` resolves a package to, read for the advisory floors, and the one command that
// floors a package from outside the range its dependent declares. A leaf with no `@ultimat3/*`
// import: `scripts/advisory-floors.ts` audits this repository's own lockfile through it too.

// why: Bun exposes no path-join primitive; Bun.file takes one already joined.
import { join } from 'node:path';
import { quoteArg } from './shell-quote';

/** `bun.lock`'s `packages` block: a `parent/name` path to its resolved entry. */
export type LockPackages = Readonly<Record<string, unknown>>;

/** A registry release: what `Bun.semver.order` can compare. */
const RELEASE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?$/;

/** One package name of a lock path: `@scope/name` is one segment, not two. */
const SEGMENT = /@[^/]+\/[^/]+|[^/]+/g;

export async function lockPackages(root: string): Promise<LockPackages | undefined> {
  const file = Bun.file(join(root, 'bun.lock'));
  if (!(await file.exists())) return undefined;
  try {
    const parsed: unknown = Bun.JSONC.parse(await file.text());
    const packages =
      typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'packages') : undefined;
    return typeof packages === 'object' && packages !== null
      ? (packages as Record<string, unknown>)
      : undefined;
  } catch {
    // Not swallowed: an unparsable lockfile is `bun install`'s to refuse, loudly, on the next run.
    return undefined;
  }
}

/** What the entry at `key` resolves `name` to; `undefined` when the key holds another package. */
function headAt(packages: LockPackages, key: string, name: string): string | undefined {
  const entry = Object.hasOwn(packages, key) ? packages[key] : undefined;
  const head: unknown = Array.isArray(entry) ? entry[0] : undefined;
  return typeof head === 'string' && head.startsWith(`${name}@`)
    ? head.slice(name.length + 1)
    : undefined;
}

const copiesOf = (packages: LockPackages, name: string): string[] =>
  Object.keys(packages).filter(
    (key) =>
      (key === name || key.endsWith(`/${name}`)) && headAt(packages, key, name) !== undefined,
  );

/**
 * A git, tarball or `file:` head is no release on npm's line, so no advisory range reads it:
 * skipped rather than ordered, because `Bun.semver.order` throws on it and would take every other
 * `x doctor` check down with it.
 */
const releases = (heads: readonly (string | undefined)[]): readonly string[] => [
  ...new Set(heads.flatMap((head) => (head !== undefined && RELEASE.test(head) ? [head] : []))),
];

/** Every release the lockfile resolves for `name`, nested `parent/name` copies included. */
export const resolvedVersions = (packages: LockPackages, name: string): readonly string[] =>
  releases(copiesOf(packages, name).map((key) => headAt(packages, key, name)));

/** The copy of `name` the package at `path` loads: its own nested one, else its nearest parent's. */
function nearest(packages: LockPackages, path: string, name: string): string | undefined {
  const segments = path.match(SEGMENT) ?? [];
  for (let depth = segments.length; depth >= 0; depth -= 1) {
    const head = headAt(packages, [...segments.slice(0, depth), name].join('/'), name);
    if (head !== undefined) return head;
  }
  return undefined;
}

/** The releases of `name` that `dependent` loads: another package's own copy is never read. */
export const resolvedUnder = (
  packages: LockPackages,
  dependent: string,
  name: string,
): readonly string[] =>
  releases(copiesOf(packages, dependent).map((key) => nearest(packages, key, name)));

/** `name`, held to `to` by an `overrides` entry: under `under` alone, or everywhere without it. */
export interface PackageOverride {
  readonly name: string;
  readonly under?: string;
  readonly to: string;
}

/**
 * The command that writes `overrides` into the root manifest and re-resolves. Only an override
 * crosses the range a dependent declares: `bun update` stays inside it and exits 0 with nothing
 * changed. Scoped to the dependent, so an app's own use of the package keeps its own version.
 */
export const overrideCommand = (overrides: readonly PackageOverride[]): string =>
  `${quoteArg([
    'bun',
    'pm',
    'pkg',
    'set',
    ...overrides.map(({ name, under, to }) =>
      under === undefined ? `overrides[${name}]=${to}` : `overrides[${under}][${name}]=${to}`,
    ),
  ])} && bun install`;
