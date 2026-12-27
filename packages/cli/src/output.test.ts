import { describe, expect, test } from 'bun:test';
import { errorDocsUrl, singleLine } from '@ultimat3/core';
import { findingsFrom } from './ci-log';
import { msg } from './messages';
import type { CommandResult, StepResult, UltimateErrorShape } from './output';
import {
  exitCodeFor,
  findingFrom,
  isUltimateErrorShape,
  render,
  renderFinding,
  renderHuman,
  renderJson,
  renderUltimateError,
} from './output';

const failing: CommandResult = {
  ok: false,
  command: 'verify',
  summary: '1 of 2 steps failed',
  steps: [
    { name: 'typecheck', ok: true, durationMs: 12, findings: [] },
    {
      name: 'drift',
      ok: false,
      durationMs: 3,
      findings: [
        {
          code: 'X_DB_DRIFT',
          cause: 'table "posts" has column "publish_at" not present in any migration',
          fix: 'x db gen "add publish_at"',
        },
      ],
    },
  ],
};

describe('unit · the boundaries allow count on the human line', () => {
  test('said on the step line, zero included, exactly as --json carries it', () => {
    const step = (allowed?: number): CommandResult => ({
      ok: true,
      command: 'verify',
      summary: 'ok',
      steps: [
        {
          name: 'boundaries',
          ok: true,
          durationMs: 5,
          findings: [],
          ...(allowed === undefined ? {} : { allowed }),
        },
      ],
    });
    expect(renderHuman(step(0))).toContain(msg('cli.verify.allowed', { count: 0 }));
    expect(renderHuman(step(1))).toContain(msg('cli.verify.allowed', { count: 1 }));
    expect(msg('cli.verify.allowed', { count: 1 })).toContain('1');
    expect(renderHuman(step())).not.toContain(msg('cli.verify.allowed', { count: 0 }));
  });
});

