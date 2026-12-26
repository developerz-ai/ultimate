// A fixture's verdict, from `x upgrade --json` as the CLI prints it: green only when the hop's gate
// is, and every file left to a human named — a red step's file, a stale or withheld guard, a
// Bun-floor site to confirm, a codemod's skip — because the bar is zero hand edits.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { ciCheckoutWarnings } from '../packages/cli/src/doctor-ci-checkout';
import { CI_WORKFLOW_PATH, githubFiles } from '../packages/cli/src/templates/github/ci.yml';
import { CONTRACT_BASE_STEP } from '../packages/cli/src/templates/github/ci-scope';
import { names } from '../packages/cli/src/templates/naming';
import { tempTree } from '../packages/testing/src/temp-tree';
import { TEMPLATE_CODEMOD_ROWS } from './template-codemods-rows';
import type { FixtureRun } from './upgrade-fixtures-findings';
import { fixtureFindings, fixtureLines, reproduceFixture } from './upgrade-fixtures-findings';
import {
  ADVICE_NOT_OWED,
  commandDocument,
  readCodemods,
  readHop,
} from './upgrade-fixtures-verdict';

const GREEN = {
  ok: true,
  command: 'upgrade',
  summary: '31.4.0 -> 31.27.0: the gate is green',
  data: {
    from: '31.4.0',
    to: '31.27.0',
    bun: { manual: [] },
    guards: { differs: [], missing: [] },
    doctorWarnings: [],
    advice: [],
    verify: { ok: true, summary: '20 of 21 steps passed', failed: [], findings: [] },
  },
};

const withData = (data: Record<string, unknown>, ok = true) => ({
  ...GREEN,
  ok,
  data: { ...GREEN.data, ...data },
});

const fixture = (hop: unknown, extra: Partial<FixtureRun> = {}): FixtureRun => {
  const reading = readHop(hop);
  return {
    version: '31.4.0',
    dir: '/tmp/f/fxapp',
    before: null,
    ...(reading === undefined ? {} : { hop: reading }),
    wrote: ['package.json', 'bun.lock'],
    after: null,
    drift: null,
    ms: 1000,
    stages: { hop: 1000 },
    ...extra,
  };
};

describe('commandDocument', () => {
  test('reads the command document past the heartbeat and step lines that are JSON too', () => {
    const output = [
      JSON.stringify(GREEN),
      '{"upgrade":"verify"}',
      'x upgrade: still in verify (36s)',
      '{"step":"lint","ok":true}',
    ].join('\n');
    expect(commandDocument(output, 'upgrade')?.['summary']).toBe(GREEN.summary);
    expect(commandDocument(output, 'verify')).toBeUndefined();
    expect(commandDocument('not json', 'upgrade')).toBeUndefined();
  });
});

