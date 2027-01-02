#!/usr/bin/env bun
// Answer whether the project is healthy: one verdict per row of `docs/ops/health.md`, read from
// git, `gh`, npm and the repo's own scripts, and refuse with `cannot tell` and no data when any
// row's command cannot be read — answering over a row it never read is the silent green it refuses.
//
//   bun run scripts/health.ts [--json]

import { renderThrowable } from '@ultimat3/core';
import { parseScriptArgs } from './lib/args';
import { BENCH_COMMAND, judgeBench } from './lib/health-bench';
import { BOT_ISSUES_COMMAND, judgeBotIssues } from './lib/health-bot-issues';
import { BRANCHES_COMMAND, judgeBranches } from './lib/health-branches';
import { COMPAT_COMMAND, judgeCompat } from './lib/health-compat';
import { DOCS_ORIGIN_COMMAND, judgeDocsOrigin } from './lib/health-docs-origin';
import { FLAKE_HUNT_COMMAND, judgeFlakeHunt } from './lib/health-flake-hunt';
import type { ReleaseEvidence } from './lib/health-in-flight';
import { demoRunToJudge, npmInFlight, tagInFlight } from './lib/health-in-flight';
import {
  narrowAudit,
  narrowChildDoc,
  narrowCiDoc,
  narrowIssues,
  narrowPrs,
  narrowReleaseDue,
  narrowRuns,
  type RunRow,
} from './lib/health-narrow';
import { judgeNextSync, NEXT_SYNC_COMMAND } from './lib/health-next-sync';
import type {
  AlarmsRead,
  DemoShippedRead,
  DependabotRead,
  HealthOverrides,
  HealthReaders,
  LastTagRead,
  MainGreenRead,
  NpmTreeRead,
  StampedTaggedRead,
  TagRunsRead,
} from './lib/health-readers';
import {
  CI_PUSH_ARGS,
  DEPENDABOT_LIMIT,
  defaultReaders,
  TAG_RUN_FIELDS,
} from './lib/health-readers';
import { judgeReleaseExists, RELEASE_EXISTS_COMMAND } from './lib/health-release';
import type { RowId, RowVerdict, Verdict } from './lib/health-rule';
import {
  alarmsVerdict,
  demoShippedVerdict,
  dependabotVerdict,
  lastTagVerdict,
  mainGreenVerdict,
  npmTreeVerdict,
  ROW_IDS,
  stampedTaggedVerdict,
  tagRunsVerdict,
} from './lib/health-rule';
import { judgeSecret, SECRET_COMMAND } from './lib/health-secret';
import { judgeTrust, TRUST_COMMAND } from './lib/health-trust';
import { judgeTutorialsRun, TUTORIALS_RUN_COMMAND } from './lib/health-tutorials';
import type { Finding, ScriptResult } from './lib/log';
import { report } from './lib/log';
import { repoRoot } from './lib/run';

// The readers live in scripts/lib/health-readers.ts; these are re-exported so the checkup's public
// names are still one import away — the script and its tests read them from './health'.
export type {
  AlarmsRead,
  DemoShippedRead,
  DependabotRead,
  HealthOverrides,
  HealthReaders,
  LastTagRead,
  MainGreenRead,
  NpmTreeRead,
  StampedTaggedRead,
  TagRunsRead,
} from './lib/health-readers';
export { CI_ARGS, jsonDocument, TAG_RUN_ARGS, TAG_RUN_FIELDS } from './lib/health-readers';
export type { ReleaseExistsRead } from './lib/health-release';

const SCRIPT = 'health';

/** The one new code: a row's command answered nothing readable, so the whole checkup cannot answer. */
const unreadable = (row: string, command: string, detail: string): Finding => ({
  code: 'X_HEALTH_ROW_UNREADABLE',
  cause: `the ${row} row could not be read: ${command} — ${detail}`,
  fix: 'bun run scripts/health.ts --json',
  at: 'scripts/health.ts',
});

