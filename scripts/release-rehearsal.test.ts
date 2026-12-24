// The rehearsal's promises, with no clone and no install: the stages that run an app are not run,
// its checks reach no host over HTTP, and only what is NEW after the hop is a finding.
// `lib/rehearsal-clone.test.ts` holds the copies' own.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdir.
import { mkdirSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join, resolve } from 'node:path';
import type { ExecResult } from '../packages/cli/src/exec';
import { LOCAL_CLI_BIN } from '../packages/cli/src/local-cli';
import { tagRunner } from '../packages/cli/src/upgrade-signals';
import { tempTrees } from '../packages/testing/src/temp-tree';
import { parseScriptArgs } from './lib/args';
import type { Rehearsal } from './lib/rehearsal-app';
import { PATCH_MAX, rehearseApp } from './lib/rehearsal-app';
import {
  errorLines,
  NO_VERDICT,
  readBytes,
  readSteps,
  runChecks,
  runDoctor,
  sealed,
  stepsOf,
} from './lib/rehearsal-checks';
import type { Measured, StepVerdict } from './lib/rehearsal-compare';
import { compareSteps, movedBytes, newLines, steadyLine } from './lib/rehearsal-compare';
import type { Hop } from './lib/rehearsal-hop';
import { hopRunner, leftToChecks, readUpgrade } from './lib/rehearsal-hop';
import { appFindings, appLines } from './lib/rehearsal-report';
import { ScriptError } from './lib/script-error';
import { strangerChild } from './lib/stranger-env';
import { appDirs, rehearsalResult } from './release-rehearsal';

const trees = tempTrees();
afterAll(() => trees.dispose());

const green = (name: string): StepVerdict => ({ name, ok: true, lines: [] });
const red = (name: string, ...lines: string[]): StepVerdict => ({ name, ok: false, lines });

describe('what is new', () => {
  test('green then red is a finding, red then red with the same words is not', () => {
    const { red: found, stillRed } = compareSteps(
      [green('typecheck'), red('unit', '(fail) total [12.4ms]')],
      [red('typecheck', 'a.ts(3,1): error TS2322'), red('unit', '(fail) total [80ms]')],
    );
    expect(found).toEqual([
      { name: 'typecheck', was: 'green', lines: ['a.ts(3,1): error TS2322'] },
    ]);
    expect(stillRed).toEqual(['unit']);
  });

  test('a failure behind an old one is found, and only its own line is said', () => {
    const { red: found } = compareSteps(
      [red('unit', '(fail) old')],
      [red('unit', '(fail) old', '(fail) added')],
    );
    expect(found).toEqual([{ name: 'unit', was: 'red', lines: ['(fail) added'] }]);
  });

  test('a step the older release lacks is new, and a repaired one is named', () => {
    const { red: found, fixed } = compareSteps(
      [red('lint', 'x')],
      [green('lint'), red('seo', 'y')],
    );
    expect(found).toEqual([{ name: 'seo', was: 'absent', lines: ['y'] }]);
    expect(fixed).toEqual(['lint']);
  });

  test('two of a kind are two, and a code is not a count', () => {
    expect(newLines(['a.ts:1 bad'], ['a.ts:1 bad', 'a.ts:9 bad'])).toEqual(['a.ts:9 bad']);
    expect(steadyLine('took 12.5 ms at 33.1.0')).toBe('took # ms at #');
    expect(newLines(['error TS2322'], ['error TS2345'])).toEqual(['error TS2345']);
    // An installed package's path and a built chunk's name carry a version and a hash.
    expect(steadyLine('.bun/@ultimat3+ai@33.1.3+1bb7e0e4dfd98a05/a.ts:3')).toBe(
      steadyLine('.bun/@ultimat3+ai@33.2.0+77b0e0e4dfd98a99/a.ts:9'),
    );
    // The same test failing with another value in its message is the same failure.
    expect(newLines(['(fail) a ← error: id 7f'], ['(fail) a ← error: id 9c'])).toEqual([]);
  });

  test('bytes: a budgeted route that moved, and nothing when one side has no build', () => {
    const budgets = new Map([
      ['/', '0kb'],
      ['/feed', '45kb'],
    ]);
    const before = {
      bytes: new Map([
        ['/', 0],
        ['/feed', 100],
        ['/free', 1],
      ]),
      budgets,
    };
    const after = {
      bytes: new Map([
        ['/', 0],
        ['/feed', 140],
        ['/free', 9],
      ]),
      budgets,
    };
    expect(movedBytes(before, after)).toEqual([
      { path: '/feed', budget: '45kb', before: 100, after: 140 },
    ]);
    expect(movedBytes(before, { bytes: new Map(), budgets })).toEqual([]);
  });
});

