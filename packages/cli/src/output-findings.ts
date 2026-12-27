// What a reader is owed beyond a finding as it was thrown: a fix that runs where `x` is not on
// PATH, and one line for one cause. Render layer only, so every throw site keeps spelling `x …`,
// which is what `fix-command.ts` reads to prove the command exists.

import type { Finding, JsonValue } from './output';

const SEGMENT_END = /^(?:&&|\|\||;)/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|[^\s'"]*)\s+/;

/** Where the command word of a segment starts, past its `A=b` prefix. */
const commandWordAt = (fix: string, from: number): number => {
  let at = from;
  for (;;) {
    while (fix[at] === ' ') at += 1;
    const assignment = ENV_ASSIGNMENT.exec(fix.slice(at));
    if (assignment === null) return at;
    at += assignment[0].length;
  }
};

/** What runs the CLI where an install links it. */
export const LINKED_RUNNER = 'bunx x';

/** How long the CLI's name at `at` is: as `runner` has it, as an app's reader does, or a bare `x`. */
const nameAt = (fix: string, at: number, runner: string): number =>
  [runner, LINKED_RUNNER, 'x'].find(
    (name) => fix.startsWith(name, at) && (fix[at + name.length] ?? ' ') === ' ',
  )?.length ?? 0;

/** What may stand before a quote that opens one: after a letter or a `"` it is an apostrophe. */
const BEFORE_QUOTE = /[\s([{=,:]/;
/** What may stand before a cited `x`: `apps/web/x.ts` and `max y` cite nothing. */
const BEFORE_CITATION = /[\s(`]/;
/** A runner already in front of this `x`. `then run x verify` has none: `run` alone is prose. */
const RUNNER_BEFORE = /(?:^|[\s(`])(?:npx|bun|bun run|--bun)\s+$/;

const opensQuote = (fix: string, at: number): boolean =>
  (fix[at] === "'" || fix[at] === '"') && (at === 0 || BEFORE_QUOTE.test(fix[at - 1] ?? ''));

/** `x <command>` anywhere in the line: a `then: x verify` tail is followed as literally as a head. */
const citedAt = (fix: string, at: number, runner: string): number => {
  const name = nameAt(fix, at, runner);
  return name > 0 &&
    /[a-z<]/.test(fix[at + name + 1] ?? '') &&
    (at === 0 || BEFORE_CITATION.test(fix[at - 1] ?? '')) &&
    !RUNNER_BEFORE.test(fix.slice(0, at))
    ? name
    : 0;
};

/**
 * Every `x` the line tells its reader to run becomes `runner` (`cli-runner.ts`): the head of each
 * `&&`, `||` and `;` segment, and a citation anywhere after it, a `#` or `//` tail included, because
 * a reader follows `# then: x verify` too. A quoted span is an argument and is copied. `bunx x` is
 * read as the same citation, so a report read back by `x verify merge` and rendered again does not
 * grow, and one written where an install linked `x` is right for a reader who has none.
 */
export function runnableFix(fix: string, runner: string): string {
  let out = '';
  let at = 0;
  let segmentStart = true;
  while (at < fix.length) {
    if (segmentStart) {
      const word = commandWordAt(fix, at);
      out += fix.slice(at, word);
      at = word;
      segmentStart = false;
      const name = nameAt(fix, at, runner);
      if (name > 0) out += runner;
      at += name;
      continue;
    }
    const close = opensQuote(fix, at) ? fix.indexOf(fix[at] ?? '', at + 1) : -1;
    if (close !== -1) {
      out += fix.slice(at, close + 1);
      at = close + 1;
      continue;
    }
    const end = SEGMENT_END.exec(fix.slice(at));
    if (end !== null) {
      out += end[0];
      at += end[0].length;
      segmentStart = true;
      continue;
    }
    const cited = citedAt(fix, at, runner);
    if (cited > 0) {
      out += runner;
      at += cited;
      continue;
    }
    out += fix[at] ?? '';
    at += 1;
  }
  return out;
}

const keyOf = (finding: Finding): string =>
  [finding.code, finding.cause, finding.fix].join('\u0000');

/**
 * Where one report came from: the module whose load failed, when the finding is told at the file
 * that broke it (`app-load.ts`), or a group of three pages read as one file named three times.
 */
const reportedFrom = (finding: Finding): string | undefined => {
  const module = finding.meta?.['module'];
  return typeof module === 'string' ? module : finding.at;
};

/**
 * One finding per code + cause + fix, with how many reported it and where. A broken `$view` throws
 * from every module importing its entity: 3 findings on one load, 29 on a larger app, one repair.
 * The fix is in the key because a rule whose cause is generic names the file in its fix, and those
 * are separate repairs. `reportedAt` keeps what `at` can no longer say.
 */
export function collapseFindings(findings: readonly Finding[]): readonly Finding[] {
  const groups = new Map<string, Finding[]>();
  for (const finding of findings) {
    const key = keyOf(finding);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [finding]);
    else group.push(finding);
  }
  return [...groups.values()].map((group) => {
    const first = group[0] as Finding;
    if (group.length === 1) return first;
    const reportedAt = group.flatMap((one) => reportedFrom(one) ?? []);
    const meta: { [key: string]: JsonValue } = { ...first.meta, count: group.length };
    if (reportedAt.length > 0) meta['reportedAt'] = reportedAt;
    return { ...first, meta };
  });
}

/** How many sites the human line names. `--json` carries all of them in `meta.reportedAt`. */
const SITES_SHOWN = 3;

/** The human half of a count: `meta` is never the only home of a fact. */
export function causeWithCount(finding: Finding): string {
  const count = finding.meta?.['count'];
  if (typeof count !== 'number') return finding.cause;
  const sites = finding.meta?.['reportedAt'];
  const named = Array.isArray(sites) ? sites.slice(0, SITES_SHOWN).join(', ') : '';
  return `${finding.cause} (reported ${String(count)} times${named === '' ? '' : `: ${named}`})`;
}

export interface ReaderOptions {
  /** What this reader types for `x` (`cli-runner.ts`); absent, a line stays as it was written. */
  readonly runner?: string;
  /** `runner: 'bunx x'`, as `render`'s callers said it before a runner could be named. */
  readonly bunxRunner?: boolean;
}

/** One fix line outside a finding: a pointer on stderr, or `x errors explain`'s answer. */
export const fixForReader = (fix: string, reader: ReaderOptions = {}): string => {
  const runner = reader.runner ?? (reader.bunxRunner === true ? LINKED_RUNNER : undefined);
  return runner === undefined ? fix : runnableFix(fix, runner);
};

/** Where a warning's instruction starts: a warning is one line, `<code> <cause> — fix: <fix>`. */
const WARNING_FIX = ' — fix: ';

/**
 * A step's warning, its fix spelt as a finding's is: `x` is on nobody's PATH in an app, and the line
 * said so of every finding and of no warning. Only what follows the marker: the cause before it is
 * prose that may say `x`.
 */
export const warningForReader = (warning: string, reader: ReaderOptions): string => {
  const at = warning.lastIndexOf(WARNING_FIX);
  if (at === -1) return warning;
  const from = at + WARNING_FIX.length;
  return warning.slice(0, from) + fixForReader(warning.slice(from), reader);
};

/** A finding read out of a CI log is fenced text and is never turned into an instruction. */
const spelledFor = (finding: Finding, reader: ReaderOptions): Finding => {
  if (finding.source === 'ci-log') return finding;
  const fix = fixForReader(finding.fix, reader);
  return fix === finding.fix ? finding : { ...finding, fix };
};

/** The list a renderer prints. */
export const findingsForReader = (
  findings: readonly Finding[],
  reader: ReaderOptions,
): readonly Finding[] => collapseFindings(findings).map((finding) => spelledFor(finding, reader));
