// Single responsibility: `changelog-check`'s PAIRING rule — each `BREAKING —` line of a CHANGELOG
// section names the wiki/Upgrading.md entry that migrates it, one-to-one, and every entry or step
// number a walkthrough cites is a row it has. The count rule proves both sides hold as many; only a
// key proves line 57 and row 57 are the same change.

import { BREAKING_ENTRY, UNRELEASED_PATH, UPGRADING_PATH } from './changelog-format';
import type { Changelog } from './changelog-sections';
import type { Finding } from './log';
import { siteAt } from './site-at';

/**
 * THE KEY: `(#N)` straight after the dash — `- **BREAKING — (#57) …` — N the row in that major's
 * `### Entry by entry` table. A number the author writes, never one inferred from order: inferring
 * it is the count rule again, blind to one line added on each side. The prefix is `BREAKING_ENTRY`'s.
 */
export const KEYED = new RegExp(String.raw`${BREAKING_ENTRY.source} \(#(\d+)\)`);
const WALKTHROUGH = /^## .*→ (\d+\.\d+\.\d+), entry by entry(.*)$/;
/** Lines a finding spells out before it says how many more. */
const LISTED = 8;
/**
 * The first major whose walkthrough is a `| # |` table and whose CHANGELOG lines carry keys. The
 * majors below it walk their entries as `### 1.` headings or as grouped "Entries 4, 5, 6" prose,
 * shipped and archived in that shape — keying them is rewriting history no reader is upgrading
 * through any more. A floor, so every major from here on is paired.
 */
export const FIRST_PAIRED_MAJOR = 23;

export interface BreakingLine {
  /** The file the line is in: `docs/changelog/unreleased.md` or `docs/changelog/X.Y.Z.md`. */
  readonly file: string;
  readonly line: number;
  readonly key: number | undefined;
}

/** `unreleased` or the section's semver, per changelog section, with its BREAKING lines. */
export function breakingBySection(
  changelog: Changelog,
): ReadonlyMap<string, readonly BreakingLine[]> {
  const out = new Map<string, BreakingLine[]>();
  for (const section of changelog) {
    const found: BreakingLine[] = [];
    section.lines.forEach((text, index) => {
      if (!BREAKING_ENTRY.test(text)) return;
      const key = KEYED.exec(text)?.[1];
      found.push({
        file: section.file,
        line: section.line + 1 + index,
        key: key === undefined ? undefined : Number(key),
      });
    });
    out.set(section.version, found);
  }
  return out;
}

export interface Walkthrough {
  /** The CHANGELOG section it migrates: `unreleased` for the in-flight major. */
  readonly section: string;
  readonly line: number;
  /** Row numbers of `### Entry by entry`'s table, in page order; empty when it has none. */
  readonly entries: readonly number[];
  /** Row numbers of `### The upgrade, top to bottom`'s table. */
  readonly steps: readonly number[];
  /** Every cited number: `{ line, cites, kind }` — an Entries cell, the intro ranges, a callout. */
  readonly citations: readonly Citation[];
  /** The `(1–5)` package ranges of the `### Entry by entry` intro, which must cover every row once. */
  readonly ranges: readonly number[];
}

export interface Citation {
  readonly line: number;
  readonly kind: 'entry' | 'step';
  readonly numbers: readonly number[];
}

/** `3–6, 9 and 12` → `[3, 4, 5, 6, 9, 12]`. A backwards range yields nothing, so it cites nothing. */
export function numbersIn(list: string): readonly number[] {
  const out: number[] = [];
  for (const part of list.split(/,|\band\b/)) {
    const [from, to] = part.split(/[–-]/).map((side) => Number.parseInt(side.trim(), 10));
    if (from === undefined || Number.isNaN(from)) continue;
    const last = to === undefined || Number.isNaN(to) ? from : to;
    for (let n = from; n <= last; n += 1) out.push(n);
    if (last < from) out.push(Number.NaN);
  }
  return out;
}

const NUMBER_LIST = String.raw`(\d+(?:\s*[–-]\s*\d+)?(?:(?:,\s*|\s+and\s+)\d+(?:\s*[–-]\s*\d+)?)*)`;
const ENTRY_CALLOUT = new RegExp(String.raw`\bentr(?:y|ies)\s+${NUMBER_LIST}`, 'gi');
const STEP_CALLOUT = new RegExp(String.raw`\bupgrade\s+steps?\s+${NUMBER_LIST}`, 'gi');
const ROW = /^\|\s*(\d+)\s*\|/;

