// What one preflight step makes of a script's exit, its document and its output, and the cheap ratchets
// that answer from one process.

import { describe, expect, test } from 'bun:test';
import { unitsThatFit } from '../packages/cli/src/heavy-ledger';
import { result } from './preflight-fixture';
import { PREFLIGHT_RERUN_EACH, preflightSteps } from './preflight-plan';
import { reservationOf, runCheap, runStep, scriptDocument } from './preflight-step';

describe('a step', () => {
  test('scriptDocument finds the document among stderr noise, and refuses a non-document', () => {
    expect(scriptDocument('warn: x\n{"ok":true,"findings":[]}')).toEqual({
      ok: true,
      findings: [],
    });
    expect(scriptDocument('{"ok":"yes"}')).toBeUndefined();
    expect(scriptDocument('{"ok":tru')).toBeUndefined();
    expect(scriptDocument('nothing')).toBeUndefined();
  });

  test('a coverage step waits for all the gate it starts takes, a single test process does not', () => {
    const steps = preflightSteps({ touched: ['cli'], moved: ['packages/cli/src/new.ts'] });
    const [coverage, graph] = ['coverage cli', 'serve-graph'].map((name) =>
      steps.find((step) => step.name === name),
    );
    if (coverage === undefined || graph === undefined) return expect.unreachable('not planned');
    const held = reservationOf(coverage);
    // The width it reserves is the width it is told to take.
    expect(coverage.command.join(' ')).toContain(`--jobs ${String(held.units)} `);
    const besideAnother = {
      capacityMb: held.baseMb + held.units * held.unitMb,
      usedMb: held.baseMb + held.unitMb,
    };
    expect(unitsThatFit({ ...held, ...besideAnother })).toBe(0);
    expect(unitsThatFit({ ...reservationOf(graph), ...besideAnother })).toBeGreaterThan(0);
  });

  test('a red script with no finding, a crash and a red test each still name a finding', async () => {
    const [script] = preflightSteps({ touched: [], moved: [] });
    if (script === undefined) return expect.unreachable('no step planned');
    const quiet = await runStep('/', script, async () => result('{"ok":false,"findings":[]}', 1));
    expect(quiet.findings.map((finding) => finding.code)).toEqual(['X_PREFLIGHT_STEP_FAILED']);
    const crash = await runStep('/', script, async () => result('SyntaxError', 1));
    expect(crash.ok).toBe(false);
    expect(crash.findings[0]?.fix).toBe('bun run scripts/fix-prose.ts');
    const graph = preflightSteps({ touched: [], moved: ['packages/a/src/b.ts'] }).at(-1);
    if (graph === undefined) return expect.unreachable('no serve-graph step planned');
    expect((await runStep('/', graph, async () => result('1 fail', 1))).ok).toBe(false);
    expect((await runStep('/', graph, async () => result('1 pass'))).findings).toEqual([]);
  });

  // Pasted, a name with a `;` in it ran what stood after it.
  test('each word of the command a finding prints is one word to a shell', async () => {
    const path = './packages/db/src/a; touch owned $(id).test.ts';
    const rerun = { paths: [path], skipped: 0 };
    const step = preflightSteps({ touched: ['db'], moved: [], rerun }).at(-1);
    if (step === undefined) return expect.unreachable('no rerun planned');
    const red = await runStep('/', step, async () => result('(fail) x [1ms]', 1));
    expect(red.findings[0]?.fix).toBe(
      `bun test --rerun-each ${String(PREFLIGHT_RERUN_EACH)} '${path}'`,
    );
  });

  test('a green verdict of a process that ended with an error is no green step', async () => {
    const [script] = preflightSteps({ touched: [], moved: [] });
    if (script === undefined) return expect.unreachable('no step planned');
    const step = await runStep('/', script, async () =>
      result('{"ok":true,"findings":[]}\nerror: out of memory', 134),
    );
    expect(step.ok).toBe(false);
    expect(step.findings.map((finding) => finding.code)).toEqual(['X_PREFLIGHT_STEP_FAILED']);
    expect(step.findings[0]?.cause).toStartWith('fix-prose exited 134 after a green verdict: ');
  });

  test('a red test run names the tests that failed, each once, never only how many', async () => {
    const rerun = { paths: ['./packages/db/src/a.test.ts'], skipped: 0 };
    const step = preflightSteps({ touched: ['db'], moved: [], rerun }).at(-1);
    if (step === undefined) return expect.unreachable('no rerun planned');
    const failed = Array.from(
      { length: 7 },
      (_, at) => `(fail) case ${String(at)} [${String(at)}.10ms]`,
    );
    const said = ['(pass) fine', ...failed, '(fail) case 0 [9.99ms]', ' 8 fail', 'Ran 9 tests.'];
    const red = await runStep('/', step, async () => result(said.join('\n'), 1));
    expect(red.findings[0]?.cause).toEndWith(
      'exited 1: case 0; case 1; case 2; case 3; case 4 … and 2 more',
    );
  });

  // A finding is pasted into a thread or an agent's context: what a run printed is cut of its
  // credentials whole, before a case's name or the last lines are taken from it.
  test('no finding repeats a credential the run printed', async () => {
    const secret = 'sk-live-4f9a81c2';
    const rerun = { paths: ['./packages/db/src/a.test.ts'], skipped: 0 };
    const step = preflightSteps({ touched: ['db'], moved: [], rerun }).at(-1);
    const [script] = preflightSteps({ touched: [], moved: [] });
    if (step === undefined || script === undefined) return expect.unreachable('no step planned');
    const named = `(fail) connect API_KEY=${secret} [1.00ms]\n 1 fail\nRan 1 test.\ndone`;
    const last = `connect postgres://app:${secret}@db/app`;
    const runs = [
      await runStep('/', step, async () => result(named, 1)),
      await runStep('/', script, async () => result(last, 1)),
      await runStep('/', script, async () => ({ ...result(last, 1), code: null, timedOut: true })),
    ];
    for (const { findings } of runs) {
      expect(findings[0]?.cause).toContain('[redacted]');
      expect(JSON.stringify(findings)).not.toContain(secret);
    }
  });

  test('a step killed at its own limit says so: its name, the limit, the last it printed', async () => {
    const [script] = preflightSteps({ touched: [], moved: [] });
    if (script === undefined) return expect.unreachable('no step planned');
    let asked = 0;
    const killed = await runStep('/', script, async (_command, options) => {
      asked = options.timeoutMs;
      return {
        ...result('scanning\npackages/cli/src/a.ts'),
        ok: false,
        code: null,
        timedOut: true,
      };
    });
    expect(asked).toBe(script.timeoutMs);
    expect(killed.findings[0]?.code).toBe('X_SPAWN_TIMED_OUT');
    expect(killed.findings[0]?.cause).toBe(
      `fix-prose did not finish within ${String(script.timeoutMs)} ms and was killed; the last it printed: scanning / packages/cli/src/a.ts`,
    );
    // Also when it had printed its verdict and then hung: what it still did, nobody saw.
    const green = { ...result('{"ok":true,"findings":[]}', 1), code: null, timedOut: true };
    const hung = await runStep('/', script, async () => green);
    expect([hung.ok, hung.findings[0]?.code]).toEqual([false, 'X_SPAWN_TIMED_OUT']);
  });
});

