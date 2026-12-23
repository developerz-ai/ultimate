// The gate's last line over files that never ran. It said "all 21 steps passed" over a suite a
// `process.exit(0)` had cut short, and a warning count beside it is not something a reader stops at.

import { describe, expect, test } from 'bun:test';
import type { StepResult } from './output';
import { renderHuman, renderJson } from './output';
import { mergeParts, parsePart } from './verify-merge';
import { verifySummary } from './verify-summary';

const step = (name: string, over: Partial<StepResult> = {}): StepResult => ({
  name,
  ok: true,
  durationMs: 1,
  findings: [],
  ...over,
});
const CUT =
  'X_TEST_FAILED unit run exited 0 before it finished: it stopped in b.test.ts — fix: rerun it';
const cut = (name: string, neverRan: number): StepResult =>
  step(name, { neverRan, warnings: [CUT] });
const summary = (results: readonly StepResult[], failed: readonly string[] = []): string =>
  verifySummary({ results, failed, skipped: [], totalMs: 5 });

describe('the last line', () => {
  test('opens with how many files never ran and where, before any count of what passed', () => {
    expect(summary([step('lint'), cut('unit', 3), cut('live', 1)])).toMatch(
      /^4 test file\(s\) NEVER RAN to the end \(unit, live\), so this run does not prove them — all 3 steps passed/,
    );
  });

  test('says it over a red run too', () => {
    expect(summary([step('lint', { ok: false }), cut('unit', 3)], ['lint'])).toMatch(
      /^3 test file\(s\) NEVER RAN to the end \(unit\).* — 1 of 2 steps failed$/,
    );
  });

  test('is what it was over a run that finished', () => {
    expect(summary([step('lint'), step('unit')])).toBe('all 2 steps passed in 5ms');
  });
});

describe('the step', () => {
  const result = { ok: true, command: 'verify', summary: 's', steps: [cut('unit', 3)] } as const;

  test('prints its warning whole in the terminal, where the others are a count', () => {
    expect(renderHuman(result)).toContain(`      ! ${CUT}`);
    const quiet = renderHuman({ ...result, steps: [step('unit', { warnings: [CUT] })] });
    expect(quiet).not.toContain('stopped in b.test.ts');
  });

  test('carries the number in --json, absent when there is none', () => {
    const steps = (from: Parameters<typeof renderJson>[0]) =>
      (JSON.parse(renderJson(from)) as { steps: Record<string, unknown>[] }).steps;
    expect(steps(result)[0]).toMatchObject({ neverRan: 3 });
    expect(steps({ ...result, steps: [step('unit')] })[0]).not.toHaveProperty('neverRan');
  });
});

describe('x verify merge', () => {
  const part = (file: string, one: Record<string, unknown>) =>
    parsePart(
      file,
      JSON.stringify({
        ok: true,
        command: 'verify',
        summary: 's',
        steps: [one],
        data: { durationMs: 1 },
      }),
    );
  const shard = (index: number, neverRan: unknown) =>
    part(`${String(index)}.json`, {
      ...step('unit'),
      ...(neverRan === undefined ? {} : { neverRan }),
      tests: { ran: 1, skipped: 0 },
      shard: { index, total: 2, corpusHash: 'h', files: [`${String(index)}.test.ts`] },
    });

  test('adds up what each shard never ran, on the step and in the verdict', () => {
    const merged = mergeParts([shard(1, 2), shard(2, 3)], undefined, ['unit']);
    expect(merged.steps?.[0]?.neverRan).toBe(5);
    expect(merged.summary).toContain('5 test file(s) NEVER RAN to the end (unit)');
    expect(mergeParts([shard(1, undefined)], undefined, ['unit']).steps?.[0]).not.toHaveProperty(
      'neverRan',
    );
  });

  test('refuses a part whose number is not one', () => {
    expect(() => shard(1, 'two')).toThrow('neverRan');
  });
});