/** One walkthrough's lines, from its `## ` heading to the next. */
function readWalkthrough(lines: readonly string[], start: number, section: string): Walkthrough {
  const entries: number[] = [];
  const steps: number[] = [];
  const citations: Citation[] = [];
  const ranges: number[] = [];
  let sub = '';
  let inTable = false;
  for (let index = start + 1; index < lines.length; index += 1) {
    const text = lines[index] ?? '';
    if (text.startsWith('## ')) break;
    if (text.startsWith('### ')) {
      sub = text.slice(4).trim();
      inTable = false;
      continue;
    }
    const row = ROW.exec(text)?.[1];
    const line = index + 1;
    if (sub === '') {
      for (const m of text.matchAll(ENTRY_CALLOUT)) {
        citations.push({ line, kind: 'entry', numbers: numbersIn(m[1] ?? '') });
      }
      for (const m of text.matchAll(STEP_CALLOUT)) {
        citations.push({ line, kind: 'step', numbers: numbersIn(m[1] ?? '') });
      }
    } else if (sub === 'Entry by entry') {
      // The FIRST `| # |` table only, ended by its first non-row line: an operator table further
      // down ("| Order | Do |") numbers something else.
      if (inTable && !text.startsWith('|')) inTable = false;
      if (text.startsWith('| # |')) inTable = entries.length === 0;
      else if (inTable && row !== undefined) entries.push(Number(row));
      else if (!inTable && entries.length === 0) {
        for (const m of text.matchAll(/\((\d+(?:\s*[–-]\s*\d+)?)\)/g)) {
          const numbers = numbersIn(m[1] ?? '');
          ranges.push(...numbers);
          citations.push({ line, kind: 'entry', numbers });
        }
      }
    } else if (sub === 'The upgrade, top to bottom' && row !== undefined) {
      steps.push(Number(row));
      const cells = text.split(/(?<!\\)\|/);
      const last = (cells.at(-2) ?? '').trim();
      if (last !== '—' && last !== '') {
        citations.push({ line, kind: 'entry', numbers: numbersIn(last) });
      }
    }
  }
  return { section, line: start + 1, entries, steps, citations, ranges };
}

export function parseWalkthroughs(upgrading: string): readonly Walkthrough[] {
  const lines = upgrading.split('\n');
  const out: Walkthrough[] = [];
  lines.forEach((text, index) => {
    const match = WALKTHROUGH.exec(text);
    if (match === null) return;
    const section = /unreleased/i.test(match[2] ?? '') ? 'unreleased' : (match[1] ?? '');
    out.push(readWalkthrough(lines, index, section));
  });
  return out;
}

export interface PairingGap {
  readonly kind: 'unpaired' | 'range';
  readonly at: string;
  readonly detail: string;
}

const listed = (items: readonly (number | string)[]): string =>
  items.length <= LISTED
    ? items.join(', ')
    : `${items.slice(0, LISTED).join(', ')} … and ${String(items.length - LISTED)} more`;

/** Keys against rows, for one section that has both. */
function pairSection(walk: Walkthrough, lines: readonly BreakingLine[]): readonly PairingGap[] {
  const gaps: PairingGap[] = [];
  const first = lines[0];
  const at = `${first?.file ?? UNRELEASED_PATH}:${String(first?.line ?? 1)}`;
  const name = walk.section === 'unreleased' ? UNRELEASED_PATH : walk.section;
  const unkeyedLines = lines.filter((one) => one.key === undefined);
  const unkeyed = unkeyedLines.map((one) => one.line);
  if (unkeyed.length > 0) {
    gaps.push({
      kind: 'unpaired',
      at: `${unkeyedLines[0]?.file ?? UNRELEASED_PATH}:${String(unkeyed[0])}`,
      detail: `${String(unkeyed.length)} BREAKING line(s) in ${name} name no Upgrading entry — no "(#N)" after the dash, at line ${listed(unkeyed)}`,
    });
  }
  const keys = lines.flatMap((one) => (one.key === undefined ? [] : [one.key]));
  const rows = new Set(walk.entries);
  const seen = new Set<number>();
  const twice: number[] = [];
  for (const key of keys) {
    if (seen.has(key)) twice.push(key);
    seen.add(key);
  }
  const orphanKeys = keys.filter((key) => !rows.has(key));
  const orphanRows = walk.entries.filter((row) => !seen.has(row));
  const backwards = keys.filter((key, index) => index > 0 && key <= (keys[index - 1] ?? 0));
  const problems = [
    twice.length > 0 ? `#${listed(twice)} named twice` : '',
    orphanKeys.length > 0 ? `#${listed(orphanKeys)} named and no such row` : '',
    orphanRows.length > 0 ? `row ${listed(orphanRows)} named by no BREAKING line` : '',
    backwards.length > 0 ? `#${listed(backwards)} out of order` : '',
  ].filter((text) => text !== '');
  if (problems.length > 0) {
    gaps.push({
      kind: 'unpaired',
      at,
      detail: `${name}'s BREAKING lines and the Entry by entry table at ${UPGRADING_PATH}:${String(walk.line)} do not pair one-to-one: ${problems.join('; ')}`,
    });
  }
  return gaps;
}

