// A `release/<major>.x` branch is an older major's line, and fixes ship on the latest major only
// (SECURITY.md). A bump run there anyway is held to a patch of that major, the one release
// `dist-tag.ts` keeps off npm's `latest`. Pure: `scripts/release.ts` asks before a manifest moves,
// and release-tag.yml holds the same rule before a tag exists.

import type { Finding } from './log';

const MAINTENANCE_BRANCH = /^release\/([0-9]+)\.x$/;

/** The major a `release/<major>.x` branch is the line of; undefined for every other branch name. */
export const maintenanceMajor = (branch: string | undefined): number | undefined => {
  const match = branch === undefined ? null : MAINTENANCE_BRANCH.exec(branch);
  return match === null ? undefined : Number.parseInt(match[1] ?? '', 10);
};

/**
 * The line a bump belongs to: the checked-out branch when it is one, else the branch its upstream
 * tracks (`origin/release/30.x` for a `chore/release-30.9.1` cut from it), else none.
 */
export const laneOf = (
  branch: string | undefined,
  upstream: string | undefined,
): string | undefined => {
  if (maintenanceMajor(branch) !== undefined) return branch;
  const tracked = upstream?.replace(/^[^/]+\//, '');
  return maintenanceMajor(tracked) === undefined ? undefined : tracked;
};

const lineOf = (version: string): string => version.split('.').slice(0, 2).join('.');

/**
 * On `release/<N>.x`, the version must be a patch of the tree's own `N.Y` line. A minor there is a
 * feature release of an unsupported line, a major there would take npm's `latest` from an older
 * major's history, and a tree at another major means the branch carries the wrong history: all
 * three refused. `undefined` or any other branch is no such line, so a bump on main is untouched.
 */
export function laneFindings(input: {
  readonly branch: string | undefined;
  readonly current: string;
  readonly version: string;
}): readonly Finding[] {
  const major = maintenanceMajor(input.branch);
  if (major === undefined) return [];
  const line = `${major}.`;
  const patch =
    input.current.startsWith(line) &&
    input.version.startsWith(line) &&
    lineOf(input.version) === lineOf(input.current);
  if (patch) return [];
  return [
    {
      code: 'X_RELEASE_LANE_PATCH_ONLY',
      cause: `${input.branch} is the line of an older major, ${major}.x, and ${input.current} -> ${input.version} is not a patch of it: everything else ships on the latest major only (SECURITY.md)`,
      fix: 'git switch main && bun run scripts/release.ts --bump patch --dry-run --json   # a fix, a minor and a major are all cut there',
      at: 'scripts/release.ts',
    },
  ];
}
