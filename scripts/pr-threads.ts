#!/usr/bin/env bun
// A review-thread sweep, both ends: `--dump` writes every unresolved thread of a pull request as
// one markdown file per area (./pr-threads-plan's rules) for one worker each; `--resolve` posts each
// verdict TSV line as a reply on its thread and resolves it — a HANDOFF is replied to and left open.
//
//   bun run scripts/pr-threads.ts --dump <pr> [--out <dir>] [--json]
//   bun run scripts/pr-threads.ts --resolve <pr> <file.tsv>… [--dry-run] [--json]
//
// Each verdict TSV opens with `# head <sha>`: the pushed head its fixes were verified on. It is
// resolved only while that is the PR's head — re-read before and after every mutation, a thread
// closed as a push landed reopened — and no flag rebinds it: a push means re-verifying on the new
// head. The read half is ./pr-threads-read, the write half ./pr-threads-resolve.

import { quoteArg } from '../packages/cli/src/shell-quote';
import { flagBool, flagString, parseScriptArgs } from './lib/args';
import type { Gh } from './lib/gh-graphql';
import { report } from './lib/log';
import { repoRoot, run } from './lib/run';
import { ScriptError } from './lib/script-error';
import { areaMarkdown, groupByArea } from './pr-threads-plan';
import { openThreads } from './pr-threads-read';
import { resolve } from './pr-threads-resolve';

const SCRIPT = 'pr-threads';

export type { Gh } from './lib/gh-graphql';
export type { Sweep } from './pr-threads-read';
export { HEAD_QUERY, openThreads, THREADS_QUERY } from './pr-threads-read';
export type { Resolved } from './pr-threads-resolve';
export { REPLY_MUTATION, RESOLVE_MUTATION, resolve } from './pr-threads-resolve';

export interface Dumped {
  readonly pr: number;
  readonly head: string;
  readonly out: string;
  readonly threads: number;
  readonly areas: readonly {
    readonly area: string;
    readonly file: string;
    readonly count: number;
  }[];
}

/**
 * One `<area>.md` per area under `out`, plus `threads.json`: the whole read, for any re-split. Both
 * name the head swept; a verdict TSV's `# head` line later names the head its fixes were verified on.
 */
export async function dump(gh: Gh, pr: number, out: string): Promise<Dumped> {
  const { head, threads } = await openThreads(gh, pr);
  const areas: { area: string; file: string; count: number }[] = [];
  for (const [area, group] of groupByArea(threads)) {
    const file = `${out}/${area}.md`;
    await Bun.write(file, areaMarkdown(pr, area, head, group));
    areas.push({ area, file, count: group.length });
  }
  await Bun.write(`${out}/threads.json`, `${JSON.stringify({ pr, head, threads }, null, 2)}\n`);
  return { pr, head, out, threads: threads.length, areas };
}

const USAGE =
  'bun run scripts/pr-threads.ts --dump <pr> --json   # or: --resolve <pr> <file.tsv>… --dry-run --json   # each TSV opens with # head <verified sha>';

const refuse = (cause: string): ScriptError =>
  new ScriptError({ code: 'X_CLI_BAD_FLAG', cause, fix: USAGE });

const prNumber = (value: string | undefined, flag: string): number => {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0)
    throw refuse(`--${flag} takes a pull request number, got ${value ?? 'none'}`);
  return number;
};

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2), {
    names: ['dump', 'resolve', 'out', 'dry-run'],
    refuse: (unknown) =>
      refuse(`unknown flag(s): ${unknown.map((flag) => `--${flag}`).join(', ')}`),
  });
  const root = repoRoot();
  const gh: Gh = (words) => run(['gh', ...words], { cwd: root });
  const dumpPr = flagString(args, 'dump');
  const resolvePr = flagString(args, 'resolve');
  if ((dumpPr === undefined) === (resolvePr === undefined))
    throw refuse('pr-threads takes exactly one of --dump <pr> and --resolve <pr>');
  if (dumpPr !== undefined) {
    const pr = prNumber(dumpPr, 'dump');
    const out = flagString(args, 'out') ?? `${root}/node_modules/.cache/pr-threads/${String(pr)}`;
    const result = await dump(gh, pr, out);
    report(
      {
        ok: true,
        script: SCRIPT,
        summary: `#${String(pr)}: ${String(result.threads)} open thread(s) in ${String(result.areas.length)} area file(s) under ${out}`,
        lines: result.areas.map((one) => `${one.area}: ${String(one.count)} — ${one.file}`),
        data: result,
      },
      args.json,
    );
  } else {
    const pr = prNumber(resolvePr, 'resolve');
    if (args.positionals.length === 0) throw refuse('--resolve takes one or more verdict TSVs');
    const files: { path: string; text: string }[] = [];
    for (const path of args.positionals) {
      const file = Bun.file(path);
      if (!(await file.exists()))
        throw new ScriptError({
          code: 'X_PR_THREADS_TSV_INVALID',
          cause: `${path} does not exist, so none of its verdicts can be posted`,
          fix: `ls ${quoteArg(path.replace(/[^/]*$/, '') || '.')}   # then rerun with the TSVs that are there`,
        });
      files.push({ path, text: await file.text() });
    }
    const dryRun = flagBool(args, 'dry-run');
    const result = await resolve(gh, pr, files, { dryRun });
    const verb = dryRun ? 'would resolve' : 'resolved';
    report(
      {
        ok: result.findings.length === 0,
        script: SCRIPT,
        summary: `#${String(pr)}: ${verb} ${String(result.resolved.length)}, ${String(result.handedOff.length)} handed off (left open), ${String(result.needsRevalidation.length)} need revalidation, ${String(result.skipped.length)} not open, ${String(result.findings.length)} failed`,
        findings: result.findings,
        data: result,
      },
      args.json,
    );
  }
}
