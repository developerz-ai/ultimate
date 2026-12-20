// `x upgrade --plan`'s reads: the walkthrough `planHop` named, from the wiki this CLI ships, its rows
// marked by this CLI's codemod list, and each tied to the app's tracked files that spell its names.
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
  /** The names searched for (`searchTerms`): none, and the entry is not searched at all. */
  readonly terms: readonly string[];
  /**
   * Tracked files spelling one of `terms`; null when unknown — `terms` is empty (nothing to search
   * for) or `git grep` could not answer — never an empty list standing in for "none".
   */
  readonly files: readonly string[] | null;
  readonly filesMore: number;
}

export interface BreakingPlan {
  readonly section: UpgradeSection | null;
  /** Null when this CLI holds no table for the section: `unread` says how to read it. */
  readonly entries: readonly PlannedEntry[] | null;
  readonly manual: number;
  readonly codemod: number;
  readonly unread: { readonly reason: string; readonly fix: string } | null;
}

/**
 * Each of `terms` to the tracked files under `root` spelling it as a whole word, in path order: ONE
 * `git grep` for every entry, so the tree is walked once. `-z` keeps a path verbatim (a tab or a
 * quote would come back C-quoted), and `-o` names the term: each record is `<path>\0<term>\n`, and
 * a term never holds either byte. Null when the search could not answer.
 */
async function filesByTerm(
  runner: Runner,
  root: string,
  terms: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]> | null> {
  const found = new Map<string, string[]>();
  if (terms.length === 0) return found;
  const patterns = terms.flatMap((term) => ['-e', term]);
  const result = await runner(['git', 'grep', '-o', '-z', '-w', '-F', ...patterns, '--', '.'], {
    cwd: root,
  });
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

const unreadPlan = (section: UpgradeSection, reason: string, fix: string): BreakingPlan => ({
  section,
  entries: null,
  manual: 0,
  codemod: 0,
  unread: { reason, fix },
});

/** The breaking entries the hop carries, each marked and tied to the app's files. */
export async function readBreakingPlan(input: {
  readonly runner: Runner;
  readonly root: string;
  readonly hop: UpgradeHop;
  /** The wiki this CLI ships (`wikiSource()`); undefined when the install carries none. */
  readonly wikiDir: string | undefined;
  readonly codemods?: readonly CodemodRef[];
}): Promise<BreakingPlan> {
  const { runner, root, hop, wikiDir } = input;
  const { section } = hop;
  if (section === null) {
    return { section: null, entries: [], manual: 0, codemod: 0, unread: null };
  }
  const page = wikiDir === undefined ? undefined : Bun.file(join(wikiDir, 'Upgrading.md'));
  const text = page !== undefined && (await page.exists()) ? await page.text() : undefined;
  const anchor = section.local.slice(section.local.indexOf('#') + 1);
  const walkthrough = text === undefined ? undefined : wikiSection(text, anchor);
  if (walkthrough === undefined) {
    // A CLI older than the target cannot hold the walkthrough written for it: the target's can.
    return unreadPlan(
      section,
      msg('cli.upgrade.plan.noSection', { title: section.title }),
      `bunx @ultimat3/cli@${quoteArg(hop.to)} upgrade --plan --json`,
    );
  }
  const rows = breakingRows(walkthrough);
  if (rows.length === 0) {
    return unreadPlan(
      section,
      msg('cli.upgrade.plan.noTable', { title: section.title }),
      `x docs ${quoteArg(section.local)} --json`,
    );
  }
  const inSpan = (version: string): boolean =>
    compareVersions(version, hop.from) > 0 && compareVersions(version, hop.to) <= 0;
  const marked = markEntries(rows, input.codemods ?? CODEMODS, inSpan, hop.to);
  const termsOf = marked.map((entry) => searchTerms(entry.surface));
  const byTerm = await filesByTerm(runner, root, [...new Set(termsOf.flat())]);
  const entries = marked.map((entry, index): PlannedEntry => {
    const terms = termsOf[index] ?? [];
    const files = filesOf(terms, byTerm);
    return {
      ...entry,
      terms,
      files: files === null ? null : files.slice(0, FILES_LISTED),
      filesMore: files === null ? 0 : Math.max(0, files.length - FILES_LISTED),
    };
  });
  const manual = entries.filter((entry) => entry.carriedBy === 'manual').length;
  return { section, entries, manual, codemod: entries.length - manual, unread: null };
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

/** The dry run's result with the plan folded in: `data.plan`, its summary and a line per entry. */
export function withPlan(base: CommandResult, hop: UpgradeHop, plan: BreakingPlan): CommandResult {
  const data = base.data;
  const fields = typeof data === 'object' && data !== null && !Array.isArray(data) ? data : {};
  const entries = plan.entries ?? [];
  const summary =
    plan.unread === null
      ? msg('cli.upgrade.plan', {
          from: hop.from,
          to: hop.to,
          count: entries.length,
          manual: plan.manual,
          codemod: plan.codemod,
        })
      : msg('cli.upgrade.plan.unread', { from: hop.from, to: hop.to, ...plan.unread });
  return {
    ...base,
    summary,
    data: { ...fields, plan: plan as unknown as JsonValue },
    lines: [...entries.map(entryLine), ...(base.lines ?? [])],
  };
}