describe('the checks', () => {
  const plan = {
    data: {
      matrix: {
        include: [
          { part: 'unit-1', only: 'unit,contract,job', needs: 'database' },
          { part: 'static', only: 'lint,exercise,eval,budgets,manifest', needs: 'none' },
          { part: 'e2e', only: 'typecheck,e2e', needs: 'database' },
        ],
      },
    },
  };

  test('the installed CLI`s own service-free steps, never the two that run the app', () => {
    expect(stepsOf(plan)).toEqual(['typecheck', 'unit', 'lint', 'budgets', 'manifest']);
    expect(stepsOf(undefined)).toContain('typecheck');
  });

  test('the gate`s document, a red step with its findings and the errors its output names', () => {
    const document = {
      ok: false,
      command: 'verify',
      steps: [
        { name: 'lint', ok: true, findings: [], output: 'error-free' },
        {
          name: 'unit',
          ok: false,
          findings: [
            { code: 'X_TEST_FAILED', cause: 'failing: a.test.ts, b.test.ts', fix: 'x' },
            { code: 'X_COVERAGE_BELOW', cause: 'lines 70%', fix: 'x', at: 'x.verify.json' },
          ],
          output:
            '{"error":"logged"}\n(pass) one\nerror: expect(1).toBe(2)\n(fail) adds up [1ms]\n(fail) two\n1 tests failed:\n(fail) adds up [1ms]\n',
        },
      ],
    };
    expect(readSteps(`boot line\n${JSON.stringify(document)}\n`)).toEqual([
      green('lint'),
      red(
        'unit',
        '(fail) adds up [1ms] ← error: expect(1).toBe(2)',
        '(fail) two',
        'X_COVERAGE_BELOW (x.verify.json): lines 70%',
      ),
    ]);
    expect(readSteps('Killed')).toBeUndefined();
  });

  test('a file that no longer loads is a failure of its own beside a test already red', () => {
    const old = '(fail) old [1ms]\n';
    const frame = '-------------------------------';
    const broken = `# Unhandled error between tests\n${frame}\nSyntaxError: Export named 'x' not found\n${frame}\n`;
    expect(newLines(errorLines(old), errorLines(`${broken}${old}`))).toEqual([
      "SyntaxError: Export named 'x' not found",
    ]);
    const crash = '✗ apps/web/a.test.ts (worker crashed: SIGKILL)';
    expect(newLines(errorLines(old), errorLines(`${old}${crash}\n`))).toEqual([crash]);
  });

  test('a log with no line that reads as an error still says something', () => {
    expect(errorLines('one\n\ntwo\n')).toEqual(['one', 'two']);
  });

  test('a repository with no app runs its own two scripts, sealed from every host but loopback', async () => {
    const root = trees.make('rehearsal-scripts-');
    // 127.0.0.2 answers on Linux and is not excepted, so only the proxy can refuse it.
    const probe = `const at = (url) => fetch(url).then(() => 'reached', () => 'refused');
      const server = Bun.serve({ port: 0, hostname: '0.0.0.0', fetch: () => new Response('') });
      const local = await at('http://127.0.0.1:' + server.port);
      const away = await at('http://127.0.0.2:' + server.port);
      server.stop(true);
      if (local !== 'reached' || away !== 'refused') throw new TypeError(local + ' ' + away);`;
    await Bun.write(join(root, 'probe.ts'), probe);
    await Bun.write(
      join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          typecheck: 'echo "a.ts: error no" && exit 1',
          test: 'bun probe.ts',
          deploy: 'exit 1',
        },
      }),
    );
    expect(await runChecks({ root, app: false, env: Bun.env })).toEqual([
      { name: 'typecheck', ok: false, lines: expect.arrayContaining(['a.ts: error no']) },
      green('test'),
    ]);
    expect(sealed({ PATH: '/bin' })['HTTPS_PROXY']).toBe('http://127.0.0.1:9');
  });

  test('no child of a check, the doctor or the hop gets a credential this shell holds', async () => {
    const root = trees.make('rehearsal-env-');
    const seen = join(root, 'seen.txt');
    // Names, never a value: this file is what a failure prints.
    const record = `import { appendFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(seen)}, JSON.stringify(Object.keys(process.env)) + '\\n');`;
    await Bun.write(join(root, 'record.ts'), record);
    await Bun.write(join(root, LOCAL_CLI_BIN), record);
    await Bun.write(join(root, 'package.json'), '{"scripts":{"test":"bun record.ts"}}');
    const planted = ['TEST_DATABASE_URL', 'DATABASE_URL', 'GITHUB_TOKEN', 'NPM_TOKEN'];
    const prior = planted.map((key) => [key, Bun.env[key]] as const);
    for (const key of planted) Bun.env[key] = 'planted';
    try {
      // What `release-rehearsal.ts` hands every child: the allowlist, and no test service.
      const env = strangerChild(Bun.env, [], root);
      await runChecks({ root, app: false, env });
      await runChecks({ root, app: true, env }, ['unit']);
      await runDoctor({ root, app: true, env });
      const hop = tagRunner(hopRunner(env), 'a', env, new Set());
      expect((await hop([process.execPath, 'record.ts'], { cwd: root })).ok).toBe(true);
    } finally {
      for (const [key, value] of prior) {
        if (value === undefined) delete Bun.env[key];
        else Bun.env[key] = value;
      }
    }
    const children = (await Bun.file(seen).text()).trim().split('\n');
    expect(children).toHaveLength(4);
    for (const child of children) {
      const names: unknown = JSON.parse(child);
      expect(names).toContain('PATH');
      for (const key of planted) expect(names).not.toContain(key);
    }
  });

  test('bytes off the build`s stats, budgets off the manifest', async () => {
    const root = trees.make('rehearsal-bytes-');
    mkdirSync(join(root, '.x'));
    expect((await readBytes(root)).bytes.size).toBe(0);
    await Bun.write(join(root, '.x/build-stats.json'), '{"routes":[{"path":"/","jsBytes":7}]}');
    await Bun.write(
      join(root, 'x.manifest.json'),
      '{"routes":[{"url":"/","budget":{"js":"1kb"}},{"url":"/b"}]}',
    );
    const { bytes, budgets } = await readBytes(root);
    expect([...bytes]).toEqual([['/', 7]]);
    expect([...budgets]).toEqual([['/', '1kb']]);
  });
});