describe('unit · output', () => {
  test('renders the 3-line contract format', () => {
    const text = renderFinding({
      code: 'X_DB_DRIFT',
      cause: 'schema differs',
      fix: 'x db gen "add publish_at"',
    });
    expect(text.split('\n')).toEqual([
      'X_DB_DRIFT',
      '  cause: schema differs',
      '  fix:   x db gen "add publish_at"',
    ]);
  });

  // `meta.step` is the second, non-path locator the renderer prints. Precedent is
  // `X_VERIFY_STEP_TIMEOUT` (`verify-stalled.ts:180-197`); the merge step name rides on it.
  // Bracketed and keyed so `ci-log` keeps `at` on its own without colliding.
  test('meta.step renders after the head, keyed and bracketed', () => {
    const text = renderFinding({
      code: 'X_VERIFY_MERGE_INCOMPLETE',
      cause: 'step "unit" is in no part',
      fix: 'bun run verify merge parts/*.json --json',
      meta: { step: 'unit' },
    });
    expect(text.split('\n')[0]).toBe('X_VERIFY_MERGE_INCOMPLETE [step=unit]');
  });

  test('at and meta.step on the same finding render in order', () => {
    const text = renderFinding({
      code: 'X_DB_DRIFT',
      cause: 'schema differs',
      fix: 'x db gen "add publish_at"',
      at: 'apps/web/app/pricing/page.tsx',
      meta: { step: 'unit' },
    });
    expect(text.split('\n')[0]).toBe('X_DB_DRIFT (apps/web/app/pricing/page.tsx) [step=unit]');
  });

  // The render above only proves the ORDER; this proves both locators SURVIVE the trip. A
  // head carrying `at` and `meta.step` is what `X_VERIFY_STEP_TIMEOUT` writes
  // (`verify-stalled.ts:180-197`), so a parser that reads only one of them drops the path an
  // agent has to open — with the step-only round-trip below staying green either way.
  test('a finding with both locators round-trips across ci-log', () => {
    const rendered = renderFinding({
      code: 'X_VERIFY_STEP_TIMEOUT',
      cause: 'step "unit" passed its 300000ms deadline',
      fix: 'bun test packages/cli/src/output.test.ts',
      at: 'packages/cli/src/output.test.ts',
      meta: { step: 'unit' },
    });
    const lines = rendered.split('\n').map((t) => ({ text: t, job: 'verify', step: 'unit' }));
    const [found] = findingsFrom(lines);
    expect(found?.at).toBe('packages/cli/src/output.test.ts');
    expect(found?.meta?.['step']).toBe('unit');
  });

  // A finding `x ci` read out of a CI log is foreign text. Its `fix` stays the clean command, so
  // the HEAD is where a reader learns it was not this CLI's: `[from=ci-log <job>]`, last.
  test('a ci-log finding is marked on its head, and its fix line stays clean', () => {
    const text = renderFinding({
      code: 'X_LINT_FAILED',
      cause: 'biome found 3 errors',
      fix: 'bunx biome check --write .',
      at: 'src/a.ts',
      source: 'ci-log',
      meta: { step: 'lint', job: 'gate [lint]' },
    });
    expect(text.split('\n')).toEqual([
      'X_LINT_FAILED (src/a.ts) [step=lint] [from=ci-log gate (lint)]',
      '  cause: biome found 3 errors',
      '  fix:   bunx biome check --write .',
    ]);
    expect(renderFinding({ code: 'X_A', cause: 'c', fix: 'f', source: 'ci-log' })).toStartWith(
      'X_A [from=ci-log]\n',
    );
    // `meta.job` alone marks nothing: only `source` says the text is foreign.
    expect(renderFinding({ code: 'X_A', cause: 'c', fix: 'f', meta: { job: 'j' } })).toStartWith(
      'X_A\n',
    );
  });

  test('a marked head still round-trips both locators across ci-log', () => {
    const rendered = renderFinding({
      code: 'X_VERIFY_STEP_TIMEOUT',
      cause: 'step "unit" passed its deadline',
      fix: 'bun test ./packages/cli/',
      at: 'packages/cli/src/output.test.ts',
      source: 'ci-log',
      meta: { step: 'unit', job: 'package (cli)' },
    });
    const lines = rendered.split('\n').map((t) => ({ text: t, job: 'verify', step: 'unit' }));
    const [found] = findingsFrom(lines);
    expect(found?.at).toBe('packages/cli/src/output.test.ts');
    expect(found?.meta?.['step']).toBe('unit');
    expect(found?.fix).toBe('bun test ./packages/cli/');
  });

  // Round-trip across `findingsFrom`: the gate step name a merge gap produces must
  // reach `x ci` exactly as the gate wrote it.
  test('a finding with only the step locator round-trips across ci-log', () => {
    const rendered = renderFinding({
      code: 'X_VERIFY_MERGE_INCOMPLETE',
      cause: 'step "unit" is in no part',
      fix: 'bun run verify merge parts/*.json --json',
      docs: 'https://error-docs',
      meta: { step: 'unit' },
    });
    const lines = rendered.split('\n').map((t) => ({ text: t, job: 'verify', step: 'unit' }));
    // ci-log lives in the same package as output; the function it exports is the parser.
    const [found] = findingsFrom(lines);
    expect(found?.meta?.['step']).toBe('unit');
    expect(found?.at).toBeUndefined();
  });

  test('the human render carries every step and every fix line', () => {
    const text = renderHuman(failing);
    expect(text).toContain('✓ typecheck');
    expect(text).toContain('✗ drift');
    expect(text).toContain('fix:   x db gen "add publish_at"');
  });

  test('the JSON render carries the same content as the human render', () => {
    const payload = JSON.parse(renderJson(failing)) as {
      ok: boolean;
      steps: { name: string; ok: boolean; findings: { fix: string }[] }[];
    };
    expect(payload.ok).toBe(false);
    expect(payload.steps.map((step) => step.name)).toEqual(['typecheck', 'drift']);
    expect(payload.steps[1]?.findings[0]?.fix).toBe('x db gen "add publish_at"');
  });

  // One rule for a step's captured output, in both renderers: a failed step always, a green one
  // under `--verbose`. A fact a green step must report by default belongs in `data`.
  test('a green step`s output is carried exactly when the human render shows it', () => {
    const green: CommandResult = {
      ok: true,
      command: 'verify',
      summary: 'ok',
      steps: [
        { name: 'unit', ok: true, durationMs: 1, findings: [], output: 'coverage: 97% of lines' },
        { name: 'lint', ok: false, durationMs: 1, findings: [], output: 'lint said why' },
        { name: 'drift', ok: true, durationMs: 1, findings: [], output: '' },
      ],
    };
    const outputs = (verbose: boolean): (string | undefined)[] =>
      (JSON.parse(render(green, true, verbose)) as { steps: { output?: string }[] }).steps.map(
        (step) => step.output,
      );
    expect(outputs(false)).toEqual([undefined, 'lint said why', undefined]);
    expect(outputs(true)).toEqual(['coverage: 97% of lines', 'lint said why', undefined]);
    // The same two answers the terminal gives.
    expect(render(green, false, false)).not.toContain('coverage: 97% of lines');
    expect(render(green, false, true)).toContain('| coverage: 97% of lines');
    expect(render(green, false, false)).toContain('| lint said why');
  });

  // `runVerify` sets `skipped` only on a step that does not apply, so an executed step reaches
  // here without the key. A consumer parsing --json must not have to tell "ran" from "absent",
  // which is why the render normalises it — and why the documented shape says `"skipped":false`.
  test('every step in the JSON render carries an explicit skipped boolean', () => {
    const payload = JSON.parse(
      renderJson({
        ...failing,
        steps: [
          { name: 'typecheck', ok: true, durationMs: 12, findings: [] },
          { name: 'e2e', ok: true, durationMs: 0, skipped: true, findings: [] },
        ],
      }),
    ) as { steps: { name: string; skipped: boolean }[] };
    expect(payload.steps.map((step) => step.skipped)).toEqual([false, true]);
    expect(renderJson(failing)).toContain('"skipped":false');
  });

  // A warning is advice that never fails a step, so it is carried on a PASS too — unlike
  // `output`, which a green step keeps quiet. Otherwise the advice would reach nobody until it
  // had become the failure it warns about.
  test('a step carries its warnings on a green run: listed in --json, counted in the terminal', () => {
    const steps: StepResult[] = [
      { name: 'filesize', ok: true, durationMs: 3, findings: [], warnings: ['a.ts: 470 lines'] },
      { name: 'lint', ok: true, durationMs: 1, findings: [] },
    ];
    const result: CommandResult = { ok: true, command: 'verify', summary: 'ok', steps };
    const payload = JSON.parse(renderJson(result)) as { steps: { warnings?: string[] }[] };
    expect(payload.steps.map((step) => step.warnings)).toEqual([['a.ts: 470 lines'], undefined]);
    expect(renderHuman(result)).toContain('      ! 1 warning(s) — --verbose or --json lists them');
    expect(renderHuman(result)).not.toContain('a.ts: 470 lines');
    expect(renderHuman(result, true)).toContain('      ! a.ts: 470 lines');
  });

  test('a tenant leak, a rewritten dump and a contract warning are printed in full on a green run, the rest is a count', () => {
    const leak =
      'LEAK X_TENANT_LEAK query people, called by tenant B — fix: x exercise people --json';
    const others = ['a.ts: 470 lines', 'a route that says LEAK later in its line'];
    const rendered = (warnings: readonly string[], verbose = false): readonly string[] =>
      renderHuman(
        {
          ok: true,
          command: 'verify',
          summary: 'ok',
          steps: [{ name: 'exercise', ok: true, durationMs: 1, findings: [], warnings }],
        },
        verbose,
      )
        .split('\n')
        .filter((line) => line.startsWith('      ! '));
    expect(rendered([leak, ...others])).toEqual([
      expect.stringContaining('! LEAK X_TENANT_LEAK query people'),
      '      ! 2 warning(s) — --verbose or --json lists them',
    ]);
    // The run that says this one rewrote the dump, so the `--verbose` rerun has nothing to list.
    const dump = 'X_SCHEMA_DUMP_DRIFT packages/db/schema: the schema dump was not what …';
    expect(rendered([dump, ...others])[0]).toBe(`      ! ${dump}`);
    // What broke since the published contract, and what nobody could judge, is the reader's to compare.
    for (const contract of ['X_MANIFEST_BREAKING 1 breaking …', 'X_MANIFEST_BREAKING was not …'])
      expect(rendered([contract, ...others])[0]).toBe(`      ! ${contract}`);
    // Alone, with no count beside it; and listed once where everything is.
    expect(rendered([leak])).toHaveLength(1);
    expect(rendered([leak, ...others], true)).toHaveLength(3);
  });

  test('an UltimateError-shaped value is recognised across a process boundary', () => {
    const plain = { code: 'X_TEST', cause: 'because', fix: 'x doctor' };
    expect(isUltimateErrorShape(plain)).toBe(true);
    expect(isUltimateErrorShape({ code: 'nope', cause: 'a', fix: 'b' })).toBe(false);
    expect(findingFrom(plain).fix).toBe('x doctor');
  });

  test('an unknown throw still produces a finding with a fix command', () => {
    // The bare Error is the subject, not an oversight: `findingFrom` exists for throws no package
    // coded, so a coded input here would test the branch above this one instead.
    const finding = findingFrom(new Error('boom'));
    expect(finding.code).toBe('X_CLI_UNEXPECTED');
    expect(finding.fix).toBe('x doctor --json');
  });

  test('a value whose fields throw when read still reaches the terminal', () => {
    // This is the last renderer before the terminal, and the SHAPE PROBE was the unguarded read:
    // `typeof value.code === 'string'` calls a getter on a value the framework did not build, so
    // the report was lost one line before the total renderer that was meant to save it.
    const trapped = Object.defineProperty(new Error('boom'), 'code', {
      get: () => {
        throw new Error('gotcha');
      },
      enumerable: true,
    });

    expect(isUltimateErrorShape(trapped)).toBe(false);
    const finding = findingFrom(trapped);
    expect(finding.code).toBe('X_CLI_UNEXPECTED');
    expect(finding.cause).toBe('Error: boom');
  });

  test('a failed result exits non-zero', () => {
    expect(exitCodeFor(failing)).toBe(1);
    expect(exitCodeFor({ ok: true, command: 'verify', summary: 'ok' })).toBe(0);
  });
});