// Exported for the test that pins row 4's command against the awaiting_tag watch command the
// release-due rule emits: the two rows answer from ONE query, and a row's own command string is
// what its refusal quotes, so a reader can always re-run exactly what the row ran.
export const ROW_COMMANDS: Readonly<Record<RowId, string>> = Object.assign(Object.create(null), {
  'main-green':
    'bun run x -- ci --workflow ci.yml --event push --branch main --json; git ls-remote origin refs/heads/main',
  'last-tag-published':
    "git describe --tags --abbrev=0 --match 'v[0-9]*' origin/main; git rev-parse <tag>^{commit}; gh run list --workflow release.yml --limit 1 --json conclusion,headBranch,event,headSha,url",
  'stamped-version-tagged': `bun run scripts/release-due.ts --json; gh ${CI_PUSH_ARGS.join(' ')}`,
  'tag-runs-ended-well': `gh run list --workflow release-tag.yml --limit 5 --json ${TAG_RUN_FIELDS}`,
  'npm-serves-tree': 'bun run scripts/registry-audit.ts --json; git rev-parse HEAD',
  'automation-alarms':
    'gh issue list --state open --label registry-drift --json number,title,state,createdAt,updatedAt,url',
  'dependabot-not-stuck':
    'gh pr list --app dependabot --limit 5 --state open --json number,createdAt,updatedAt,statusCheckRollup',
  'demo-shipped':
    'gh run list --workflow deploy-social-demo.yml --limit 10 --json databaseId,event,status,conclusion,headBranch,displayTitle,url,createdAt',
  'release-exists': RELEASE_EXISTS_COMMAND,
  'tutorials-run': TUTORIALS_RUN_COMMAND,
  'flake-hunt': FLAKE_HUNT_COMMAND,
  bench: BENCH_COMMAND,
  compat: COMPAT_COMMAND,
  'next-sync': NEXT_SYNC_COMMAND,
  'registry-trust': TRUST_COMMAND,
  'private-names-secret': SECRET_COMMAND,
  'docs-site-origin': DOCS_ORIGIN_COMMAND,
  'stale-bot-issues': BOT_ISSUES_COMMAND,
  'stale-branches': BRANCHES_COMMAND,
} satisfies Record<RowId, string>);

type Judgement = RowVerdict | Finding | readonly Finding[];

/**
 * Splits a judge's answer into its refusal findings and its one verdict. The built-in
 * `Array.isArray` guard cannot do it: a `readonly` array is kept in BOTH of its branches, so the
 * verdict branch would still carry `readonly Finding[]`.
 */
const isFindings = (answer: Judgement): answer is readonly Finding[] => Array.isArray(answer);

const judgeMainGreen = (read: MainGreenRead): Judgement => {
  const ci = narrowCiDoc(read.ci);
  if (ci === undefined || read.expectedSha === undefined) {
    return unreadable(
      'main-green',
      ROW_COMMANDS['main-green'],
      'the x ci document or the origin/main sha did not answer',
    );
  }
  if (!ci.ok && !ci.runNotFound && ci.runs.length === 0) {
    return unreadable(
      'main-green',
      ROW_COMMANDS['main-green'],
      'the command refused without naming a missing run',
    );
  }
  return mainGreenVerdict({ ci, expectedSha: read.expectedSha });
};

const judgeLastTag = (read: LastTagRead): Judgement => {
  if (read.runs === undefined || read.tagCommit === undefined) {
    return unreadable(
      'last-tag-published',
      ROW_COMMANDS['last-tag-published'],
      'git could not name the last v* tag on origin/main, or gh printed no JSON document',
    );
  }
  return lastTagVerdict({ tagCommit: read.tagCommit, run: narrowRuns(read.runs)[0] });
};

const judgeStampedTagged = (read: StampedTaggedRead, evidence: ReleaseEvidence): Judgement => {
  const doc = narrowChildDoc(read.releaseDue);
  if (doc === undefined) {
    return unreadable(
      'stamped-version-tagged',
      ROW_COMMANDS['stamped-version-tagged'],
      'release-due printed no JSON document',
    );
  }
  // The child's own refusal IS the answer: its findings pass through verbatim, never re-wrapped.
  if (!doc.ok) {
    return doc.findings.length > 0
      ? doc.findings
      : unreadable(
          'stamped-version-tagged',
          ROW_COMMANDS['stamped-version-tagged'],
          'release-due refused without a readable findings block',
        );
  }
  const data = narrowReleaseDue(doc.data);
  if (data === undefined) {
    return unreadable(
      'stamped-version-tagged',
      ROW_COMMANDS['stamped-version-tagged'],
      'release-due answered with no readable data',
    );
  }
  if (!Array.isArray(read.ciRuns)) {
    return unreadable(
      'stamped-version-tagged',
      ROW_COMMANDS['stamped-version-tagged'],
      'gh printed no list of ci.yml runs, so whether the release is still being judged is unknown',
    );
  }
  return stampedTaggedVerdict({ ...data, inFlight: tagInFlight(evidence, data.stamped) });
};

