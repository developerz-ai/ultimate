// What a rehearsal says: the coded findings of one app and its human lines, pure. A finding is only
// ever something NEW — what was red before the hop is named once and fails nothing.

import { LOCAL_CLI_BIN } from '../../packages/cli/src/local-cli';
import { renderFixShellArg } from '../../packages/core/src/error-render';
import { formatBytes } from '../../packages/core/src/format-bytes';
import type { Finding } from './log';
import type { AppReport } from './rehearsal-app';

/** Lines of one failure worth printing: the first error is usually the cause of the rest. */
const SHOWN = 8;
const LINE_MAX = 300;

const short = (line: string): string =>
  line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}…` : line;

const first = (lines: readonly string[], shown: number = SHOWN): string =>
  [
    ...lines.slice(0, shown).map(short),
    ...(lines.length > shown ? [`(${String(lines.length - shown)} more)`] : []),
  ].join(' | ');

const rerun = (app: string): string =>
  `bun run scripts/release-rehearsal.ts --app ${renderFixShellArg(app, '<dir>')} --keep --json`;

/** The step alone, as the clone answers it: the installed CLI's gate, or the repository's script. */
const stepCommand = (report: AppReport, name: string): string =>
  report.gated
    ? `bun ${LOCAL_CLI_BIN.replaceAll('\\', '/')} verify --only ${renderFixShellArg(name, '<step>')} --json`
    : `bun run ${renderFixShellArg(name, '<script>')}`;

const WAS = {
  green: 'was green before the hop and is red after it',
  red: 'was already red and now says something new',
  absent: 'is red, and the release the app runs today has no such step',
} as const;

export function appFindings(report: AppReport): readonly Finding[] {
  const { app, hop } = report;
  if (report.unbuilt !== null) {
    return [{ ...report.unbuilt, at: app }];
  }
  if (hop !== null && !hop.ok) {
    return [
      {
        code: 'X_REHEARSAL_HOP_FAILED',
        cause: `x upgrade did not land in ${app}: ${first(hop.why)}`,
        fix: `${rerun(app)}   # then, in data.apps[0].root: git diff --cached`,
        at: app,
      },
    ];
  }
  return report.red.map((step) => ({
    code: 'X_REHEARSAL_REGRESSED',
    cause: `${step.name} ${WAS[step.was]} in ${app}: ${first(step.lines)}`,
    fix: `${rerun(app)}   # then, in data.apps[0].root: ${stepCommand(report, step.name)}`,
    at: app,
  }));
}

const listed = (label: string, names: readonly string[]): readonly string[] =>
  names.length === 0 ? [] : [`    ${label}: ${names.join(', ')}`];

const bytesOf = (value: number | null): string =>
  value === null ? 'unmeasured' : formatBytes(value);

export function appLines(report: AppReport): readonly string[] {
  const { hop } = report;
  const green = appFindings(report).length === 0;
  const span = hop === null ? 'no hop' : `${hop.from ?? '?'} → ${hop.to ?? '?'}`;
  const took = `${String(Math.round(report.ms / 1000))}s`;
  const lines = [
    `${green ? '✓' : '✗'} ${report.app} at ${report.commit.slice(0, 9)}: ${span} (${took})`,
  ];
  for (const codemod of hop?.codemods ?? []) {
    if (codemod.changed.length + codemod.skipped.length === 0) continue;
    lines.push(
      `    codemod ${codemod.id}: ${codemod.changed.join(', ') || 'no file'}${codemod.skipped.length === 0 ? '' : `; left ${codemod.skipped.map((one) => `${one.path} (${one.reason})`).join(', ')}`}`,
    );
  }
  const wrote = report.wrote.map(
    (file) => `${file.path} +${String(file.added)} -${String(file.removed)}`,
  );
  lines.push(...listed(`wrote ${String(wrote.length)} file(s)`, wrote));
  for (const step of hop?.owed ?? []) lines.push(`    left to a hand: ${step.path}: ${step.why}`);
  lines.push(
    ...listed('checked, before and after', report.checked),
    ...report.redBefore.map(
      (step) => `    red before the hop: ${step.name}: ${first(step.lines, 1)}`,
    ),
    ...listed('red and unchanged', report.stillRed),
    ...listed('went green', report.fixed),
    ...listed('red once, then green (not counted)', report.unstable),
  );
  for (const row of report.bytes) {
    lines.push(
      `    ${row.path}: ${bytesOf(row.before)} → ${bytesOf(row.after)} of ${row.budget} budgeted`,
    );
  }
  for (const line of report.doctor.appeared) lines.push(`    x doctor, new: ${short(line)}`);
  for (const line of report.doctor.gone) lines.push(`    x doctor, gone: ${short(line)}`);
  if (report.root !== null) lines.push(`    kept at ${report.root}`);
  return lines;
}
