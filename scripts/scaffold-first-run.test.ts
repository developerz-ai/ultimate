import { describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no path API; the expected binary path is spelt the way the host spells it.
import { join, resolve } from 'node:path';
import { GENERATORS } from '@ultimat3/cli';
import type { RunResult } from './lib/run';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import type { FirstRunStep, Runner } from './scaffold-first-run';
import {
  appBin,
  firstRunFindings,
  firstRunLines,
  firstRunPlan,
  generatorName,
  INVITE_FILE,
  runFirstRun,
  SOLO_SLICE_FILES,
  stepFinding,
  verdict,
} from './scaffold-first-run';
import { SETUP_TEMPLATE, setupSteps } from './setup-commands';

// Reads the real tree, so it runs on the repo-scan backstop rather than Bun's 5000ms
// default — see `REPO_SCAN_TIMEOUT_MS`. A backstop, not an assertion: nothing here is meant
// to take minutes, and a test that does has hung.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

/** A clean generator run's `--json` verdict: no table declared, so no `next`. */
const QUIET_VERDICT = JSON.stringify({ ok: true, command: 'g', data: { files: [] } });

/** The child env a sweep hands every command: the allowlist, never this process's. */
const ENV = { PATH: '/usr/bin', HOME: '/home/runner' };

const result = (over: Partial<RunResult> = {}): RunResult => ({
  command: ['x', 'g', 'route', 'smoke-route'],
  code: 0,
  ok: true,
  output: QUIET_VERDICT,
  durationMs: 1,
  timedOut: false,
  ...over,
});

const fakeRunner = (
  seen: string[][],
  fail: (command: readonly string[]) => boolean = () => false,
): Runner => {
  return async (command, _options) => {
    seen.push([...command]);
    return fail(command)
      ? result({ command, code: 1, ok: false, output: 'X_CLI_UNEXPECTED: nope' })
      : result({ command });
  };
};

/** The commands `bun run setup` owns, so this plan may not re-spell one. Pinned to the template. */
const SETUP_OWNS = ['db migrate', 'db seed', 'manifest'] as const;

/**
 * The planned steps among `wanted`, in plan order. Deliberately not `indexOf`: it answers -1 for a
 * step the plan does not hold, and -1 is below every real index — so a pairwise ordering assertion
 * passes for a plan missing the very step it claims to order (measured: dropping `db gen generated`
 * from `firstRunPlan` left `indexOf(…) < indexOf(…)` GREEN, on the test whose whole subject it is).
 * Compared with `toEqual`, presence, order and multiplicity are one assertion.
 */
const stepsAmong = (wanted: readonly string[]): readonly string[] =>
  firstRunPlan()
    .map((step) => step.name)
    .filter((name) => wanted.includes(name));

describe('firstRunPlan', () => {
  // The defect was four of THIRTEEN generators, so a sample would likely have missed it. This is
  // what makes a new generator covered the day it lands.
  // was: "invokes every generator the CLI registry declares, exactly once"
  // `action`/`mutator` need a `--feature` since 31.40.0, so they run only as named steps: every kind
  // is still reached, and every bare step is still one per kind.
  test('invokes every generator the CLI registry declares, each bare step once', () => {
    const plan = firstRunPlan();
    const reached = new Set(
      plan.filter((step) => step.args[0] === 'g').map((step) => step.args[1]),
    );
    expect([...reached].sort()).toEqual([...GENERATORS].sort());
    const bare = plan
      .filter((step) => step.name === `g ${step.args[1]}`)
      .map((step) => step.args[1]);
    expect(new Set(bare).size).toBe(bare.length);
  });

  // An app has one sign-in and names it by a flag, never a `<name>`: `g sign-in smoke-sign-in` is
  // X_CLI_BAD_FLAG, so the sweep's own step would be the red.
  test('sign-in runs as its password shape, with no name', () => {
    const step = firstRunPlan().find((one) => one.name === 'g sign-in');
    expect(step?.args).toEqual(['g', 'sign-in', '--password', '--json']);
  });

  // `--shape dashboard` is born signed in; a second sign-in is a conflict on every file it writes.
  test('an app that already has its sign-in is swept without one, and nothing else is dropped', () => {
    const names = (signedIn: boolean) => firstRunPlan({ signedIn }).map((step) => step.name);
    expect(names(true)).not.toContain('g sign-in');
    expect(names(false).filter((name) => name !== 'g sign-in')).toEqual(names(true));
  });

  // `--shape saas` runs `x g invite` at birth; a second invite is a conflict on `invite.ts`.
  test('an app that already has its member invite is swept without one, and nothing else is dropped', () => {
    const names = (invited: boolean) => firstRunPlan({ invited }).map((step) => step.name);
    expect(names(true)).not.toContain('g invite');
    expect(names(false)).toContain('g invite');
    expect(names(false).filter((name) => name !== 'g invite')).toEqual(names(true));
    expect(INVITE_FILE).toBe('apps/web/app/auth/invite.ts');
  });

  // One chart per app, named by its Chart.yaml: a `<name>` is X_CLI_BAD_FLAG, like sign-in's.
  test('chart-alerts and chart-dashboard run with no name', () => {
    const step = firstRunPlan().find((one) => one.name === 'g chart-alerts');
    expect(step?.args).toEqual(['g', 'chart-alerts', '--json']);
    const dashboard = firstRunPlan().find((one) => one.name === 'g chart-dashboard');
    expect(dashboard?.args).toEqual(['g', 'chart-dashboard', '--json']);
  });

  // A read never creates its table (`X_FEATURE_REQUIRED`), so each needs a slice to read, and one
  // named before the step that writes it would be the sweep's own red.
  test('a read runs into the resource slice, after the step that writes it', () => {
    const names = firstRunPlan().map((step) => step.name);
    for (const kind of ['query', 'backfill', 'export-rows', 'import-rows']) {
      const step = firstRunPlan().find((one) => one.name === `g ${kind}`);
      expect(step?.args).toContain('--feature');
      expect(step?.args).toContain(generatorName('resource'));
      expect(names.indexOf('g resource')).toBeGreaterThanOrEqual(0);
      expect(names.indexOf('g resource')).toBeLessThan(names.indexOf(`g ${kind}`));
    }
  });

  // D1 and D11: the two shapes a bare `g <kind>` never reaches, gated by the check after this sweep.
  test('an action and a mutator go into an author-policy slice and a single-tenant one', () => {
    const named = firstRunPlan().map((step) => step.name);
    for (const kind of ['action', 'mutator']) {
      expect(named).toContain(`g ${kind} --feature smoke-resource`);
      expect(named).toContain(`g ${kind} --feature smoke-solo`);
    }
    const entity = SOLO_SLICE_FILES['apps/web/app/smoke-solo/entity.ts'] ?? '';
    expect(entity).toContain("entity('smoke_solos'");
    expect(entity).not.toContain('orgId');
    expect(entity).not.toContain('tenant:');
  });

  /**
   * The duplication this file's own subject used to be. `bun run setup` — `bin/setup.ts`, written
   * by `templates/scaffold-bin.ts` and RUN by `scripts/scaffold-gate.ts` — migrates, seeds and
   * writes the manifest; this plan re-spelled the first and the third, so CI ran an approximation
   * of a script nobody executed. Derived from the template's bytes (through the same reader the
   * docs rule uses) in both directions, so neither a command leaving the script nor a command
   * coming back here is a silent change.
   */
  test('re-spells no command bun run setup already runs', async () => {
    const steps = setupSteps(await Bun.file(`${repoRoot()}/${SETUP_TEMPLATE}`).text()).map(
      (step) => step.id,
    );
    for (const command of SETUP_OWNS) {
      expect(steps, `bun run setup no longer runs \`x ${command}\``).toContain(`x ${command}`);
      const respelled = firstRunPlan().filter((step) => step.args.join(' ').startsWith(command));
      expect(
        respelled.map((step) => step.name),
        `${command} is bun run setup's line`,
      ).toEqual([]);
    }
  });

  // The migration is the generator's own `next` (`runFirstRun` follows it), never a line here: a
  // hard-coded `db gen` is how the first-hour bench and this sweep came to disagree with what `x g`
  // tells its author, and how a generator that forgot its `next` would go unseen.
  test('spells no database command — every one is a generator’s next', () => {
    expect(firstRunPlan().filter((step) => step.args[0] === 'db')).toEqual([]);
    expect(stepsAmong(['db gen generated'])).toEqual([]);
  });

  test('every step is named distinctly, so a red run says which one', () => {
    const names = firstRunPlan().map((step) => step.name);
    expect(new Set(names).size).toBe(names.length);
  });

  test('every step passes --json, so its failure is machine-readable', () => {
    for (const step of firstRunPlan()) expect(step.args).toContain('--json');
  });
});

test('generatorName flattens the colon a kind may carry and a path segment may not', () => {
  expect(generatorName('admin:page')).toBe('smoke-admin-page');
  expect(generatorName('route')).toBe('smoke-route');
});

describe('runFirstRun', () => {
  test('runs the app’s own x, never the checkout’s', async () => {
    const seen: string[][] = [];
    await runFirstRun(
      '/tmp/demoapp',
      [{ name: 'db migrate', args: ['db', 'migrate'] }],
      fakeRunner(seen),
      ENV,
    );
    expect(seen).toEqual([['/tmp/demoapp/node_modules/.bin/x', 'db', 'migrate']]);
  });

  // Four broken generators must come back as four findings in one run, not four CI rounds.
  test('keeps going past a failure so every broken step is reported at once', async () => {
    const seen: string[][] = [];
    const steps: readonly FirstRunStep[] = [
      { name: 'g action', args: ['g', 'action', 'a'] },
      { name: 'g query', args: ['g', 'query', 'q'] },
      { name: 'g route', args: ['g', 'route', 'r'] },
    ];
    const outcomes = await runFirstRun(
      '/tmp/demoapp',
      steps,
      fakeRunner(seen, (command) => command[2] !== 'route'),
      ENV,
    );
    expect(seen).toHaveLength(3);
    const findings = firstRunFindings('/tmp/demoapp', outcomes);
    expect(findings).toHaveLength(2);
    expect(findings.map((finding) => finding.cause.split(' exited')[0])).toEqual([
      'g action',
      'g query',
    ]);
  });

  test('runs each generator’s own next commands right after it, in its order', async () => {
    const seen: string[][] = [];
    const next = ['bunx x db gen "create smoke_resources"', 'bunx x db migrate'];
    const runner: Runner = async (command) => {
      seen.push([...command]);
      return command[2] === 'resource'
        ? result({ command, output: JSON.stringify({ ok: true, command: 'g', data: { next } }) })
        : result({ command });
    };
    const outcomes = await runFirstRun(
      '/tmp/demoapp',
      [
        { name: 'g resource', args: ['g', 'resource', 'smoke-resource', '--json'] },
        { name: 'g route', args: ['g', 'route', 'smoke-route', '--json'] },
      ],
      runner,
      ENV,
    );
    expect(seen.map((command) => command.slice(1).join(' '))).toEqual([
      'g resource smoke-resource --json',
      'x x db gen create smoke_resources',
      'x x db migrate',
      'g route smoke-route --json',
    ]);
    expect(outcomes.map((outcome) => outcome.step.name)).toEqual([
      'g resource',
      "g resource → bun x x db gen 'create smoke_resources'",
      'g resource → bun x x db migrate',
      'g route',
    ]);
  });

  test('a next x verify or x dev is skipped — another step runs each; every other verb runs', async () => {
    const seen: string[][] = [];
    const next = [
      'bun install',
      'bunx x db gen "create smoke_apps"',
      'bunx x verify --changed --dirty',
      'bunx x verify --only budgets',
      'bunx x dev',
      'bunx x db seed',
    ];
    const runner: Runner = async (command) => {
      seen.push([...command]);
      return command[2] === 'app'
        ? result({ command, output: JSON.stringify({ ok: true, command: 'g', data: { next } }) })
        : result({ command });
    };
    await runFirstRun(
      '/tmp/demoapp',
      [{ name: 'g app', args: ['g', 'app', 'smoke-app', '--json'] }],
      runner,
      ENV,
    );
    expect(seen.slice(1).map((command) => command.join(' '))).toEqual([
      'bun install',
      'bun x x db gen create smoke_apps',
      'bun x x db seed',
    ]);
  });

  test('a generator whose verdict cannot be read is a finding, not "nothing to run"', async () => {
    const runner: Runner = async (command) => result({ command, output: '✓ wrote 3 file(s)' });
    const outcomes = await runFirstRun(
      '/tmp/demoapp',
      [{ name: 'g route', args: ['g', 'route', 'smoke-route', '--json'] }],
      runner,
      ENV,
    );
    const findings = firstRunFindings('/tmp/demoapp', outcomes);
    expect(findings.map((finding) => finding.cause.split(' exited')[0])).toEqual(['g route next']);
  });

  test('every command runs in the env it is handed, never this process’s', async () => {
    const envs: unknown[] = [];
    const runner: Runner = async (command, options) => {
      envs.push(options.env);
      return result({ command });
    };
    await runFirstRun(
      '/tmp/demoapp',
      [{ name: 'g route', args: ['g', 'route', 'smoke-route', '--json'] }],
      runner,
      ENV,
    );
    expect(envs).toEqual([ENV]);
  });
});

describe('verdict', () => {
  // A red `x db migrate` printed `"applied 1 migration"` as the cause of its own failure, because
  // the migrator logs before it reports and the head of the output is the log.
  test('prefers the --json verdict on the last line over the logging above it', () => {
    expect(
      verdict('{"level":"info","msg":"applied"}\n{"ok":false,"findings":["X_DB_DRIFT"]}'),
    ).toBe('{"ok":false,"findings":["X_DB_DRIFT"]}');
  });

  test('falls back to the head when a step died before printing one', () => {
    expect(verdict('SyntaxError: boom\n  at line 3')).toBe('SyntaxError: boom\n  at line 3');
  });
});

describe('stepFinding', () => {
  const finding = stepFinding(
    '/tmp/demoapp',
    { name: 'g backfill', args: ['g', 'backfill', 'smoke-backfill', '--json'] },
    result({ code: 1, ok: false, output: 'Cannot find module ../entity' }),
  );

  test('names the step, its exit code and what it printed', () => {
    expect(finding.code).toBe('X_SCAFFOLD_FIRST_RUN_FAILED');
    expect(finding.cause).toContain('g backfill');
    expect(finding.cause).toContain('exited 1');
    expect(finding.cause).toContain('Cannot find module ../entity');
  });

  // A fix line is pasted verbatim: it has to be the one command that reproduces THIS step.
  test('the fix reproduces exactly that step, and nothing else', () => {
    expect(finding.fix).toBe(
      'cd /tmp/demoapp && /tmp/demoapp/node_modules/.bin/x g backfill smoke-backfill --json',
    );
  });

  test('truncates a runaway stack so the finding stays readable', () => {
    const long = stepFinding(
      '/tmp/demoapp',
      { name: 'g route', args: ['g', 'route', 'r'] },
      result({ code: 1, ok: false, output: 'x'.repeat(5000) }),
    );
    expect(long.cause.length).toBeLessThan(700);
  });

  // #780: `run()` kills a step at its deadline and answers no exit code — never "exited null".
  test('a step killed at its deadline says so, never "exited null"', () => {
    const late = stepFinding(
      '/tmp/demoapp',
      { name: 'db gen generated', args: ['db', 'gen', 'generated', '--json'] },
      result({ code: null, ok: false, timedOut: true, output: 'X_SPAWN_TIMED_OUT: x db gen' }),
    );
    expect(late.cause).toContain(
      'db gen generated was killed at its deadline in the scaffolded app',
    );
    expect(late.cause).not.toContain('null');
  });

  // A signal from outside (OOM, a segfault) also answers no exit code — that is not our deadline.
  test('a step killed by something else is never blamed on the deadline', () => {
    const killed = stepFinding(
      '/tmp/demoapp',
      { name: 'db gen generated', args: ['db', 'gen', 'generated', '--json'] },
      result({ code: null, ok: false, timedOut: false, output: 'Killed' }),
    );
    expect(killed.cause).not.toContain('deadline');
  });
});

test('firstRunLines prints the whole output of a failing step and none of a passing one', () => {
  const lines = firstRunLines([
    { step: { name: 'db migrate', args: ['db', 'migrate'] }, result: result({ output: 'fine' }) },
    {
      step: { name: 'g query', args: ['g', 'query', 'q'] },
      result: result({ code: 1, ok: false, output: 'line one\nline two' }),
    },
  ]);
  expect(lines.filter((line) => line.includes('fine'))).toEqual([]);
  expect(lines).toContain('      | line one');
  expect(lines).toContain('      | line two');
});

test('appBin resolves the scaffolded app’s binary, not this repo’s', () => {
  // Not installed, so the answer is the path `bun install` would write — host-spelt, either way.
  expect(appBin('/tmp/demoapp')).toBe(join(resolve('/tmp/demoapp'), 'node_modules', '.bin', 'x'));
});