/**
 * A release-tag.yml run that has not completed — queued on the `release-tag` concurrency group, or
 * still in progress — carries no completion verdict: the row is unverdicted and the run is re-run,
 * never filed as a failure. `status` is the reading, not `conclusion`: a run whose status is not
 * `completed` is one thing whatever it concluded, and its evidence (the run's id, url, title, the
 * commit it ran at and its creation time) is what the filing quotes.
 */
const isPending = (run: RunRow): boolean => run.status !== undefined && run.status !== 'completed';

const judgeTagRuns = (read: TagRunsRead): Judgement => {
  // A document that is not a run list, or whose entries name no readable run, is junk — never an
  // empty list: `healthy` is this row's answer to an empty list, so answering it over a document
  // that said nothing readable is the silent green this file refuses on.
  if (!Array.isArray(read.runs)) {
    return unreadable(
      'tag-runs-ended-well',
      ROW_COMMANDS['tag-runs-ended-well'],
      'gh printed no JSON document, or one that is not a run list',
    );
  }
  const runs = narrowRuns(read.runs);
  if (runs.length < read.runs.length) {
    return unreadable(
      'tag-runs-ended-well',
      ROW_COMMANDS['tag-runs-ended-well'],
      'the run list held an entry with no readable conclusion',
    );
  }
  // The rule judges a completion verdict, so a run that has not completed is handed to it with
  // its conclusion blanked: it cannot be a failure, and the rule reads it as a run still going.
  // Every other run keeps its own conclusion, so a run that DID complete and failed still files.
  const judged = runs.map((run) => (isPending(run) ? { ...run, conclusion: null } : run));
  const verdict = tagRunsVerdict({ runs: judged });
  const pending = judged.find(isPending);
  // A failed run that DID complete still files — the pending one beside it is not its excuse.
  if (pending === undefined || verdict.verdict === 'unhealthy') return verdict;
  // The pending run's own evidence is kept, so the filing can name the run that is waiting.
  return { ...verdict, ...pending };
};

const judgeNpmTree = (
  read: NpmTreeRead,
  evidence: ReleaseEvidence,
  tip: string | undefined,
): Judgement => {
  const audit = narrowAudit(read.audit);
  if (audit === undefined) {
    return unreadable(
      'npm-serves-tree',
      ROW_COMMANDS['npm-serves-tree'],
      'registry-audit printed no JSON document',
    );
  }
  const offTip = read.head !== undefined && tip !== undefined && read.head !== tip;
  return npmTreeVerdict({ audit, inFlight: npmInFlight(audit, evidence), offTip });
};

/**
 * Whether `kept` is all of `page`. An entry nobody could read is one nobody judged, and an error
 * object is no page: narrowed first, both shrank to a shorter or empty list, which reads `healthy`.
 */
const readWhole = (page: unknown, kept: readonly unknown[]): boolean =>
  Array.isArray(page) && kept.length === page.length;

const judgeAlarms = (read: AlarmsRead, nowMs: number): Judgement => {
  const issues = narrowIssues(read.issues);
  if (!readWhole(read.issues, issues)) {
    return unreadable(
      'automation-alarms',
      ROW_COMMANDS['automation-alarms'],
      'gh printed no JSON document, or one that is not a list of readable issues',
    );
  }
  return alarmsVerdict({ issues, nowMs });
};

const judgeDependabot = (read: DependabotRead, nowMs: number): Judgement => {
  const prs = narrowPrs(read.prs);
  if (!readWhole(read.prs, prs)) {
    return unreadable(
      'dependabot-not-stuck',
      ROW_COMMANDS['dependabot-not-stuck'],
      'gh printed no JSON document, or one that is not a list of readable PRs',
    );
  }
  const verdict = dependabotVerdict({ prs, nowMs });
  // A stuck PR on the page is confirmed whatever the page hides: unverdicted never mutes it.
  if (verdict.verdict === 'unhealthy') return verdict;
  // A page as long as its limit may be hiding the older PRs the stuck ask is about: no verdict.
  if (prs.length >= DEPENDABOT_LIMIT) {
    return {
      row: 'dependabot-not-stuck',
      verdict: 'unverdicted',
      reason: `the page came back full (${DEPENDABOT_LIMIT}): raise --limit and re-run — nothing files off a truncated page`,
      prs,
    };
  }
  return verdict;
};

const judgeDemoShipped = (read: DemoShippedRead, mainGreen: Verdict): Judgement => {
  if (read.runs === undefined) {
    return unreadable('demo-shipped', ROW_COMMANDS['demo-shipped'], 'gh printed no JSON document');
  }
  return demoShippedVerdict({ run: demoRunToJudge(narrowRuns(read.runs)) }, mainGreen);
};

