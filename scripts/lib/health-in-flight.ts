// What a health row must not call a failure: a release between its merge and npm, a skipped demo
// deploy whose commit an earlier run shipped, a checkout older than npm. Pure, over the rows and
// documents already read.

import type { AuditDoc, RunRow } from './health-narrow';
import type { RowVerdict } from './health-rule';
import { compareReleaseVersions } from './release-preflight';
import { openReleaseBump } from './release-subject';

/** What says whether something is still running that would finish the release. */
export interface ReleaseEvidence {
  /** ci.yml's newest push runs on `main`, titled by the subject of the commit each one judges. */
  readonly ciRuns: readonly RunRow[];
  readonly tagRuns: RowVerdict | undefined;
  readonly lastTag: RowVerdict | undefined;
  /** When these were read. */
  readonly nowMs: number;
}

/**
 * release-tag.yml is created 1 to 3 s after ci.yml ends (16 releases), and the two lists are read one
 * after the other, the tag runs first. A release whose ci.yml ended in between is in neither.
 */
const HANDOFF_MS = 5 * 60_000;

/** A row whose newest run has not ended: `conclusion` is null there and nowhere else. */
const going = (row: RowVerdict | undefined): boolean =>
  row?.verdict === 'unverdicted' && row.conclusion === null;

/**
 * Why `version`, which is stamped, has no tag yet, or undefined when nothing runs that would make one.
 * Only its release commit's own ci.yml run brings the tag: after a cut that failed, the run of a later
 * push brings none, nor does a re-run of an older release, and read as one it kept the untagged release
 * unsaid. A release-tag.yml run of any other commit ends within seconds, so one still going is its own.
 */
export const tagInFlight = (
  { ciRuns, tagRuns, nowMs }: ReleaseEvidence,
  version: string | undefined,
): string | undefined => {
  const isRelease = (run: RunRow): boolean =>
    version !== undefined && openReleaseBump([run.title ?? ''], version).open;
  if (ciRuns.some((run) => run.conclusion === null && isRelease(run)))
    return 'ci.yml is still judging the release commit, and it is tagged after that';
  const handedOn = ciRuns.some(
    (run) =>
      run.conclusion === 'success' &&
      isRelease(run) &&
      nowMs - Date.parse(run.updatedAt ?? '') < HANDOFF_MS,
  );
  if (handedOn)
    return 'ci.yml has just passed the release commit, and release-tag.yml starts on that';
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
  const version = lacking[0]?.version;
  if (lacking.every((state) => state.tagged === true)) {
    // The run of a newer tag publishes that one alone: a checkout may stamp an older release.
    const { lastTag } = evidence;
    return going(lastTag) && lastTag?.headBranch === `v${version ?? ''}`
      ? 'release.yml is still publishing it'
      : undefined;
  }
  return tagInFlight(evidence, version);
}

/**
 * npm's `latest` when it is a newer release than this checkout stamps, for every package alike: `git
 * pull` answers that. Two versions of one set is a split no pull mends, and neither is anything else
 * the audit found: a version published by hand is so from every checkout.
 */
export const newerOnNpm = ({ findings, states }: AuditDoc): string | undefined => {
  const [first] = states;
  const latest = first?.latest;
  return latest !== undefined &&
    latest !== 'none' &&
    findings.every((code) => code === 'X_REGISTRY_LATEST_DRIFT') &&
    states.every(
      ({ latest: served, version }) =>
        served === latest &&
        version !== undefined &&
        !version.includes('-') &&
        compareReleaseVersions(latest, version) > 0,
    )
    ? latest
    : undefined;
};

/**
 * The demo deploy to judge. Every completed ci.yml run on main starts one, and the weekly scheduled
 * run's skips every job: passed over when the run of its push shipped the same commit (`displayTitle`
 * is the workflow's name and the commit). A skip whose commit no push shipped is judged as before.
 */
export const demoRunToJudge = (runs: readonly RunRow[]): RunRow | undefined =>
  runs.find(
    (run) =>
      run.conclusion !== 'skipped' ||
      run.title === undefined ||
      !runs.some(
        (other) =>
          other.title === run.title &&
          other.conclusion === 'success' &&
          other.event === 'workflow_run',
      ),
  );
