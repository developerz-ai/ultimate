// A rehearsal's one question, pure: what is red AFTER the hop that was not red before it. A check
// red on both sides is compared line by line, so an old failure never hides a new one behind it.

/** One check's answer: a gate step, or a script of a repository with no app. */
export interface StepVerdict {
  readonly name: string;
  readonly ok: boolean;
  /** Its error lines, in the order it printed them; empty when it is green. */
  readonly lines: readonly string[];
}

export interface NewRed {
  readonly name: string;
  /** What it answered before the hop; `absent` is a check the older release does not have. */
  readonly was: 'green' | 'red' | 'absent';
  /** Every error line, or only the new ones when it was already red. */
  readonly lines: readonly string[];
}

export interface Comparison {
  readonly red: readonly NewRed[];
  /** Red before, green after. */
  readonly fixed: readonly string[];
  /** Red on both sides with nothing new said: the app's own, and no finding. */
  readonly stillRed: readonly string[];
}

/** Between what failed and what it said: the rest of the line is for a reader, never compared. */
export const DETAIL = ' ← ';

/**
 * A line without what moves between two runs of the same tree: colours, positions, counts,
 * durations, versions, content hashes. A number inside a word stays: `TS2322` and `TS2345` are two errors.
 */
export const steadyLine = (line: string): string =>
  (Bun.stripANSI(line).split(DETAIL)[0] ?? '')
    .replace(/\b[0-9a-f]{8,}\b/g, '#')
    .replace(/(?<![\w.])\d+(?:\.\d+)*/g, '#')
    .replace(/\s+/g, ' ')
    .trim();

/** The lines of `after` that `before` does not account for, one for one: two of a kind are two. */
export function newLines(before: readonly string[], after: readonly string[]): readonly string[] {
  const held = new Map<string, number>();
  for (const line of before) held.set(steadyLine(line), (held.get(steadyLine(line)) ?? 0) + 1);
  return after.filter((line) => {
    const left = held.get(steadyLine(line)) ?? 0;
    if (left > 0) held.set(steadyLine(line), left - 1);
    return left === 0;
  });
}

export function compareSteps(
  before: readonly StepVerdict[],
  after: readonly StepVerdict[],
): Comparison {
  const was = new Map(before.map((step) => [step.name, step]));
  const red: NewRed[] = [];
  const fixed: string[] = [];
  const stillRed: string[] = [];
  for (const step of after) {
    const prior = was.get(step.name);
    if (step.ok) {
      if (prior?.ok === false) fixed.push(step.name);
      continue;
    }
    if (prior === undefined || prior.ok) {
      red.push({
        name: step.name,
        was: prior === undefined ? 'absent' : 'green',
        lines: step.lines,
      });
      continue;
    }
    const lines = newLines(prior.lines, step.lines);
    if (lines.length === 0) stillRed.push(step.name);
    else red.push({ name: step.name, was: 'red', lines });
  }
  return { red, fixed, stillRed };
}

/** One budgeted route's script bytes on each side; null where that side has no measurement. */
export interface RouteBytes {
  readonly path: string;
  readonly budget: string;
  readonly before: number | null;
  readonly after: number | null;
}

/** What one side measured: route path to bytes, and to its declared budget. */
export interface Measured {
  readonly bytes: ReadonlyMap<string, number>;
  readonly budgets: ReadonlyMap<string, string>;
}

/** The budgeted routes whose bytes moved, sorted by path; a side with no build moves nothing. */
export function movedBytes(before: Measured, after: Measured): readonly RouteBytes[] {
  if (before.bytes.size === 0 || after.bytes.size === 0) return [];
  const budgets = new Map([...before.budgets, ...after.budgets]);
  return [...budgets]
    .map(([path, budget]) => ({
      path,
      budget,
      before: before.bytes.get(path) ?? null,
      after: after.bytes.get(path) ?? null,
    }))
    .filter((row) => row.before !== row.after)
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}