describe('a hop', () => {
  test('green with nothing owed raises no finding', () => {
    expect(fixtureFindings(fixture(GREEN))).toEqual([]);
  });

  test('a red gate is X_UPGRADE_FIXTURE_RED, and the file a red step names is a required edit', () => {
    const red = withData(
      {
        verify: {
          ok: false,
          summary: '19 of 21',
          failed: ['typecheck'],
          findings: [
            {
              step: 'typecheck',
              code: 'X_TYPECHECK_FAILED',
              cause: 'TS2307',
              fix: 'x',
              at: 'apps/web/app/auth.ts',
            },
          ],
        },
      },
      false,
    );
    const findings = fixtureFindings(fixture(red));
    expect(findings.map((one) => one.code)).toEqual([
      'X_UPGRADE_FIXTURE_RED',
      'X_UPGRADE_FIXTURE_HAND_STEP',
    ]);
    expect(findings[0]?.cause).toContain('typecheck');
    expect(findings[1]?.cause).toContain('apps/web/app/auth.ts');
    expect(findings[0]?.fix).toBe(reproduceFixture('31.4.0'));
  });

  test('an exit code of 1 under a document whose gate says ok is never rounded up to green', () => {
    expect(readHop({ ...GREEN, ok: false })?.green).toBe(false);
  });

  test('green, and a stale guard, a withheld guard and a Bun site to confirm are still owed', () => {
    const owed = withData({
      guards: {
        differs: [{ name: 'bare-error', refresh: 'x g guard bare-error --force' }],
        missing: [{ name: 'repo-unbounded', add: 'x g guard repo-unbounded' }],
        installed: ['unbounded-fanout'],
      },
      bun: { manual: [{ path: 'docker/Dockerfile', why: 'a digest pins a floating tag' }] },
      doctorWarnings: [
        { code: 'X_VERIFY_STEP_UNFLOORED', cause: 'e2e', fix: 'x', at: 'x.verify.json' },
        // Raised before the hop installed it: answered, so never owed.
        {
          code: 'X_SHIPPED_GUARD_MISSING',
          cause: 'absent',
          fix: 'x',
          at: 'guards/unbounded-fanout.ts',
        },
      ],
    });
    const steps = readHop(owed)?.handSteps ?? [];
    expect(steps.map((step) => [step.path, step.source, step.required])).toEqual([
      ['guards/bare-error.ts', 'guards:differs', false],
      ['guards/repo-unbounded.ts', 'guards:missing', false],
      ['docker/Dockerfile', 'bun:manual', false],
      ['x.verify.json', 'doctor', false],
    ]);
    const findings = fixtureFindings(fixture(owed));
    expect(findings.map((one) => one.code)).toEqual(['X_UPGRADE_FIXTURE_HAND_STEP']);
    expect(findings[0]?.cause).toContain('4 item(s)');
  });

  // The row in `ADVICE_NOT_OWED` is held to the warning itself, raised here over the workflow `x new`
  // wrote before the step existed: one that changes its code or its place is a hand step again.
  test('the advice an unedited workflow raises is told and not owed', async () => {
    const tree = tempTree('x-fixture-advice-');
    try {
      const older = String(
        githubFiles(names('fxapp')).find((file) => file.path === CI_WORKFLOW_PATH)?.contents,
      ).replace(CONTRACT_BASE_STEP, '');
      await Bun.write(join(tree.path, CI_WORKFLOW_PATH), older);
      await Bun.write(join(tree.path, 'x.manifest.json'), '{}');
      await Bun.write(join(tree.path, 'package.json'), '{"scripts":{"verify":"x verify"}}');
      const advice = await ciCheckoutWarnings(tree.path);
      expect(advice).toHaveLength(1);
      const run = fixture(withData({ advice }));
      expect(run.hop?.handSteps).toEqual([]);
      expect(fixtureFindings(run)).toEqual([]);
      expect(fixtureLines(run).filter((line) => line.includes('advice'))).toEqual([
        expect.stringContaining(CI_WORKFLOW_PATH),
      ]);
    } finally {
      await tree.dispose();
    }
  });

  test.each([
    ['another file', { code: 'X_MANIFEST_BREAKING', at: 'docker/Dockerfile' }],
    ['another code', { code: 'X_ENV_NAME_RESERVED', at: '.github/workflows/ci.yml' }],
    ['no file at all', { code: 'X_MANIFEST_BREAKING' }],
  ])('advice nobody wrote a reason for is a hand step: %s', (_name, one) => {
    const owed = withData({ advice: [{ ...one, cause: 'c', fix: 'f' }] });
    expect(fixtureFindings(fixture(owed)).map((finding) => finding.code)).toEqual([
      'X_UPGRADE_FIXTURE_HAND_STEP',
    ]);
  });

  test('what x upgrade calls a doctor warning is owed, whatever the advice table says', () => {
    const at = '.github/workflows/ci.yml';
    const warned = withData({
      doctorWarnings: [{ code: 'X_MANIFEST_BREAKING', cause: 'c', fix: 'f', at }],
    });
    expect(fixtureFindings(fixture(warned))).toHaveLength(1);
  });

  test('each reason in the table is one the template rows give for the same file', () => {
    expect(ADVICE_NOT_OWED.length).toBeGreaterThan(0);
    for (const { path } of ADVICE_NOT_OWED) {
      const reasons = TEMPLATE_CODEMOD_ROWS.filter((row) => row.template === path && 'none' in row);
      expect(reasons).not.toEqual([]);
    }
  });

  test('a refusal names its code; no document at all says so with the output tail', () => {
    const refused = {
      ok: false,
      command: 'upgrade',
      summary: 'command failed',
      findings: [{ code: 'X_UPGRADE_DIRTY_TREE', cause: '1 change', fix: 'git status' }],
    };
    expect(fixtureFindings(fixture(refused))[0]?.cause).toContain('X_UPGRADE_DIRTY_TREE');
    const none = fixtureFindings(fixture(undefined, { hopOutput: 'Segmentation fault' }));
    expect(none[0]?.code).toBe('X_UPGRADE_FIXTURE_RED');
    expect(none[0]?.cause).toContain('Segmentation fault');
  });

  test('a green hop that a standalone x verify then finds red is red', () => {
    const after = { green: false, summary: 'lint red' };
    expect(fixtureFindings(fixture(GREEN, { after }))[0]?.cause).toContain('lint red');
  });

  test('a fixture that never reached its hop is X_UPGRADE_FIXTURE_UNBUILT, and only that', () => {
    const unbuilt = fixture(undefined, {
      unbuilt: { stage: 'setup', output: 'bun install failed' },
    });
    const findings = fixtureFindings(unbuilt);
    expect(findings.map((one) => one.code)).toEqual(['X_UPGRADE_FIXTURE_UNBUILT']);
    expect(findings[0]?.cause).toContain('setup');
    expect(fixtureLines(unbuilt)[0]).toContain('unbuilt at setup');
  });
});

describe('codemods', () => {
  test('absent is null — the engine did not report — and a skip is a file owed', () => {
    expect(readCodemods(undefined)).toBeNull();
    const list = [
      { id: 'authenticator', changed: ['a.ts'], skipped: [{ path: 'b.ts', reason: 'app-edited' }] },
    ];
    expect(readCodemods(list)).toEqual([
      { id: 'authenticator', changed: ['a.ts'], skipped: [{ path: 'b.ts', reason: 'app-edited' }] },
    ]);
    expect(readCodemods({ applied: list })?.[0]?.id).toBe('authenticator');
    const steps = readHop(withData({ codemods: list }))?.handSteps ?? [];
    expect(steps).toEqual([
      { path: 'b.ts', source: 'codemod:authenticator', why: 'app-edited', required: false },
    ]);
    expect(fixtureLines(fixture(withData({ codemods: list })))).toContain(
      '    codemods: authenticator (1 changed, 1 skipped)',
    );
  });
});
