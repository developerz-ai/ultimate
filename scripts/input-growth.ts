#!/usr/bin/env bun
// Enforce, as a build error, that no framework function reading a stranger's text takes more than
// linear time. A 64 KB upload held a server for 22 seconds through a regex every review had read:
// a backtracking match is quick on every input its author thought of.
//
// So nobody thinks of the input. Each row of `scripts/lib/input-growth-rows-*.ts` names a reader,
// the longest text it is ever handed and how to call it; the shapes come from the reader's own
// regexes and literals (`input-growth-shapes.ts`), every line terminator among them, and each is
// timed at two sizes 16 apart. A cost 16 times higher is linear; past 32 times is a finding.
//
// The clock is this thread's CPU time and the verdict a ratio, so a busy runner changes neither;
// only a shape that looks slow is read again, five times, and the least of them counts.
//
// The table is complete by rule, not by memory: an exported `parse…`/`decode…`/`sniff…` that takes
// text, or a module that reads a request and runs a regex with an unbounded repeat, is in a row or
// in `input-growth-own-text.ts` with whose text it is (`input-growth-listed.ts`).
//
// What it cannot see: a reader named for something else in a module that touches no request, and a
// cost spread over many small chunks of one stream.
//
//   bun run input-growth  ·  bun run scripts/input-growth.ts [--only <words>] [--json]

import { quoteArg } from '../packages/cli/src/shell-quote';
import { renderFixShellArg } from '../packages/core/src/error-render';
import { flagString, parseScriptArgs } from './lib/args';
import type { CorpusFile } from './lib/corpus';
import { corpus } from './lib/corpus';
import { listed, type Reader, readersIn } from './lib/input-growth-listed';
import { type Growth, measureGrowth, SPAN, threadCpu } from './lib/input-growth-measure';
import { OWN_TEXT, OWN_TEXT_FILE } from './lib/input-growth-own-text';
import { type RegexSite, regexSites } from './lib/input-growth-regex';
import type { InputRow } from './lib/input-growth-row';
import { CONTENT_ROWS } from './lib/input-growth-rows-content';
import { STORED_ROWS } from './lib/input-growth-rows-stored';
import { WEB_ROWS } from './lib/input-growth-rows-web';
import { WIRE_ROWS } from './lib/input-growth-rows-wire';
import { alphabetOf, shapesFor } from './lib/input-growth-shapes';
import type { Finding, ScriptResult } from './lib/log';
import { report } from './lib/log';
import { repoRoot } from './lib/run';
import { ScriptError } from './lib/script-error';
import { lineOf } from './lib/source-scan';

const SCRIPT = 'input-growth';
const ROWS = 'scripts/lib/input-growth-rows-*.ts';

export const INPUT_ROWS: readonly InputRow[] = [
  ...WEB_ROWS,
  ...CONTENT_ROWS,
  ...WIRE_ROWS,
  ...STORED_ROWS,
];

const pathOf = (read: string): string => read.split('#')[0] ?? read;
const only = (row: InputRow): string =>
  `bun run scripts/input-growth.ts --only ${quoteArg(row.name)}`;

/** A regex of the reader's that is, on its own, a good part of the cost: the line to open. */
function regexAt(growth: Growth, text: string, files: readonly CorpusFile[]): string | undefined {
  let worst: { readonly at: string; readonly ms: number } | undefined;
  for (const file of files) {
    for (const site of regexSites(file.stripped)) {
      const ms = costOf(site, text);
      if (ms * 4 < growth.ms || ms <= (worst?.ms ?? 0)) continue;
      worst = { at: `${file.path}:${String(lineOf(file.source, site.index))}`, ms };
    }
  }
  return worst?.at;
}

/** One reading can miss it: another shape's cost is the loop around it, or the engine kept a match. */
const CULPRIT_READINGS = 3;