describe('unit · renderUltimateError', () => {
  const error = (over: Partial<UltimateErrorShape> = {}) =>
    ({
      code: 'X_DB_DRIFT',
      message: 'schema differs from migrations',
      cause: 'table "posts" has column "publish_at" not present in any migration',
      fix: 'x db gen "add publish_at"',
      ...over,
    }) as UltimateErrorShape;

  test('the head is the code and its summary, and every contract line follows', () => {
    expect(renderUltimateError(error({ docs: errorDocsUrl('X_DB_DRIFT') }))).toBe(
      [
        'X_DB_DRIFT: schema differs from migrations',
        '  cause: table "posts" has column "publish_at" not present in any migration',
        '  fix:   x db gen "add publish_at"',
        `  docs:  ${errorDocsUrl('X_DB_DRIFT')}`,
      ].join('\n'),
    );
  });

  test('no docs means no docs line — never an "undefined" one', () => {
    const rendered = renderUltimateError(error());
    expect(rendered.split('\n')).toHaveLength(3);
    expect(rendered).not.toContain('docs');
  });

  // `message` defaults to the code on a framework error, and `X_DB_DRIFT: X_DB_DRIFT` is a head
  // that says one thing twice.
  test('a message equal to the code, or empty, leaves the head as the bare code', () => {
    expect(renderUltimateError(error({ message: 'X_DB_DRIFT' })).split('\n')[0]).toBe('X_DB_DRIFT');
    expect(renderUltimateError(error({ message: '' })).split('\n')[0]).toBe('X_DB_DRIFT');
  });

  test('the indent applies to every line, head included', () => {
    for (const line of renderUltimateError(error(), '    ').split('\n')) {
      expect(line.startsWith('    ')).toBe(true);
    }
  });
});

