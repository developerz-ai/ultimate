// The verdict on a unit `bun run preflight` measured as parts: one step a part, so a part that is
// red or killed leaves the others' verdicts standing, then the parts folded and held to the unit's
// bar as `coverage-gate.ts --merge` does. That flag folds every cut unit; a diff may touch one.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { judge } from './coverage-gate';
import type { PartDocument } from './lib/coverage-parts';
import { foldParts, PARTS_DIR, partFile, partName, readPartDocument } from './lib/coverage-parts';
import { COVERAGE_PINS } from './lib/coverage-pins';
import { readingOf } from './lib/coverage-reading';
import { atOf, unitOf, unitPlan } from './lib/coverage-units';
import type { Finding } from './lib/log';

export interface PartsVerdict {
  readonly ok: boolean;
  readonly findings: readonly Finding[];
  /** What the reader is told beside the step: the reading, or why there is none. */
  readonly note: string;
}

/**
 * `unit` judged on its parts. `red` are the parts whose own step failed: their findings are already
 * the verdict, so nothing is folded and no second finding is raised. `since` is when the first part
 * started: a document older than that is an earlier tree's coverage, and is read as absent.
 */
export async function judgeParts(
  root: string,
  unit: string,
  red: readonly string[],
  since: number,
): Promise<PartsVerdict> {
  if (red.length > 0) {
    const note = `not judged: ${red.join(', ')} ${red.length === 1 ? 'is' : 'are'} red`;
    return { ok: false, findings: [], note };
  }
  const plan = unitPlan(root, unit);
  const docs: PartDocument[] = [];
  for (const part of plan) {
    const file = Bun.file(join(root, PARTS_DIR, partFile(part)));
    if (!(await file.exists()) || file.lastModified < since) continue;
    const doc = readPartDocument(await file.json().catch(() => undefined));
    if (doc !== undefined) docs.push(doc);
  }
  const folded = foldParts(plan, docs);
  if ('code' in folded) {
    const finding = { ...folded, at: atOf(unitOf(unit)) };
    return { ok: false, findings: [finding], note: 'not judged: a part left no coverage' };
  }
  const { findings, reading } = judge(readingOf(root, unit, folded.lcov), COVERAGE_PINS[unit]);
  const note = `${String(reading.lines)}% / ${String(reading.funcs)}% over ${plan.map(partName).join(', ')}`;
  return { ok: findings.length === 0, findings, note };
}