/**
 * The whole checkup at `root`: every row read in the brief's order, one subprocess at a time, each
 * judge over what its reader answered. A throw — `Bun.spawn` throws on a missing binary — or an
 * unreadable answer refuses the whole result with findings and no `data`; otherwise every verdict
 * rides in `data.rows`, and `data.healthy` is true only when every row reads `healthy`.
 */
export const healthAt = async (
  root: string,
  overrides: HealthOverrides = {},
): Promise<ScriptResult> => {
  const readers: HealthReaders = { ...defaultReaders(root), ...overrides };
  const nowMs = Date.now();
  const judged = new Map<RowId, RowVerdict>();
  const refusals: Finding[] = [];

  const judge = async <T>(
    row: RowId,
    read: () => Promise<T>,
    toVerdict: (read: T) => Judgement,
  ): Promise<void> => {
    try {
      const answer = toVerdict(await read());
      if (isFindings(answer)) refusals.push(...answer);
      else if ('row' in answer) judged.set(row, answer);
      else refusals.push(answer);
    } catch (cause) {
      refusals.push(unreadable(row, ROW_COMMANDS[row], renderThrowable(cause)));
    }
  };

  const green = (): Verdict => judged.get('main-green')?.verdict ?? 'unverdicted';
  await judge('main-green', readers['main-green'], judgeMainGreen);
  await judge('last-tag-published', readers['last-tag-published'], judgeLastTag);
  // Before the two rows a release still on its way would turn red.
  await judge('tag-runs-ended-well', readers['tag-runs-ended-well'], judgeTagRuns);
  let evidence: ReleaseEvidence = {
    ciRuns: [],
    tagRuns: judged.get('tag-runs-ended-well'),
    lastTag: judged.get('last-tag-published'),
    nowMs,
  };
  await judge('stamped-version-tagged', readers['stamped-version-tagged'], (read) => {
    evidence = { ...evidence, ciRuns: narrowRuns(read.ciRuns) };
    return judgeStampedTagged(read, evidence);
  });
  await judge('npm-serves-tree', readers['npm-serves-tree'], (read) =>
    judgeNpmTree(read, evidence, judged.get('main-green')?.expectedSha),
  );
  await judge('automation-alarms', readers['automation-alarms'], (read) =>
    judgeAlarms(read, nowMs),
  );
  await judge('dependabot-not-stuck', readers['dependabot-not-stuck'], (read) =>
    judgeDependabot(read, nowMs),
  );
  await judge('demo-shipped', readers['demo-shipped'], (read) => judgeDemoShipped(read, green()));
  await judge('release-exists', readers['release-exists'], judgeReleaseExists);
  await judge('tutorials-run', readers['tutorials-run'], (read) => judgeTutorialsRun(read, nowMs));
  await judge('flake-hunt', readers['flake-hunt'], (read) => judgeFlakeHunt(read, nowMs));
  await judge('bench', readers.bench, (read) => judgeBench(read, nowMs));
  await judge('compat', readers.compat, (read) => judgeCompat(read, nowMs));
  await judge('next-sync', readers['next-sync'], (read) => judgeNextSync(read, nowMs));
  await judge('registry-trust', readers['registry-trust'], judgeTrust);
  await judge('private-names-secret', readers['private-names-secret'], judgeSecret);
  await judge('docs-site-origin', readers['docs-site-origin'], (read) =>
    judgeDocsOrigin(read, nowMs),
  );
  await judge('stale-bot-issues', readers['stale-bot-issues'], judgeBotIssues);
  await judge('stale-branches', readers['stale-branches'], (read) => judgeBranches(read, nowMs));

  if (refusals.length > 0) {
    return { ok: false, script: SCRIPT, summary: 'cannot tell', findings: refusals };
  }
  const rows = ROW_IDS.map((row) => judged.get(row)).filter((row) => row !== undefined);
  const count = (verdict: Verdict): number => rows.filter((row) => row.verdict === verdict).length;
  return {
    ok: true,
    script: SCRIPT,
    summary: `${count('healthy')} healthy, ${count('unhealthy')} unhealthy, ${count('unverdicted')} unverdicted of ${ROW_IDS.length} rows`,
    lines: rows.map((row) => `  ${row.row.padEnd(22)} ${row.verdict.padEnd(11)} ${row.reason}`),
    data: { healthy: rows.every((row) => row.verdict === 'healthy'), rows },
  };
};

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  report(await healthAt(repoRoot()), args.json);
}