// One owner for every repository: each is removed after the git that ran in it.
describe('the cheap ratchets, in one process', () => {
  const own = preflightSteps({ touched: [], moved: [] }).filter((step) => !step.heavy);
  const document = (script: string, findings: readonly unknown[] = []) =>
    JSON.stringify({ ok: findings.length === 0, script, summary: '', findings, data: { ms: 7 } });
  const finding = { code: 'X_FIX_PROSE', cause: 'c', fix: 'f', at: 'packages/cli/src/a.ts:1' };

  test('one command answers for all of them, each with its own verdict, time and findings', async () => {
    const ran: string[] = [];
    const steps = await runCheap('/', own, async (command) => {
      ran.push(command.join(' '));
      const lines = own.map(({ name }) => document(name, name === 'fix-prose' ? [finding] : []));
      return result(`warn: noise\n${lines.join('\n')}`);
    });
    expect(ran).toEqual([
      `bun run scripts/preflight-ratchets.ts ${own.map((step) => step.name).join(' ')}`,
    ]);
    expect(steps.map((step) => [step.name, step.ok, step.ms])).toEqual(
      own.map((step) => [step.name, step.name !== 'fix-prose', 7]),
    );
    expect(steps[0]?.findings).toEqual([finding]);
  });

  // The batch exits 1 for a red check. For anything else it says no word of, none of it is believed.
  test('an exit the verdicts do not explain has each of them run alone', async () => {
    const asked = async (lines: readonly string[], code: number): Promise<number> => {
      let alone = 0;
      await runCheap('/', own, async (command) => {
        if (command.includes('scripts/preflight-ratchets.ts'))
          return result(lines.join('\n'), code);
        alone += 1;
        return result('{"ok":true,"findings":[]}');
      });
      return alone;
    };
    const green = own.map(({ name }) => document(name));
    expect(await asked(green, 0)).toBe(0);
    expect(await asked(green, 1)).toBe(own.length);
    // Explained: by the one that is red, and by the one that gave no verdict.
    expect(await asked([document('fix-prose', [finding]), ...green.slice(1)], 1)).toBe(0);
    expect(await asked(green.slice(1), 1)).toBe(1);
  });

  test('one it did not answer for is run alone, so a crash keeps its own finding', async () => {
    const ran: string[] = [];
    const steps = await runCheap('/', own, async (command) => {
      ran.push(command.join(' '));
      if (!command.includes('scripts/preflight-ratchets.ts')) return result('SyntaxError', 1);
      return result(
        own.flatMap(({ name }) => (name === 'node-imports' ? [] : document(name))).join('\n'),
      );
    });
    expect(ran.slice(1)).toEqual(['bun run scripts/node-imports.ts --json']);
    const alone = steps.find((step) => step.name === 'node-imports');
    expect(alone?.findings.map((one) => one.code)).toEqual(['X_PREFLIGHT_STEP_FAILED']);
    expect(steps.map((step) => step.name)).toEqual(own.map((step) => step.name));
  });

  // A batch killed at its deadline answers for none of them: one after another they took as long as
  // all twelve together, and preflight had always run four at a time.
  test('those it did not answer for run four at a time, and are told in plan order', async () => {
    let running = 0;
    let most = 0;
    const told: string[] = [];
    const steps = await runCheap(
      '/',
      own,
      async (command) => {
        if (command.includes('scripts/preflight-ratchets.ts')) return result(document('test-slow'));
        running += 1;
        most = Math.max(most, running);
        // The later in the plan, the sooner it ends.
        const at = own.findIndex((step) => command.includes(`scripts/${step.name}.ts`));
        for (let turn = own.length - at; turn > 0; turn -= 1) await Promise.resolve();
        running -= 1;
        return result('{"ok":true,"findings":[]}');
      },
      (step) => {
        told.push(step.name);
        return step;
      },
    );
    expect(most).toBe(4);
    expect(told).toEqual(own.map((step) => step.name));
    expect(steps.map((step) => step.name)).toEqual(told);
    expect(steps.every((step) => step.ok)).toBe(true);
  });

  test('a document that is red and names nothing is not believed: its own run answers', async () => {
    const ran: string[] = [];
    const steps = await runCheap('/', own, async (command) => {
      ran.push(command.join(' '));
      if (!command.includes('scripts/preflight-ratchets.ts'))
        return result(document('fix-prose', [finding]), 1);
      const silent = '{"ok":false,"script":"fix-prose","findings":[]}';
      return result([silent, ...own.slice(1).map(({ name }) => document(name))].join('\n'), 1);
    });
    expect(ran.slice(1)).toEqual(['bun run scripts/fix-prose.ts --json']);
    expect(steps[0]).toEqual({ name: 'fix-prose', ok: false, ms: 5, findings: [finding] });
    expect(steps.slice(1).every((step) => step.ok)).toBe(true);
  });
});
