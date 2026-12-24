// How `renderHuman` says a step was run: its workers, its slowest files, and which kind of skip it was.

import { describe, expect, test } from 'bun:test';
import { msg } from './messages';
import type { CommandResult, StepResult } from './output';
import { renderHuman, renderJson } from './output';

describe('unit · renderHuman says how a step was run', () => {
  const stepResult = (over: Partial<StepResult>): StepResult => ({
    name: 'unit',
    ok: true,
    durationMs: 40,
    findings: [],
    ...over,
  });

  test('one worker reads as serial, more than one names the width', () => {
    const serial = renderHuman({
      ok: true,
      command: 'verify',
      summary: 'ok',
      steps: [stepResult({ workers: 1 })],
    });
    expect(serial).toContain(msg('cli.verify.serial'));

    const parallel = renderHuman({
      ok: true,
      command: 'verify',
      summary: 'ok',
      steps: [stepResult({ workers: 8 })],
    });
    expect(parallel).toContain(msg('cli.verify.workers', { workers: 8 }));
    expect(parallel).not.toContain(msg('cli.verify.serial'));
  });

  test('a test step names its slowest files on a pass: three in the terminal, all in --json', () => {
    const slowest = [
      { file: 'apps/web/app/runs/repo.pglite.test.ts', ms: 16_790 },
      { file: 'apps/web/test/pglite.test.ts', ms: 14_814 },
      { file: 'apps/web/app/x.test.ts', ms: 1_200 },
      { file: 'apps/web/app/fast.test.ts', ms: 640 },
    ];
    const result: CommandResult = {
      ok: true,
      command: 'verify',
      summary: 'ok',
      steps: [stepResult({ workers: 8, slowest }), stepResult({ name: 'lint' })],
    };
    const human = renderHuman(result);
    expect(human).toContain(
      msg('cli.verify.slowest', {
        files:
          'apps/web/app/runs/repo.pglite.test.ts 16.8s · apps/web/test/pglite.test.ts 14.8s · apps/web/app/x.test.ts 1.2s',
      }),
    );
    expect(human).not.toContain('fast.test.ts');
    const payload = JSON.parse(renderJson(result)) as { steps: { slowest?: unknown }[] };
    expect(payload.steps.map((step) => step.slowest)).toEqual([slowest, undefined]);
    // Under a second it reads in ms.
    expect(
      renderHuman({
        ...result,
        steps: [stepResult({ slowest: [{ file: 'a.test.ts', ms: 640 }] })],
      }),
    ).toContain('a.test.ts 640ms');
  });

  test('a step that did not run says nothing about workers, and is marked skipped', () => {
    const skipped = renderHuman({
      ok: true,
      command: 'verify',
      summary: 'ok',
      steps: [stepResult({ workers: 8, skipped: true })],
    });
    expect(skipped).not.toContain(msg('cli.verify.workers', { workers: 8 }));
    expect(skipped).toContain('- unit');
  });

  // #434: the whole point of reporting a zero-run suite as a skip is that a reader can tell it
  // from a step with no suite at all, and the two shapes the counts take are two different
  // repairs — read a skipped test's name, or find out why the files hold no test.
  test('a skipped step that ran a suite says which kind of skip it is', () => {
    const line = (tests: StepResult['tests']): string =>
      renderHuman({
        ok: true,
        command: 'verify',
        summary: 'ok',
        steps: [
          stepResult({ name: 'e2e', skipped: true, ...(tests === undefined ? {} : { tests }) }),
        ],
      });
    expect(line({ ran: 0, skipped: 1 })).toContain(msg('cli.verify.allSkipped', { skipped: 1 }));
    expect(line({ ran: 0, skipped: 0 })).toContain(msg('cli.verify.ranNothing'));
    expect(line({ ran: 0, skipped: 0 })).not.toContain(
      msg('cli.verify.allSkipped', { skipped: 0 }),
    );
    // A step with no suite — `roadmap` — has nothing to say beyond the dash.
    expect(line(undefined).split('\n')[0]?.trim()).toBe('- e2e                40ms');
  });

  test('a step with no workers field says nothing either', () => {
    expect(
      renderHuman({ ok: true, command: 'verify', summary: 'ok', steps: [stepResult({})] }),
    ).not.toContain(msg('cli.verify.serial'));
  });
});

/**
 * `lines` is where a command puts text it did not write: a GitHub review body (`x pr`), a CI log
 * tail (`x ci`), a page's own console (`x shot`). It reached fd 1 VERBATIM while `renderFinding`
 * one function above ran `singleLine` over every field — so the format's one renderer was safe and
 * the free-text path beside it was not.
 */