describe('the hop', () => {
  const bin = '/app/node_modules/@ultimat3/cli/src/bin.ts';

  test('every stage that runs the app or its suites is left to the checks', () => {
    for (const args of [
      ['exercise', '--json'],
      ['verify', '--json'],
      ['verify', '--only', 'unit', '--json'],
    ]) {
      expect(leftToChecks(['bun', bin, ...args])).toBe(true);
    }
    for (const args of [
      ['upgrade', 'codemods', '--from', '33.1.0'],
      ['verify', '--only', 'boundaries', '--json'],
      ['verify', 'plan', '--parts', '1'],
      ['manifest', '--json'],
    ]) {
      expect(leftToChecks(['bun', bin, ...args])).toBe(false);
    }
    expect(leftToChecks(['bun', 'run', 'test'])).toBe(true);
    expect(leftToChecks(['bun', 'install'])).toBe(false);
    expect(leftToChecks(['git', 'status'])).toBe(false);
  });

  test('its children see the clone`s environment, and nothing of this process`s', async () => {
    const seen: unknown[] = [];
    const answer: ExecResult = {
      command: [],
      code: 0,
      ok: true,
      stdout: '',
      stderr: '',
      durationMs: 0,
    };
    const runner = hopRunner({ PATH: '/bin' }, async (_command, options) => {
      seen.push(options.env);
      return answer;
    });
    await runner(['git', 'status'], { cwd: '/' });
    await runner(['bun', bin, 'exercise'], { cwd: '/' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ PATH: '/bin' });
    // `exec` merges onto this process's own: a key it must not pass on is named, and undefined.
    expect(Object.keys(Bun.env).every((key) => key in Object(seen[0]))).toBe(true);
  });

  test('landed, refused, and a codemods run that died beside pins that landed', () => {
    const data = {
      from: '33.1.0',
      to: '33.2.0',
      verify: { ok: true, summary: '' },
      codemods: { applied: [{ id: 'one', changed: ['a.ts'], skipped: [] }] },
      doctorWarnings: [{ code: 'X_Y', cause: 'z', at: 'a' }],
    };
    const landed = readUpgrade(JSON.stringify({ ok: true, command: 'upgrade', data }));
    expect(landed).toMatchObject({ ok: true, from: '33.1.0', to: '33.2.0', why: [], owed: [] });
    expect(landed.codemods.map((one) => one.id)).toEqual(['one']);

    const refusal = { code: 'X_UPGRADE_INSTALL_FAILED', cause: 'no', fix: 'x' };
    expect(
      readUpgrade(JSON.stringify({ ok: false, command: 'upgrade', findings: [refusal] })),
    ).toMatchObject({ ok: false, why: ['X_UPGRADE_INSTALL_FAILED: no'] });

    const failure = { code: 'X_CODEMOD', cause: 'threw' };
    expect(
      readUpgrade(
        JSON.stringify({
          ok: false,
          command: 'upgrade',
          data: { ...data, codemods: { applied: [], failure } },
        }),
      ),
    ).toMatchObject({ ok: false, why: ['X_CODEMOD: threw'] });
    expect(readUpgrade('error: out of memory')).toMatchObject({
      ok: false,
      why: ['error: out of memory'],
    });
  });
});