function culprit(found: readonly Growth[], files: readonly CorpusFile[]): string | undefined {
  for (const growth of found) {
    for (let reading = 0; reading < CULPRIT_READINGS; reading += 1) {
      // A length not read before: a second look at the same text can cost nothing.
      const at = regexAt(growth, growth.shape.build(growth.size + reading * 32), files);
      if (at !== undefined) return at;
    }
  }
  return undefined;
}

const costOf = ({ source, flags }: RegexSite, text: string): number => {
  const from = threadCpu();
  text.replace(new RegExp(source, flags.replace('y', '')), '');
  return threadCpu() - from;
};

const seconds = (ms: number): string => {
  if (ms > 3_600_000) return 'an hour or more';
  return ms < 1000 ? `${ms.toPrecision(3)} ms` : `${(ms / 1000).toPrecision(3)} s`;
};

/** What the same growth costs at the longest text this reader is handed. */
const atLimit = ({ size, ms, ratio }: Growth, limit: number): string =>
  seconds(ms * (limit / size) ** (Math.log(ratio) / Math.log(SPAN)));

function slowFinding(
  row: InputRow,
  worst: Growth,
  found: readonly Growth[],
  files: readonly CorpusFile[],
): Finding {
  const at = culprit(found, files);
  const { size, ms, ratio, shape } = worst;
  return {
    code: 'X_INPUT_GROWTH_SUPERLINEAR',
    at: at ?? pathOf(row.reads[0] ?? ROWS),
    cause: `"${row.name}" takes ${seconds(ms)} on ${String(size)} characters of ${shape.label}, ${ratio.toFixed(0)} times what a shorter one costs, so about ${atLimit(worst, row.limit)} at the ${String(row.limit)} it is handed at most: one request holds the process that long`,
    fix: `${only(row)}   # then read each character once in ${at ?? row.reads.map(pathOf).join(', ')}: a loop with an index, or a repeat that cannot match what follows it`,
  };
}

const freshFinding = (row: InputRow, why: string): Finding => ({
  code: 'X_INPUT_GROWTH_STALE',
  at: ROWS,
  cause: `"${row.name}" still excuses a slow shape that is linear now — ${why}`,
  fix: `grep -rnF ${quoteArg(row.name)} scripts/lib   # delete its known: entry`,
});

/** A busy machine can hide one slow reading, never three: an excuse goes only on the third. */
const STALE_READINGS = 3;

async function stillSlow(row: InputRow, known: NonNullable<InputRow['known']>): Promise<boolean> {
  const shape = { label: known.why, build: known.still };
  for (let reading = 0; reading < STALE_READINGS; reading += 1) {
    if ((await measureGrowth(row.run, [shape], { limit: row.limit })).found.length > 0) return true;
  }
  return false;
}

export interface SweptRow {
  readonly name: string;
  readonly shapes: number;
  readonly cpuMs: number;
  readonly findings: readonly Finding[];
}

/** One row timed on every shape its readers' source suggests. */
export async function sweepRow(row: InputRow, files: readonly CorpusFile[]): Promise<SweptRow> {
  const from = threadCpu();
  const paths = new Set([...row.reads, ...(row.also ?? [])].map(pathOf));
  const own = files.filter((file) => paths.has(file.path));
  const shapes = shapesFor(alphabetOf(own.map((file) => file.stripped)), row);
  const { known, limit } = row;
  const held = shapes.filter(({ label }) => known?.skip.test(label) !== true);
  const { found } = await measureGrowth(row.run, held, { limit });
  const findings: Finding[] = [];
  if (found[0] !== undefined) findings.push(slowFinding(row, found[0], found, own));
  if (known !== undefined && !(await stillSlow(row, known))) {
    findings.push(freshFinding(row, known.why));
  }
  return { name: row.name, shapes: shapes.length, cpuMs: threadCpu() - from, findings };
}

