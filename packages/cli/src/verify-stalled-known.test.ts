// What one run of the gate knows as a secret, and when: the values its children were started with, all
// of them and as they are at the moment a text is shown. And of the two streams of one command, what
// is shown when a value in one of them may go on in the other.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { runHeavy } from './cmd-heavy';
import { heavySpec } from './cmd-heavy-spec';
import type { CommandContext } from './command';
import type { Runner } from './exec';
import { exec, execOutput } from './exec';
import { CI_RUNNER_ENV } from './heavy-env';
import { parseArgs } from './parse';
import { guardStep } from './verify-deadline';
import { stalledOutput } from './verify-stalled';
import { keepStoppedOutput } from './verify-stalled-output';
import {
  credentialInText,
  holdsKnownSecret,
  inOneRun,
  knowSecretsOf,
  redactedOutput,
  redactedRun,
  redactedText,
  redactedWords,
} from './verify-stalled-redact';
import { recordRuns, stopStep } from './verify-stalled-stop';

const trees = tempTrees();
afterAll(() => trees.dispose());

describe('unit · what a child was started with', () => {
  /** As a gate's run has it: nothing here is known to the test after it. */
  const known = (argv: readonly string[], printed: string): Promise<string> =>
    inOneRun(async () => {
      knowSecretsOf(undefined, argv);
      return redactedText(printed);
    });

  test.each([
    ['a flag', ['tool', '--token', 'argv-one']],
    ['a flag with =', ['tool', '--token=argv-one']],
    ['a variable', ['env', 'API_KEY=argv-one', 'tool']],
    ['a header', ['curl', '-H', 'Authorization: Bearer argv-one']],
    ['a header with no blank in it', ['curl', '-H', 'Authorization:Bearer argv-one']],
    ['a scheme and the next word', ['curl', '-H', 'Authorization:', 'bearer argv-one']],
    ['a value of another flag', ['tool', '--define=API_TOKEN=argv-one']],
  ])('the value of %s is cut wherever it stands', async (_what, argv) => {
    expect(await known(argv, 'argv-one was refused')).toBe('[redacted] was refused');
    expect(credentialInText(argv)).toBe(false);
  });

  test('is looked for as it is: a quote in an argument is a letter of it', async () => {
    for (const value of [`"abcde`, `'abcd'`, 'a b c d']) {
      expect(await known(['tool', '--password', value], `said ${value} x`)).toBe(
        'said [redacted] x',
      );
      expect(await known(['tool', `--password=${value}`], `said ${value} x`)).toBe(
        'said [redacted] x',
      );
    }
  });

  test('of a command alone, any length: what it is given as a credential is cut from words about it', () => {
    const command = ['tool', '--password', 'abcde', '--token=x', '--password', '', 'to abcde'];
    expect(redactedWords(['as abcde', 'box'], command)).toEqual(['as [redacted]', 'bo[redacted]']);
    expect(redactedWords(command, command)).toEqual([
      ...['tool', '--password', '[redacted]', '--token=[redacted]'],
      ...['--password', '[redacted]', 'to [redacted]'],
    ]);
    // Before a value that is hidden to its end as well.
    const twice = ['tool', '--password', 'abcde', '--define=abcde=TOKEN=y'];
    expect(redactedWords(twice, twice).at(-1)).toBe('--define=[redacted]=TOKEN=[redacted]');
    // One that goes on into that value, and one that lies over its beginning.
    const across = ['tool', '--password', 'abcdef=TOKEN=y', '--define=abcdef=TOKEN=y'];
    expect(redactedWords(across, across).at(-1)).toBe('--define=[redacted]');
    const over = [...across, '--password', '--define=abc'];
    expect(redactedWords(over, over)[3]).toBe('[redacted][redacted]');
    // As many of them as an argument may hold.
    const many = ['tool', '--password', 'x', `--token=${'x '.repeat(200_000)}`];
    expect(redactedWords(many, many).at(-1)).toBe('--token=[redacted]');
    // It is that command's alone, and no rule for a text of the run.
    expect(redactedWords(['as abcde'])).toEqual(['as abcde']);
    expect(redactedText('as abcde')).toBe('as abcde');
  });

  // The ledger is read by others: its label repeats the value.
  // No flock(2) on Windows, and no queue there (`heavy-flock.ts`).
  test.skipIf(process.platform === 'win32')(
    'x heavy cuts it from the label and the command it prints',
    async () => {
      const argv = [
        'heavy',
        'run',
        '--short',
        '--label',
        'as abcde',
        '--',
        'sh',
        '-c',
        'sleep 60 # abcde',
      ];
      // A queue of its own: neither a CI runner's rules nor the reservation this test may run in.
      const { CI: _ci, ULTIMATE_HEAVY_HOLD: _hold, ...env } = Bun.env;
      for (const name of CI_RUNNER_ENV) delete env[name];
      const ctx: CommandContext = {
        args: parseArgs([...argv, 'sh', '--password', 'abcde'], [heavySpec]),
        cwd: import.meta.dir,
        runner: exec,
        env: { ...env, ULTIMATE_HEAVY_DIR: trees.make('x-known-'), ULTIMATE_HEAVY_MEMORY: '12g' },
        bunVersion: Bun.version,
      };
      const { findings } = await runHeavy(ctx, 200);
      expect(findings?.[0]).toMatchObject({
        cause: expect.stringContaining('"as [redacted]"'),
        fix: expect.stringContaining(
          "--label 'as [redacted]' -- sh -c 'sleep 60 # [redacted]' sh ",
        ),
      });
      expect(JSON.stringify(findings)).not.toContain('abcde');
    },
    60_000,
  );

  test('a value of a few letters is not looked for, and a word that is no value is not one', async () => {
    expect(await known(['tool', '--token', 'abcde', '--port', '300000'], 'abcde 300000')).toBe(
      'abcde 300000',
    );
  });

  test.each([
    ['a shell’s line', ['sh', '-c', 'tool --password al\\ pha']],
    ['a line of quotes', ['bash', '-lc', `tool --password 'al'"pha"`]],
    ['a line that begins with it', ['sh', '-c', 'API_KEY=alpha tool']],
    ['one that a runner takes as it is', ['concurrently', 'API_KEY=alpha;tool']],
    ['a program’s text', ['bun', '-e', 'API_KEY="alpha"; run()']],
    ['a connection string', ['tool', 'Server=db;Password=alpha']],
    ['a URL in a shell’s line', ['sh', '-c', 'psql postgres://u:alpha@db/x']],
    ['a URL', ['psql', 'postgres://u:alpha@db/x']],
    ['a URL behind a credential’s flag', ['tool', '--database-url=postgres://u:alpha@db/x']],
  ])('with a credential inside of %s, nothing of what it printed is shown', (_what, command) => {
    const result = {
      command,
      code: 1,
      ok: false,
      stdout: 'al pha',
      stderr: '\nalpha\n',
      durationMs: 1,
    };
    for (const shown of [
      execOutput(redactedRun(result)),
      redactedOutput(command, 'al pha\nalpha'),
      execOutput(redactedRun({ ...result }, true)),
    ]) {
      expect(shown).toStartWith('[not shown: ');
      expect(shown).toContain('in the environment');
      expect(shown).not.toMatch(/al ?pha|\n/);
    }
    expect(execOutput(redactedRun({ ...result, stdout: '', stderr: ' ' }))).toBe('');
    expect(redactedOutput(command, '')).toBe('');
  });

  // Two pipes keep no order between them: what one leaves open may go on in the other.
  test('what one stream leaves open withholds the other, whichever it was, and says so', () => {
    const run = { command: ['tool'], code: 1, ok: false, durationMs: 1 };
    const notice = expect.stringMatching(/^\[the rest is not shown: [^\n]*\]\n\n$/);
    for (const open of ['ok\npassword="bravo', 'ok\npassword="bravo\n', 'ok\ncookies: [\n']) {
      const other = 'alpha"\n\n(fail) two';
      const first = redactedRun({ ...run, stdout: open, stderr: other });
      expect(first).toMatchObject({
        stdout: expect.stringMatching(/^ok\n.*\]\n?$/),
        stderr: notice,
      });
      const second = redactedRun({ ...run, stdout: other, stderr: open }, true);
      expect(second).toMatchObject({ stdout: notice, stderr: expect.stringMatching(/^ok\n/) });
      expect(JSON.stringify([first, second])).not.toMatch(/alpha|bravo|two/);
    }
    // A private key that has no end is open as well, whichever stream began it.
    const key = '-----BEGIN PRIVATE KEY-----\nbravo';
    const begun = redactedRun({ ...run, stdout: key, stderr: 'alpha\n-----END PRIVATE KEY-----' });
    expect(begun.stderr).toStartWith('[the rest is not shown: ');
    expect(JSON.stringify([begun, redactedRun({ ...run, stdout: 'alpha', stderr: key }, true)]))
      // One that has its end withholds nothing.
      .not.toMatch(/alpha|bravo/);
    const whole = { ...run, stdout: `${key}\n-----END PRIVATE KEY-----`, stderr: 'two' };
    expect(redactedRun(whole)).toMatchObject({
      stdout: expect.not.stringMatching(/bravo/),
      stderr: 'two',
    });
    // Nothing to withhold is not said to be; and a line that is closed withholds nothing.
    expect(redactedRun({ ...run, stdout: 'password="a', stderr: '\n' }).stderr).toBe('\n');
    expect(redactedRun({ ...run, stdout: 'password="a"', stderr: 'two' }).stderr).toBe('two');
  });

  test('a file or a variable by such a name is no text with a credential in it', () => {
    for (const command of [
      ['bun', 'test', './token=postgres.test.ts', './src/Basic Auth.test.ts'],
      ['sh', '-c', 'sleep 1; echo token'],
      ['docker', 'run', '-e', 'API_KEY=alpha', 'image'],
      ['git', 'clone', 'https://git@host/a:b'],
    ])
      expect(credentialInText(command)).toBe(false);
  });

  test('is known to its own run and to every step of it, and to nothing after it', async () => {
    const env = { API_TOKEN: 'env-of-one-run' };
    const said = 'env-of-one-run';
    const other = Promise.withResolvers<void>();
    const beside = inOneRun(async () => {
      await other.promise;
      return redactedText(said);
    });
    await inOneRun(async () => {
      await Promise.resolve().then(() => knowSecretsOf(env));
      expect(redactedText(said)).toBe('[redacted]');
      expect(holdsKnownSecret(said)).toBe(true);
      other.resolve();
      expect(await beside).toBe(said);
    });
    expect(redactedText(said)).toBe(said);
  });

  // A red run prints it, then another child is handed it: known when the first is shown, not before.
  test('is asked for when a text is shown: what a later child was given is cut from an earlier one', async () => {
    const root = trees.make('x-known-');
    const value = 'handed-to-the-second';
    const runner: Runner = async (command) => ({
      command,
      code: 1,
      ok: false,
      stdout: '',
      stderr: `\na.test.ts:\n(fail) says ${value} [1ms]\n`,
      durationMs: 1,
    });
    await inOneRun(async () => {
      const guard = guardStep(runner, 'unit@known', {});
      const record = recordRuns(guard.runner);
      const first = await record.runner(['bun', 'test', './a.test.ts'], { cwd: root });
      expect(redactedRun(first).stderr).toContain(value);
      await record.runner(['tool', '--token', value], { cwd: root });
      expect(redactedRun(first).stderr).toContain('(fail) says [redacted] [1ms]');
      const { expiry, report } = await stopStep({
        selecting: { root },
        step: 'unit',
        runId: '0a1b2c3d',
        guard,
        record,
      });
      expect(expiry.failed?.lines).toEqual(['(fail) says [redacted] [1ms]']);
      const { output } = report;
      if (output === undefined || !('path' in output)) return expect.unreachable('not kept');
      const kept = await Bun.file(join(root, output.path)).text();
      for (const text of [kept, stalledOutput(expiry)]) {
        expect(text).toContain('(fail) says [redacted] [1ms]');
        expect(text).not.toContain(value);
      }
    });
  });

  test('is what the commands of a kept file were started with too, whichever printed it', async () => {
    const root = trees.make('x-known-');
    const runs = [
      { command: ['tool'], ended: 'stopped', text: 'said argv-one' },
      { command: ['helper', '--token', 'argv-one'], ended: 'stopped', text: 'argv-one' },
    ];
    const kept = await inOneRun(() =>
      keepStoppedOutput({ root, step: 'coverage', runId: '0a1b2c3d', runs }),
    );
    if (kept === undefined || !('path' in kept)) return expect.unreachable('nothing was kept');
    expect(await Bun.file(join(root, kept.path)).text()).toBe(
      '$ tool   # stopped\nsaid [redacted]\n\n$ helper --token [redacted]   # stopped\n[redacted]\n',
    );
  });
});