describe('one app, in order', () => {
  const HOP: Hop = { ok: true, from: '33.1.0', to: '33.2.0', why: [], codemods: [], owed: [] };
  const none: Measured = { bytes: new Map(), budgets: new Map() };

  /** A clone whose every `check()` answers the next of `answers`. */
  const rehearsing = async (
    answers: readonly (readonly StepVerdict[])[],
    over: Partial<Rehearsal> = {},
  ) => {
    const calls: string[] = [];
    let next = 0;
    const report = await rehearseApp({
      app: '/apps/one',
      commit: 'abcdef0123456',
      say: () => undefined,
      prepare: async () => ({
        root: '/scratch/one',
        gated: true,
        async check(named) {
          calls.push(named === undefined ? 'check' : `again ${named.join()}`);
          next += 1;
          return answers[next - 1] ?? [];
        },
        doctor: async () => [],
        bytes: async () => none,
        async hop() {
          calls.push('hop');
          return HOP;
        },
        changes: async () => ({ files: [], patch: '' }),
        ...over,
      }),
    });
    return { report, calls };
  };

  test('red after a green baseline, twice, is the finding, with the command that shows it', async () => {
    const { report, calls } = await rehearsing([
      [green('unit'), red('lint', 'old')],
      [red('unit', '(fail) a'), red('lint', 'old')],
      [red('unit', '(fail) a')],
    ]);
    expect(calls).toEqual(['check', 'hop', 'check', 'again unit']);
    expect(report).toMatchObject({
      checked: ['unit', 'lint'],
      redBefore: [red('lint', 'old')],
      stillRed: ['lint'],
      unstable: [],
    });
    const [finding, ...rest] = appFindings(report);
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ code: 'X_REHEARSAL_REGRESSED', at: '/apps/one' });
    expect(finding?.cause).toContain('(fail) a');
    expect(finding?.fix).toContain('verify --only unit --json');
  });

  test('a red that does not repeat is named and fails nothing', async () => {
    const { report } = await rehearsing([
      [green('unit')],
      [red('unit', '(fail) a')],
      [green('unit')],
    ]);
    expect(report.unstable).toEqual(['unit']);
    expect(appFindings(report)).toEqual([]);
    expect(appLines(report).join('\n')).toContain('red once, then green (not counted): unit');
  });

  test('a second look that gave no verdict on a red step clears nothing', async () => {
    const after = [red('unit', '(fail) a'), red('lint', 'b')];
    // What `runChecks` answers for a gate that crashed or was killed: no step by its own name.
    const silent = await rehearsing([
      [green('unit'), green('lint')],
      after,
      [red(NO_VERDICT, 'Killed')],
    ]);
    expect(silent.report.red.map((step) => step.name)).toEqual(['unit', 'lint']);
    expect(silent.report.unstable).toEqual([]);
    expect(appFindings(silent.report)).toHaveLength(2);
    // Heard for one of the two: that one is a flake, the other still stands.
    const half = await rehearsing([[green('unit'), green('lint')], after, [green('unit')]]);
    expect(half.report.red.map((step) => step.name)).toEqual(['lint']);
    expect(half.report.unstable).toEqual(['unit']);
  });

  test('a gate that answers no step before or after the hop is never a green app', async () => {
    const silent = [red(NO_VERDICT, 'error: out of memory')];
    const { report } = await rehearsing([silent, silent]);
    expect(appFindings(report)).toMatchObject([
      { code: 'X_REHEARSAL_UNBUILT', cause: expect.stringContaining('out of memory') },
    ]);
    // Heard after the hop, the new release's own steps are the answer.
    expect(appFindings((await rehearsing([silent, [green('unit')]])).report)).toEqual([]);
  });

  test('a hop that did not land is one finding, and nothing after it is asked', async () => {
    const hop = async (): Promise<Hop> => ({ ...HOP, ok: false, why: ['X_Y: no such version'] });
    const { report, calls } = await rehearsing([[green('unit')]], { hop });
    expect(calls).toEqual(['check']);
    expect(appFindings(report)).toMatchObject([{ code: 'X_REHEARSAL_HOP_FAILED' }]);
  });

  test('an app that does not install as committed says nothing about the release', async () => {
    const report = await rehearseApp({
      app: '/apps/one',
      commit: 'abcdef0',
      say: () => undefined,
      prepare: async () => {
        throw new ScriptError({
          code: 'X_REHEARSAL_UNBUILT',
          cause: 'bun install failed',
          fix: 'do',
        });
      },
    });
    expect(appFindings(report)).toMatchObject([
      { code: 'X_REHEARSAL_UNBUILT', cause: 'bun install failed', fix: 'do', at: '/apps/one' },
    ]);
    expect((await rehearsing([[]])).report.unbuilt?.cause).toContain('neither script');
  });

  test('a long patch is cut and says so', async () => {
    const patch = 'x'.repeat(PATCH_MAX + 5);
    const { report } = await rehearsing([[green('unit')], [green('unit')]], {
      changes: async () => ({ files: [], patch }),
    });
    expect(report.patch).toContain('5 more characters');
  });

  test('the whole run is green only when every workspace packed and no app has a finding', async () => {
    const { report } = await rehearsing([[green('unit')], [green('unit')]]);
    const tree = { target: '33.2.0', stamped: '33.1.3', findings: [] };
    expect(rehearsalResult(tree, [report], 1)).toMatchObject({
      ok: true,
      script: 'release-rehearsal',
    });
    const unpacked = { code: 'X_UPGRADE_FIXTURE_UNBUILT', cause: 'c', fix: 'f' };
    expect(rehearsalResult({ ...tree, findings: [unpacked] }, [], 2)).toMatchObject({
      ok: false,
      summary: expect.stringContaining('0 of 2 app(s)'),
    });
  });
});

test('--app repeats, resolves once per directory, and is never guessed', () => {
  const dirs = (...argv: string[]) => appDirs(parseScriptArgs(argv));
  expect(dirs('--app', '/a', '--app=/b', '--json', '--app', '/a/')).toEqual([
    resolve('/a'),
    resolve('/b'),
  ]);
  for (const argv of [[], ['/a'], ['--app'], ['--app', '--json']]) {
    expect(() => dirs(...argv)).toThrow(expect.objectContaining({ code: 'X_CLI_BAD_FLAG' }));
  }
});
