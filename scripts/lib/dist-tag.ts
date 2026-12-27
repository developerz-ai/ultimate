// The npm dist-tag that names a version (wiki/Stability.md): a release is `latest`, a prerelease is
// `next`, and an older major has none. Nothing publishes one: `distTagFor` refuses it, and it is the
// last check on a tag cut by hand. Pure; `scripts/dist-tag.ts` reads the registry,
// `registry-audit.ts` audits the tag.

import type { Finding } from './log';
import { compareReleaseVersions, ONLY_LATEST_MAJOR } from './release-preflight';

const majorOf = (version: string): number => Number.parseInt(version.split('.')[0] ?? '', 10);

/** Whether npm's `latest` names a newer major: such a checkout is not released from, or audited. */
export const olderMajor = (version: string, latest: string | undefined): latest is string =>
  latest !== undefined && latest !== 'none' && majorOf(version) < majorOf(latest);

/** The tag that must point at `version` once it is on npm. */
export const servingTag = (version: string): 'latest' | 'next' =>
  version.includes('-') ? 'next' : 'latest';

const refused = (cause: string, fix: string): { readonly finding: Finding } => ({
  finding: { code: 'X_RELEASE_VERSION_INVALID', cause, fix, at: '.github/workflows/release.yml' },
});

/**
 * The publish's tag, or the refusal: any version of an older major, a prerelease included, and an
 * older release of the latest one. `npm publish` with no `--tag` moves `latest` to whatever it
 * publishes, so neither has a tag to take.
 */
export function distTagFor(
  version: string,
  latest: string | undefined,
): { readonly tag: string } | { readonly finding: Finding } {
  if (olderMajor(version, latest)) {
    return refused(
      `${version} is of an older major than ${latest}, which npm's latest names: ${ONLY_LATEST_MAJOR}`,
      'git switch main && bun run scripts/release.ts --bump patch --dry-run --json   # the release that carries the fix',
    );
  }
  const tag = servingTag(version);
  if (tag !== 'latest' || latest === undefined || compareReleaseVersions(version, latest) >= 0) {
    return { tag };
  }
  return refused(
    `${version} is older than ${latest}, which npm's latest already names in the same major, so publishing it would move latest backwards`,
    `bun run scripts/release.ts --bump patch --dry-run --json   # on the branch at ${latest}: a patch to the current major is cut from its newest minor (wiki/Stability.md)`,
  );
}
