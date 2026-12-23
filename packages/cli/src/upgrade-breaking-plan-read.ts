// `x upgrade --plan`'s reads: the walkthrough of each hop `planWalk` named, from the wiki this CLI
// ships, its rows marked by this CLI's codemod list and tied to the tracked files spelling its names.
// Nothing is written; `cmd-upgrade.ts` folds the result into the dry run's report.

// why: Bun exposes no path-join primitive; the page is joined onto the wiki directory.
import { join } from 'node:path';
import { wikiSection } from '@ultimat3/manifest';
import { CODEMODS } from './codemods';
import type { Runner } from './exec';
import { msg } from './messages';
import type { CommandResult, JsonValue } from './output';
import { quoteArg } from './shell-quote';
import { sortedPosix } from './source-files';
import type { BreakingEntry, CodemodRef } from './upgrade-breaking-plan';
import { breakingRows, markEntries, searchTerms } from './upgrade-breaking-plan';
import type { UpgradeHop, UpgradeSection } from './upgrade-plan';
import { compareVersions } from './upgrade-plan';

/** Files listed per entry before the rest are only counted: a plan is read, not scrolled. */
const FILES_LISTED = 20;

export interface PlannedEntry extends BreakingEntry {
  /** The release its hop lands on: every major numbers its entries from 1. */
  readonly to: string;
  /** The names searched for (`searchTerms`): none, and the entry is not searched at all. */
  readonly terms: readonly string[];
  /**
   * Tracked files spelling one of `terms`; null when unknown — `terms` is empty (nothing to search
   * for) or `git grep` could not answer — never an empty list standing in for "none".
   */
  readonly files: readonly string[] | null;
  readonly filesMore: number;
}

type Unread = { readonly reason: string; readonly fix: string };

/** One hop of the walk: its section, and how many of the plan's entries it carries. */
export interface PlannedHop {
  readonly from: string;
  readonly to: string;
  /** Null when no major is crossed: a walkthrough exists per major and nothing under one. */
  readonly section: UpgradeSection | null;
  readonly manual: number;
  readonly codemod: number;
  /** How to read the section when this CLI holds no table for it. */
  readonly unread: Unread | null;
}

export interface BreakingPlan {
  /** The first hop's: the one a run makes next. */
  readonly section: UpgradeSection | null;
  /** Every hop's entries, in walk order. Null when none could be read: `unread` says how to. */
  readonly entries: readonly PlannedEntry[] | null;
  readonly manual: number;
  readonly codemod: number;
  /** The first hop that could not be read. */
  readonly unread: Unread | null;
  /** One per major from the pins to the target, in order. */
  readonly hops: readonly PlannedHop[];
}

/**
 * Each of `terms` to the tracked files under `root` spelling it as a whole word, in path order: ONE
 * `git grep` for every entry, so the tree is walked once. `-z` keeps a path verbatim (a tab or a
 * quote would come back C-quoted), and `-o` names the term: each record is `<path>\0<term>\n`, and
 * a term never holds either byte. `-I`: a binary match is a prose line with no NUL, read as a path.
 * Null when the search could not answer.
 */
async function filesByTerm(
  runner: Runner,
  root: string,
  terms: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]> | null> {
  const found = new Map<string, string[]>();
  if (terms.length === 0) return found;
  const patterns = terms.flatMap((term) => ['-e', term]);
  const result = await runner(
    ['git', 'grep', '-I', '-o', '-z', '-w', '-F', ...patterns, '--', '.'],
    {
      cwd: root,
    },
  );
  // Exit 1 is git grep's "no match"; any other failure leaves the files unknown, never "none".
  if (result.code === 1) return found;
  if (!result.ok) return null;
  const out = result.stdout;
  let at = 0;
  while (at < out.length) {
    const nul = out.indexOf('\0', at);
    if (nul === -1) break;
    const end = out.indexOf('\n', nul + 1);
    const path = out.slice(at, nul);
    const term = out.slice(nul + 1, end === -1 ? out.length : end);
    const paths = found.get(term) ?? [];
    if (paths.at(-1) !== path) paths.push(path);
    found.set(term, paths);
    // Forward only: an unterminated last record ends the scan rather than rereading it.
    at = end === -1 ? out.length : end + 1;
  }
  return found;
}

/** The files spelling any of an entry's terms, each once, in path order; null when unknown. */
function filesOf(
  terms: readonly string[],
  byTerm: ReadonlyMap<string, readonly string[]> | null,
): readonly string[] | null {
  if (terms.length === 0 || byTerm === null) return null;
  const paths = new Set(terms.flatMap((term) => byTerm.get(term) ?? []));
  return sortedPosix([...paths]);
}

/** One hop's marked rows, or how to read its section when this CLI holds no table for it. */
function readHop(
  hop: UpgradeHop,
  text: string | undefined,
  codemods: readonly CodemodRef[],
  target: string,
): { readonly rows: readonly BreakingEntry[]; readonly unread: Unread | null } {
  const { section } = hop;
  if (section === null) return { rows: [], unread: null };
  const anchor = section.local.slice(section.local.indexOf('#') + 1);
  const walkthrough = text === undefined ? undefined : wikiSection(text, anchor);
  if (walkthrough === undefined) {
    // A CLI older than the target cannot hold the walkthrough written for it: the target's can.
    const reason = msg('cli.upgrade.plan.noSection', { title: section.title });
    const cli = quoteArg(target);
    return {
      rows: [],
      unread: { reason, fix: `bunx @ultimat3/cli@${cli} upgrade --plan --to ${cli} --json` },
    };
  }
  const rows = breakingRows(walkthrough);
  if (rows.length === 0) {
    const reason = msg('cli.upgrade.plan.noTable', { title: section.title });
    return { rows: [], unread: { reason, fix: `x docs ${quoteArg(section.local)} --json` } };
  }
  const inSpan = (version: string): boolean =>
    compareVersions(version, hop.from) > 0 && compareVersions(version, hop.to) <= 0;
  return { rows: markEntries(rows, codemods, inSpan, hop.to), unread: null };
}

