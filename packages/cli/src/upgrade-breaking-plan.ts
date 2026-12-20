// `x upgrade --plan`'s decision, pure: the breaking entries of the one walkthrough `planHop` names,
// read off its `### Entry by entry` table, each marked as carried by a codemod the wiki row names
// (and the hop's span runs) or left as a hand step. No I/O: `upgrade-breaking-plan-read.ts` reads.

export interface BreakingRow {
  /** The row's `#`: the key a `BREAKING — (#N)` CHANGELOG line names. */
  readonly entry: number;
  readonly surface: string;
  /** The row's "Costs you an edit if" cell: the hand step, or what a codemod leaves of it. */
  readonly step: string;
}

export interface CodemodRef {
  readonly id: string;
  readonly since: string;
}

export interface BreakingEntry extends BreakingRow {
  /** `codemod` when one of `codemods` carries it; `step` then says what it still leaves. */
  readonly carriedBy: 'codemod' | 'manual';
  readonly codemods: readonly string[];
}

const TABLE_HEADING = /^###\s+Entry by entry\s*$/;
const ROW = /^\|\s*(\d+)\s*\|/;

/** A table row's cells, split on every `|` a backslash does not escape. */
const cellsOf = (line: string): readonly string[] =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replaceAll('\\|', '|'));

/**
 * The numbered rows under the section's `### Entry by entry` heading, in page order, up to the next
 * heading. Empty when it has none: majors below 23 walk their entries as prose, not a table.
 */
export function breakingRows(section: string): readonly BreakingRow[] {
  const rows: BreakingRow[] = [];
  let inTable = false;
  for (const line of section.split('\n')) {
    if (line.startsWith('#')) {
      inTable = TABLE_HEADING.test(line);
      continue;
    }
    if (!inTable || !ROW.test(line)) continue;
    const [entry, surface, step] = cellsOf(line);
    rows.push({ entry: Number(entry), surface: surface ?? '', step: step ?? '' });
  }
  return rows;
}

const backticked = (text: string): readonly string[] =>
  [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '');

/** Whether `version` lies after `from` and at or before `to`: the span a hop's codemods run over. */
type InSpan = (version: string) => boolean;

/** The codemods a row names by id, in backticks, whose release the hop's span runs. */
const carriersOf = (row: BreakingRow, codemods: readonly CodemodRef[], inSpan: InSpan) => {
  const named = new Set(backticked(`${row.surface} ${row.step}`));
  return codemods.filter((codemod) => named.has(codemod.id) && inSpan(codemod.since));
};

/** Every row, marked: a codemod the row names and the span runs carries it, else it is a hand step. */
export function markEntries(
  rows: readonly BreakingRow[],
  codemods: readonly CodemodRef[],
  inSpan: InSpan,
): readonly BreakingEntry[] {
  return rows.map((row) => {
    const ids = carriersOf(row, codemods, inSpan).map((codemod) => codemod.id);
    return { ...row, carriedBy: ids.length > 0 ? 'codemod' : 'manual', codemods: ids };
  });
}

/**
 * The names in a row's surface an app's own source would spell: camelCase or CONSTANT_CASE, six
 * characters or more, so `step.run` or `x verify` never match half the tree. A framework error code
 * (`X_…`) is what the app sees, never what it writes, so it is no search term.
 */
export function searchTerms(surface: string): readonly string[] {
  const terms = backticked(surface)
    .flatMap((code) => code.split(/[^A-Za-z0-9_$]+/))
    .filter((word) => word.length >= 6 && /[a-z][A-Z]|[A-Z]_[A-Z]/.test(word))
    .filter((word) => !word.startsWith('X_'));
  return [...new Set(terms)];
}