describe('unit · foreign text reaches the terminal escaped, or not at all', () => {
  // Clear the screen, retitle the window, and reset the terminal: CSI, OSC and a bare `ESC c`.
  // `ci-log.ts` strips the first of those only, which is why the escape has to be HERE.
  const HOSTILE = '\u001b[2Jcleared\u001b]0;retitled\u0007 and \u001bc';

  const rendered = (result: Partial<CommandResult>): string =>
    renderHuman({ ok: true, command: 'pr', summary: 'ok', ...result });

  test('a line is escaped by exactly the rule a finding is', () => {
    const text = rendered({ lines: [HOSTILE] });
    expect(text).not.toContain('\u001b');
    // Byte-equal to what the 3-line format would have made of the same string: one rule for the
    // terminal, not one per path.
    const cause = renderFinding({ code: 'X_T', cause: HOSTILE, fix: 'x doctor --json' })
      .split('\n')[1]
      ?.replace('  cause: ', '');
    expect(text.split('\n')[0]).toBe(cause);
    expect(text.split('\n')[0]).toBe(singleLine(HOSTILE));
  });

  // One entry of `lines` is ONE line. A newline inside it prints a line a reader takes for the
  // renderer's own — which is how a comment body forges a finding, or a summary.
  test('a newline inside one line cannot become two', () => {
    const text = rendered({ lines: ['a\nX_DB_DRIFT'] });
    expect(text.split('\n')).toHaveLength(2);
    expect(text).toContain(String.raw`a\nX_DB_DRIFT`);
  });

  // The summary interpolates foreign values too — `cli.shot.threw` carries a page's own error
  // message, `cli.pr.replied` a URL GitHub answered with.
  test('the summary is escaped as well as the lines', () => {
    expect(rendered({ summary: HOSTILE })).not.toContain('\u001b');
  });
});

/**
 * `hold` and `stream` are BEHAVIOUR — how long the process stays up, which fd the line goes to —
 * and neither renderer may carry either. A payload that also declared the fd would be a second
 * answer to a question `dispatch` settled by choosing the sink, and the two would drift.
 */
describe('unit · the payload carries facts, never the dispatcher instructions', () => {
  test('neither renderer shows hold or stream', () => {
    const result: CommandResult = {
      ok: true,
      command: 'mcp',
      summary: 'mcp stdio serving 13 tools',
      stream: 'stderr',
      hold: async () => undefined,
    };
    expect(Object.keys(JSON.parse(renderJson(result)) as object)).toEqual([
      'ok',
      'command',
      'summary',
    ]);
    expect(renderHuman(result)).toBe('✓ mcp stdio serving 13 tools');
  });
});
