// The npm dist-tag that names a version (wiki/Stability.md): the latest major is `latest`, a
// prerelease is `next`, and a tree on an older major is `maint-<major>`, so no reader of this answer
// ever points `latest` back at one. Nothing PUBLISHES an older major: `distTagFor` refuses it, and
// it is the last check on a tag cut by hand. Pure; `scripts/dist-tag.ts` reads the registry,
// `registry-audit.ts` audits the tag.

import type { Finding } from './log';
import { compareReleaseVersions, ONLY_LATEST_MAJOR } from './release-preflight';

export const maintTag = (major: number): string => `maint-${major}`;

const majorOf = (version: string): number => Number.parseInt(version.split('.')[0] ?? '', 10);

const olderMajor = (version: string, latest: string | undefined): latest is string =>
  latest !== undefined && latest !== 'none' && majorOf(version) < majorOf(latest);

/**
 * The tag that must point at `version` once it is on npm, given what `latest` points at now. The
 * daily audit of a tree on an older major reads it: answered `latest` there, its fix line would be
 * `npm dist-tag add … latest` and hand every `npm install` the older major.
 */
export function servingTag(version: string, latest: string | undefined): string {
  if (version.includes('-')) return 'next';
  return olderMajor(version, latest) ? maintTag(majorOf(version)) : 'latest';
}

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
  const tag = servingTag(version, latest);
  if (tag !== 'latest' || latest === undefined || compareReleaseVersions(version, latest) >= 0) {
    return { tag };
  }
  return refused(
    `${version} is older than ${latest}, which npm's latest already names in the same major, so publishing it would move latest backwards`,
    `bun run scripts/release.ts --bump patch --dry-run --json   # on the branch at ${latest}: a patch to the current major is cut from its newest minor (wiki/Stability.md)`,
  );
}