const manualIn = (rows: readonly BreakingEntry[]): number =>
  rows.filter((row) => row.carriedBy === 'manual').length;

/** The breaking entries the walk carries, hop by hop, each marked and tied to the app's files. */
export async function readBreakingPlan(input: {
  readonly runner: Runner;
  readonly root: string;
  /** `planWalk`'s: one per major, in order. */
  readonly hops: readonly UpgradeHop[];
  /** The wiki this CLI ships (`wikiSource()`); undefined when the install carries none. */
  readonly wikiDir: string | undefined;
  readonly codemods?: readonly CodemodRef[];
}): Promise<BreakingPlan> {
  const { runner, root, hops, wikiDir } = input;
  const page = wikiDir === undefined ? undefined : Bun.file(join(wikiDir, 'Upgrading.md'));
  const text = page !== undefined && (await page.exists()) ? await page.text() : undefined;
  const target = hops.at(-1)?.to ?? '';
  const read = hops.map((hop) => ({
    hop,
    ...readHop(hop, text, input.codemods ?? CODEMODS, target),
  }));
  // One search for the whole walk: the tree is read once however many majors it crosses.
  const terms = new Set(
    read.flatMap(({ rows }) => rows.flatMap((row) => searchTerms(row.surface))),
  );
  const byTerm = await filesByTerm(runner, root, [...terms]);
  const entries = read.flatMap(({ hop, rows }) =>
    rows.map((row): PlannedEntry => {
      const names = searchTerms(row.surface);
      const files = filesOf(names, byTerm);
      return {
        ...row,
        to: hop.to,
        terms: names,
        files: files === null ? null : files.slice(0, FILES_LISTED),
        filesMore: files === null ? 0 : Math.max(0, files.length - FILES_LISTED),
      };
    }),
  );
  const planned = read.map(({ hop, rows, unread }): PlannedHop => {
    const manual = manualIn(rows);
    const { from, to, section } = hop;
    return { from, to, section, manual, codemod: rows.length - manual, unread };
  });
  const manual = manualIn(entries);
  const unread = planned.find((hop) => hop.unread !== null)?.unread ?? null;
  return {
    section: planned[0]?.section ?? null,
    entries: entries.length === 0 && unread !== null ? null : entries,
    manual,
    codemod: entries.length - manual,
    unread,
    hops: planned,
  };
}

/** Where an entry's names stand: the files, none found, nothing to search for, or no answer. */
function filesText(entry: PlannedEntry): string {
  if (entry.terms.length === 0) return msg('cli.upgrade.plan.notSearched');
  if (entry.files === null) return msg('cli.upgrade.plan.searchFailed');
  if (entry.files.length === 0) return msg('cli.upgrade.plan.noFiles');
  const more = entry.filesMore > 0 ? [`+${String(entry.filesMore)}`] : [];
  return [...entry.files, ...more].join(', ');
}

const entryLine = (entry: PlannedEntry): string =>
  msg(entry.carriedBy === 'codemod' ? 'cli.upgrade.plan.codemod' : 'cli.upgrade.plan.manual', {
    entry: entry.entry,
    surface: entry.surface,
    codemods: entry.codemods.join(', '),
    files: filesText(entry),
  });

/** `31.63.2 -> 32.2.1: 27 breaking …`, or how to read a hop this CLI holds no table for. */
const hopText = ({ from, to, manual, codemod, unread }: PlannedHop): string =>
  unread === null
    ? msg('cli.upgrade.plan', { from, to, count: manual + codemod, manual, codemod })
    : msg('cli.upgrade.plan.unread', { from, to, ...unread });

/** The dry run's result with the plan folded in: `data.plan`, its summary and a line per entry. */
export function withPlan(base: CommandResult, plan: BreakingPlan): CommandResult {
  const data = base.data;
  const fields = typeof data === 'object' && data !== null && !Array.isArray(data) ? data : {};
  const { hops, manual, codemod } = plan;
  const entries = plan.entries ?? [];
  const [first] = hops;
  // A walk of several majors heads each hop's entries with its own line; one hop is the summary.
  const lines =
    hops.length === 1
      ? entries.map(entryLine)
      : hops.flatMap((hop) => [
          hopText(hop),
          ...entries.filter((entry) => entry.to === hop.to).map(entryLine),
        ]);
  return {
    ...base,
    summary:
      hops.length === 1 && first !== undefined
        ? hopText(first)
        : msg('cli.upgrade.plan.walk', {
            from: first?.from ?? '',
            to: hops.at(-1)?.to ?? '',
            hops: hops.length,
            count: entries.length,
            manual,
            codemod,
          }),
    data: { ...fields, plan: plan as unknown as JsonValue },
    lines: [...lines, ...(base.lines ?? [])],
  };
}
