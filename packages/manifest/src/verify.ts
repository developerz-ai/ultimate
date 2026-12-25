// The contract gate `x verify` runs: a breaking change is allowed, but only with a major
// version bump. This is the enforcement half of `diff.ts` — the diff classifies, this decides.
//
// Enforced, not documented: a convention that isn't a build error doesn't exist.

import type { ManifestDiff } from './diff';
import { diffManifest } from './diff';
import { UNSAID } from './diff-answer';
import { ManifestBreakingError } from './errors';
import type { Manifest } from './schema';

export interface VerifyContractInput {
  /** The manifest currently committed — the published contract. */
  readonly before: Manifest;
  /** The manifest just built from code. */
  readonly after: Manifest;
}

export interface VerifyContractResult {
  readonly diff: ManifestDiff;
  readonly majorBumped: boolean;
  readonly ok: boolean;
}

/**
 * Classify, then gate. Throws `X_MANIFEST_BREAKING` when the contract broke and the major
 * version did not move; returns the diff otherwise so the caller can print it.
 */
export function verifyContract(input: VerifyContractInput): VerifyContractResult {
  const diff = diffManifest(input.before, input.after);
  const from = majorOf(input.before.app.version);
  const to = majorOf(input.after.app.version);
  // Fail-closed: an unparseable version on EITHER side counts as "not bumped", so a
  // malformed version string can never wave a breaking change through.
  const majorBumped = from >= 0 && to >= 0 && to > from;
  const ok = !diff.hasBreaking || majorBumped;

  if (!ok) {
    const names = [input.before, input.after].flatMap(declaredNames);
    throw new ManifestBreakingError({
      changes: diff.breaking.map(({ path, detail }) => ({
        of: ownerOf(path, names),
        path,
        detail,
        unsaid: detail === UNSAID,
      })),
      from: input.before.app.version,
      to: input.after.app.version,
    });
  }
  return { diff, majorBumped, ok };
}

/** Every operation, job and entity by the path its changes start with. */
const declaredNames = (manifest: Manifest): readonly string[] =>
  (['actions', 'queries', 'channels', 'jobs', 'tasks', 'entities'] as const).flatMap((section) =>
    (manifest[section] ?? []).map(({ name }) => `${section}.${name}`),
  );

/** What a change is of: the longest name its path starts with, since a job's may hold a dot. */
function ownerOf(path: string, names: readonly string[]): string {
  const own = names.filter((name) => path === name || path.startsWith(`${name}.`));
  const longest = own.reduce((one, other) => (other.length > one.length ? other : one), '');
  return longest === '' ? path.split('.').slice(0, 2).join('.') : longest;
}

/** Major component of a semver string, or -1 when it cannot be parsed. */
function majorOf(version: string): number {
  const match = /^(\d+)\./.exec(version.trim());
  if (match === null) return -1;
  return Number.parseInt(match[1] ?? '', 10);
}
