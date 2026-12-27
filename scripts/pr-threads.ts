#!/usr/bin/env bun
// A review-thread sweep, both ends: `--dump` writes every unresolved thread of a pull request as
// one markdown file per area (./pr-threads-plan's rules) for one worker each; `--resolve` posts each
// verdict TSV line as a reply on its thread and resolves it — a HANDOFF is replied to and left open.
//
//   bun run scripts/pr-threads.ts --dump <pr> [--out <dir>] [--json]
//   bun run scripts/pr-threads.ts --resolve <pr> <file.tsv>… [--dry-run] [--json]
//   bun run scripts/pr-threads.ts --stamp <file.tsv>… --head <sha> [--json]
//
// Each verdict TSV opens with `# head <sha>` (`--stamp` writes it): the pushed head its fixes were
// verified on. It is resolved only while that is the PR's head, re-read before every mutation; any
// trouble stops the sweep, which then tries to reopen every thread it closed and prints the reopen
// command for each one it could not. No flag rebinds a head: a push means re-verifying on the new
// one. The read half is ./pr-threads-read, the write half ./pr-threads-resolve.

import { quoteArg } from '../packages/cli/src/shell-quote';
import type { KnownFlags } from './lib/args';
import { flagBool, flagString, parseScriptArgs } from './lib/args';
import type { Gh } from './lib/gh-graphql';
import { report } from './lib/log';
import { repoRoot, run } from './lib/run';
import { ScriptError } from './lib/script-error';
import { areaMarkdown, EMPTY_EDIT, groupByArea, stampHead } from './pr-threads-plan';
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

/**
 * Every file's header set to `head`, or the refusal: written only once every file has a verdict
 * row, so a refused stamp leaves the whole set as it was.
 */
export async function stamp(
  files: readonly { readonly path: string; readonly text: string }[],
  head: string,
): Promise<readonly string[]> {
  const stamped = files.map((file) => ({ path: file.path, text: stampHead(file.text, head) }));
  const empty = stamped.find((file) => file.text === undefined);
  if (empty !== undefined)
    throw new ScriptError({
      code: 'X_PR_THREADS_TSV_INVALID',
      cause: `${empty.path} holds no verdict rows, so there is nothing to bind to ${head}; no file was stamped`,
      fix:
        files.length === 1
          ? EMPTY_EDIT(empty.path)
          : `bun run scripts/pr-threads.ts --stamp ${files
              .filter((file) => file.path !== empty.path)
              .map((file) => quoteArg(file.path))
              .join(' ')} --head ${head}   # without the empty file`,
    });
  for (const file of stamped) await Bun.write(file.path, `${file.text ?? ''}\n`);
  return stamped.map((file) => file.path);
}

const USAGE =
  'bun run scripts/pr-threads.ts --dump <pr> --json   # or: --resolve <pr> <file.tsv>… --dry-run --json, or --stamp <file.tsv>… --head <sha>   # each TSV opens with # head <verified sha>';

/** The TSVs named, each read whole; a missing one refuses the set before anything is done. */
async function readTsvs(paths: readonly string[]): Promise<{ path: string; text: string }[]> {
  const files: { path: string; text: string }[] = [];
  for (const path of paths) {
    const file = Bun.file(path);
    if (!(await file.exists()))
      throw new ScriptError({
        code: 'X_PR_THREADS_TSV_INVALID',
        cause: `${path} does not exist, so none of its verdicts can be used`,
        fix: `ls ${quoteArg(path.replace(/[^/]*$/, '') || '.')}   # then rerun with the TSVs that are there`,
      });
    files.push({ path, text: await file.text() });
  }
  return files;
}

const refuse = (cause: string): ScriptError =>
  new ScriptError({ code: 'X_CLI_BAD_FLAG', cause, fix: USAGE });

const prNumber = (value: string | undefined, flag: string): number => {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0)
    throw refuse(`--${flag} takes a pull request number, got ${value ?? 'none'}`);
  return number;
};

/** What the script takes. */
export const PR_THREADS_KNOWN = {
  names: ['dump', 'resolve', 'stamp', 'head', 'out', 'dry-run'],
  values: ['dump', 'resolve', 'stamp', 'head', 'out'],
  modes: {
    '--dump': { takes: ['out'], writes: true, words: false },
    '--resolve': { takes: ['dry-run'], writes: true },
    '--stamp': { takes: ['head'], writes: true },
  },
  refuse: (unknown) => refuse(`unknown flag(s): ${unknown.map((flag) => `--${flag}`).join(', ')}`),
} satisfies KnownFlags;

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2), PR_THREADS_KNOWN);
  const root = repoRoot();
  const gh: Gh = (words) => run(['gh', ...words], { cwd: root });
  const dumpPr = flagString(args, 'dump');
  const resolvePr = flagString(args, 'resolve');
  const first = flagString(args, 'stamp');
  if (dumpPr === undefined && resolvePr === undefined && first === undefined)
    throw refuse('pr-threads takes exactly one of --dump <pr>, --resolve <pr> and --stamp <tsv>');
  if (first !== undefined) {
    const head = flagString(args, 'head') ?? '';
    if (!/^[0-9a-f]{40}$/i.test(head))
      throw refuse(
        `--stamp takes --head <the full 40-hex sha the fixes were verified on>, got ${/^[\w.-]*$/.test(head) ? head || 'none' : 'a word that is not a sha'}`,
      );
    const written = await stamp(await readTsvs([first, ...args.positionals]), head);
    report(
      {
        ok: true,
        script: SCRIPT,
        summary: `stamped ${String(written.length)} verdict TSV(s) with # head ${head.toLowerCase()}`,
        lines: written,
        data: { head: head.toLowerCase(), files: written },
      },
      args.json,
    );
  } else if (dumpPr !== undefined) {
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
    const files = await readTsvs(args.positionals);
    const dryRun = flagBool(args, 'dry-run');
    const result = await resolve(gh, pr, files, { dryRun });
    const verb = dryRun ? 'would resolve' : 'resolved';
    report(
      {
        ok: result.findings.length === 0,
        script: SCRIPT,
        summary: `#${String(pr)}: ${verb} ${String(result.resolved.length)}, ${String(result.handedOff.length)} handed off (left open), ${String(result.needsRevalidation.length)} need revalidation (${String(result.ambiguous.length)} ambiguous), ${String(result.skipped.length)} not open, ${String(result.findings.length)} failed`,
        findings: result.findings,
        data: result,
      },
      args.json,
    );
  }
}
