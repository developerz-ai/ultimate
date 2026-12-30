// What a health row must not call a failure: a release between its merge and npm, a skipped demo
// deploy whose commit an earlier run shipped, a checkout older than npm. Pure, over the rows and
// documents already read.

import type { AuditDoc, RunRow } from './health-narrow';
import type { RowVerdict } from './health-rule';
import { compareReleaseVersions } from './release-preflight';

/** The rows that say whether something is still running that would finish the release. */
export interface ReleaseEvidence {
  readonly mainGreen: RowVerdict | undefined;
  readonly tagRuns: RowVerdict | undefined;
  readonly lastTag: RowVerdict | undefined;
}

/** A row whose newest run has not ended: `conclusion` is null there and nowhere else. */
const going = (row: RowVerdict | undefined): boolean =>
  row?.verdict === 'unverdicted' && row.conclusion === null;

/**
 * Why a version that is stamped has no tag yet, or undefined when nothing runs that would make one.
 * A release commit is tagged when its own ci.yml run is green, minutes after the merge.
 */
export const tagInFlight = ({ mainGreen, tagRuns }: ReleaseEvidence): string | undefined => {
  if (going(mainGreen))
    return "ci.yml is still judging main's tip, and a release is tagged after it";
  if (going(tagRuns)) return 'release-tag.yml is still cutting it';
  return undefined;
};

/** Every code once, with how often: 32 packages behind are one fact, not 32 words. */
export const codeCounts = (codes: readonly string[]): string => {
  const counts = new Map<string, number>();
  for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1);
  return [...counts]
    .map(([code, count]) => (count === 1 ? code : `${code} ×${String(count)}`))
    .join(', ');
};

/**
 * Why npm lacks the stamped version for now, or undefined when it should have it. Only where
 * `behind` is all the audit found: a package npm never had, or one no workflow published, is no
 * matter of waiting.
 */
export function npmInFlight(audit: AuditDoc, evidence: ReleaseEvidence): string | undefined {
  const lacking = audit.states.filter((state) => state.kind !== 'ok');
  const waiting =
    lacking.length > 0 &&
    lacking.every((state) => state.kind === 'behind') &&
    audit.findings.every((code) => code === 'X_REGISTRY_VERSION_BEHIND');
  if (!waiting) return undefined;
  if (lacking.every((state) => state.tagged === true)) {
    return going(evidence.lastTag) ? 'release.yml is still publishing it' : undefined;
  }
  return tagInFlight(evidence);
}

/** npm's `latest` when it is a newer release than this checkout stamps: `git pull` answers that. */
export const newerOnNpm = (audit: AuditDoc): string | undefined =>
  audit.states.find(
    ({ latest, version }) =>
      latest !== undefined &&
      latest !== 'none' &&
      version !== undefined &&
      !version.includes('-') &&
      compareReleaseVersions(latest, version) > 0,
  )?.latest;

/**
 * The demo deploy to judge. Every completed ci.yml run on main starts one, and the weekly scheduled
 * run's skips every job: passed over when an earlier run shipped the same commit (`displayTitle` is
 * the workflow's name and the commit). A skip whose commit nothing shipped is judged as before.
 */
export const demoRunToJudge = (runs: readonly RunRow[]): RunRow | undefined =>
  runs.find(
    (run) =>
      run.conclusion !== 'skipped' ||
      run.title === undefined ||
      !runs.some((other) => other.title === run.title && other.conclusion === 'success'),
  );