/** Every cited number is a row; the intro's package ranges cover each row exactly once. */
function rangeGaps(walk: Walkthrough): readonly PairingGap[] {
  const gaps: PairingGap[] = [];
  const entries = new Set(walk.entries);
  const steps = new Set(walk.steps);
  for (const cite of walk.citations) {
    const pool = cite.kind === 'entry' ? entries : steps;
    const absent = cite.numbers.filter((n) => !pool.has(n));
    if (absent.length === 0) continue;
    gaps.push({
      kind: 'range',
      at: `${UPGRADING_PATH}:${String(cite.line)}`,
      detail: `cites ${cite.kind} ${listed(absent.map((n) => (Number.isNaN(n) ? 'a backwards range' : String(n))))}, which the walkthrough's ${cite.kind === 'entry' ? 'Entry by entry' : 'upgrade-step'} table has no row for`,
    });
  }
  if (walk.ranges.length === 0) return gaps;
  const counted = new Map<number, number>();
  for (const n of walk.ranges) counted.set(n, (counted.get(n) ?? 0) + 1);
  const uncovered = walk.entries.filter((row) => !counted.has(row));
  const doubled = [...counted].filter(([, times]) => times > 1).map(([n]) => n);
  if (uncovered.length > 0 || doubled.length > 0) {
    gaps.push({
      kind: 'range',
      at: `${UPGRADING_PATH}:${String(walk.line)}`,
      detail: `the Entry by entry intro's package ranges must cover every row once: ${[uncovered.length > 0 ? `row ${listed(uncovered)} in no range` : '', doubled.length > 0 ? `row ${listed(doubled)} in two` : ''].filter((text) => text !== '').join('; ')}`,
    });
  }
  return gaps;
}

/** A walkthrough and the CHANGELOG lines it pairs against. */
export interface PairedSection {
  readonly walk: Walkthrough;
  readonly lines: readonly BreakingLine[];
}

/** The major one past the newest released `## X.Y.Z` heading: the major the pending notes build. */
function inFlightMajor(sections: ReadonlyMap<string, readonly BreakingLine[]>): number | undefined {
  const majors = [...sections.keys()]
    .map((version) => /^(\d+)\.\d+\.\d+$/.exec(version)?.[1])
    .flatMap((major) => (major === undefined ? [] : [Number.parseInt(major, 10)]));
  return majors.length === 0 ? undefined : Math.max(...majors) + 1;
}

/**
 * Every walkthrough with the section it migrates. The in-flight major's walkthrough is headed with
 * the version it WILL be (`29.x → 30.0.0`) while its lines are still pending; read by
 * its heading alone it paired with nothing, so drift there surfaced only at the release commit.
 * A released section of that version wins, and only the major right after the newest released
 * one is in flight: a walkthrough two majors ahead is a typo, not a plan.
 */
export function pairedSections(changelog: Changelog, upgrading: string): readonly PairedSection[] {
  const sections = breakingBySection(changelog);
  const next = inFlightMajor(sections);
  const out: PairedSection[] = [];
  for (const walk of parseWalkthroughs(upgrading)) {
    const major = Number.parseInt(walk.section, 10);
    if (walk.section !== 'unreleased' && !(major >= FIRST_PAIRED_MAJOR)) continue;
    const own = sections.get(walk.section);
    const pending = own === undefined && major === next && /^\d+\.0\.0$/.test(walk.section);
    const resolved = pending ? { ...walk, section: 'unreleased' } : walk;
    const lines = sections.get(resolved.section);
    if (lines === undefined || lines.length === 0) continue;
    out.push({ walk: resolved, lines });
  }
  return out;
}

/**
 * Pure. Pairs every walkthrough whose CHANGELOG section is still in the file — an archived major
 * has nothing to pair against, which is the retention rule `changelog-check.ts` already states.
 */
export function checkPairing(changelog: Changelog, upgrading: string): readonly PairingGap[] {
  const gaps: PairingGap[] = [];
  for (const { walk, lines } of pairedSections(changelog, upgrading)) {
    if (walk.entries.length === 0) {
      gaps.push({
        kind: 'unpaired',
        at: `${UPGRADING_PATH}:${String(walk.line)}`,
        detail: `the walkthrough for ${walk.section} has no "### Entry by entry" table with a "| # |" column, so its ${String(lines.length)} BREAKING line(s) pair with nothing`,
      });
      continue;
    }
    gaps.push(...pairSection(walk, lines), ...rangeGaps(walk));
  }
  return gaps;
}

export function pairingFinding(gap: PairingGap): Finding {
  if (gap.kind === 'range') {
    return {
      code: 'X_DOC_MIGRATION_RANGE_STALE',
      cause: `${gap.at} ${gap.detail}`,
      fix: `edit ${siteAt(gap.at).path}:${siteAt(gap.at).line} — name rows the walkthrough has, then: bun run scripts/changelog-check.ts --json`,
      at: gap.at,
    };
  }
  return {
    code: 'X_DOC_MIGRATION_UNPAIRED',
    cause: `${gap.at} ${gap.detail}`,
    fix: `edit ${siteAt(gap.at).path}:${siteAt(gap.at).line} — write "(#N)" after the dash of each BREAKING line, N its row in that major's Entry by entry table in ${UPGRADING_PATH}, then: bun run scripts/changelog-check.ts --json`,
    at: gap.at,
  };
}