const unlistedFinding = (reader: Reader): Finding => ({
  code: 'X_INPUT_GROWTH_UNLISTED',
  at: reader.at,
  cause: `${reader.why}, and no row times it: nothing would notice the day it takes a minute over 64 KB`,
  fix: `grep -n 'reads:' scripts/lib/input-growth-rows-web.ts   # add a row there: { name: '<what a stranger sends>', reads: ['${reader.id}'], limit: <its cap>, run: (text) => <call it> } — or, if nobody else's text reaches it, one line in ${OWN_TEXT_FILE} saying whose it is`,
});

const goneFinding = (name: string, id: string, at: string): Finding => ({
  code: 'X_INPUT_GROWTH_STALE',
  at,
  cause: `${name} names ${id}, which is no longer there, so it holds nothing`,
  fix: `grep -rn ${renderFixShellArg(id, '<reader>')} scripts/lib   # name where it moved to, or delete it`,
});

/** Whether `id` is still a file of the tree, and its export still an export. */
function exists(id: string, files: ReadonlyMap<string, CorpusFile>): boolean {
  const [path = '', name] = id.split('#');
  const file = files.get(path);
  if (file === undefined || name === undefined) return file !== undefined;
  return new RegExp(`^export [\\w* ]*\\b${RegExp.escape(name)}\\b`, 'm').test(file.masked);
}

/** Readers in no row, and rows whose reader is gone. Reads source only: nothing is timed. */
export function tableFindings(
  files: readonly CorpusFile[],
  rows: readonly InputRow[] = INPUT_ROWS,
  ownText: Readonly<Record<string, string>> = OWN_TEXT,
): readonly Finding[] {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const readers = readersIn(files);
  const found = new Set(readers.map(({ id }) => id));
  return [
    ...readers.filter((reader) => !listed(reader, rows, ownText)).map(unlistedFinding),
    ...rows.flatMap((row) =>
      [...row.reads, ...(row.also ?? [])]
        .filter((id) => !exists(id, byPath))
        .map((id) => goneFinding(`"${row.name}"`, id, ROWS)),
    ),
    ...Object.keys(ownText)
      .filter((id) => !found.has(id))
      .map((id) => goneFinding('the table of our own text', id, OWN_TEXT_FILE)),
  ];
}

export async function inputGrowthResult(root: string, words = ''): Promise<ScriptResult> {
  const files = await corpus(root, 'shipped');
  const rows = INPUT_ROWS.filter(({ name }) => name.toLowerCase().includes(words.toLowerCase()));
  if (rows.length === 0) return noRow(words);
  const swept: SweptRow[] = [];
  for (const row of rows) swept.push(await sweepRow(row, files));
  const findings = [...tableFindings(files), ...swept.flatMap((row) => row.findings)];
  const shapes = swept.reduce((sum, row) => sum + row.shapes, 0);
  return {
    ok: findings.length === 0,
    script: SCRIPT,
    summary:
      findings.length === 0
        ? `${String(rows.length)} readers of a stranger's text, ${String(shapes)} inputs, each linear`
        : `${String(findings.length)} finding(s) over ${String(rows.length)} readers`,
    findings,
    data: swept.map(({ name, shapes: tried, cpuMs }) => ({ name, shapes: tried, cpuMs })),
  };
}

const noRow = (words: string): ScriptResult => ({
  ok: false,
  script: SCRIPT,
  summary: 'no reader to time',
  findings: [
    {
      code: 'X_CLI_BAD_FLAG',
      cause: `--only ${JSON.stringify(words)} is in no row's name, so nothing would be timed`,
      fix: `grep -rhn 'name:' scripts/lib --include='input-growth-rows-*.ts'   # pass words of one of these`,
    },
  ],
});

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2), {
    names: ['only'],
    values: ['only'],
    refuse: (unknown) =>
      new ScriptError({
        code: 'X_CLI_BAD_FLAG',
        cause: `${unknown.map((name) => `--${name}`).join(', ')} is no flag of this script`,
        fix: "bun run scripts/input-growth.ts --json   # its flags: --only <words of a row's name>, --json",
      }),
  });
  report(await inputGrowthResult(repoRoot(), flagString(args, 'only')), args.json);
}
