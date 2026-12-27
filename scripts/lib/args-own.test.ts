// A script's own command line, judged before it runs: 47 of 48 sampled scripts answered ok to
// `--no-such-flag`, to `--help` and to a path that does not exist. Each case runs a real script,
// because the refusal is about the process that was typed, never about a literal array. Scripts that
// write nothing and cost little: on a regression these run for real.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './run';

// Spawns real scripts from the repo root, so it runs on the repo-scan backstop.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

interface Ran {
  readonly code: number;
  readonly out: string;
}

const ran = async (script: string, argv: readonly string[]): Promise<Ran> => {
  const proc = Bun.spawn(['bun', 'run', script, ...argv], {
    cwd: repoRoot(),
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: REPO_SCAN_TIMEOUT_MS,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: stdout + stderr };
};

const answerOf = (out: string): unknown => JSON.parse(out.trim());

describe('live process · what nothing reads is refused before anything runs', () => {
  test('a script that declares no flags refuses one, as one JSON document', async () => {
    const { code, out } = await ran('scripts/list-package-dirs.ts', ['--no-such-flag', '--json']);
    expect(code).toBe(1);
    expect(answerOf(out)).toMatchObject({
      ok: false,
      script: 'list-package-dirs',
      findings: [{ code: 'X_CLI_BAD_FLAG', fix: 'bun run scripts/list-package-dirs.ts --help' }],
    });
  });

  test('a near miss is handed back corrected, its value kept', async () => {
    const { code, out } = await ran('scripts/vanished-tests.ts', ['--bsae', 'HEAD', '--json']);
    expect(code).toBe(1);
    expect(answerOf(out)).toMatchObject({
      findings: [{ fix: 'bun run scripts/vanished-tests.ts --base HEAD --json' }],
    });
  });

  test('a path is refused by a script that reads none', async () => {
    const { code, out } = await ran('scripts/root-bin.ts', ['no/such/path']);
    expect(code).toBe(1);
    expect(out).toContain('no/such/path');
    expect(out).toContain('X_CLI_BAD_FLAG');
  });

  test('a flag given twice with two values is refused: only the last one counted', async () => {
    const twice = ['--base', 'HEAD', '--base', 'origin/main'];
    const { code, out } = await ran('scripts/vanished-tests.ts', twice);
    expect(code).toBe(1);
    expect(out).toContain('--base was given twice');
    expect(out).toContain('bun run scripts/vanished-tests.ts --base origin/main');
  });

  test('every time a flag was given is judged, and the fix keeps one of them', async () => {
    const run = async (...argv: string[]) => {
      const { code, out } = await ran('scripts/vanished-tests.ts', [...argv, '--json']);
      expect(code, argv.join(' ')).toBe(1);
      const [finding] = (answerOf(out) as { findings: { cause: string; fix: string }[] }).findings;
      return finding ?? expect.unreachable('refused with no finding');
    };
    const keeps = (rest: string): string => `bun run scripts/vanished-tests.ts ${rest} --json`;
    // The bare one was dropped without a word, before the value and after it.
    expect((await run('--base', '--base', 'HEAD')).fix).toBe(keeps('--base HEAD'));
    expect((await run('--base', 'HEAD', '--base')).fix).toBe(keeps('--base HEAD'));
    // Pasted, a fix that cut one of three was refused again.
    const three = await run('--base', 'HEAD', '--base', 'HEAD~1', '--base', 'HEAD~2');
    expect(three.fix).toBe(keeps('--base HEAD~2'));
    expect(three.cause).toContain('3 times (HEAD, then HEAD~1, then HEAD~2)');
    // The first is cut by its place: spelt the other way, the last one has the same value.
    expect((await run('--base', 'HEAD', '--base=main', '--base=HEAD')).fix).toBe(
      keeps('--base=HEAD'),
    );
  });

  test('a URL with a password in it is in no refusal, and in no command that is handed back', async () => {
    const [one, two] = ['postgres://app:first-pw@db.test/a', 'postgres://app:second-pw@db.test/b'];
    for (const argv of [
      ['--base', one, '--base', two],
      ['--base', one, `--base=${two}`],
      // Another refusal hands back the whole line, or names the word nothing reads.
      ['--bsae', one],
      [one],
    ]) {
      const { code, out } = await ran('scripts/vanished-tests.ts', argv);
      expect([code, out.includes('X_CLI_BAD_FLAG')], argv.join(' ')).toEqual([1, true]);
      expect(out).toContain('fix:   bun run scripts/vanished-tests.ts --help');
      expect(out).not.toMatch(/first-pw|second-pw|app:/);
    }
  });

  test('a misspelt flag beside the one it was meant for is handed --help, not both', async () => {
    const line = ['--bsae', 'HEAD', '--base', 'HEAD~1'];
    const { code, out } = await ran('scripts/vanished-tests.ts', line);
    expect(code).toBe(1);
    expect(out).toContain('fix:   bun run scripts/vanished-tests.ts --help');
  });

  // Each of these came back as a command that writes. All are refused before anything runs.
  test('a switch told two things, or something else than a switch, is handed no command', async () => {
    const fixOf = async (script: string, argv: readonly string[]): Promise<string> => {
      const { code, out } = await ran(script, argv);
      expect(code, argv.join(' ')).toBe(1);
      expect(out).toContain('X_CLI_BAD_FLAG');
      return /(?:fix: +|"fix":")([^"\n]+)/.exec(out)?.[1] ?? '';
    };
    const apps = 'scripts/production-apps.ts';
    for (const line of [
      '--json --check --write --json=false',
      '--write=src/a.ts',
      '--write=no --write',
      '--nowrite',
    ])
      expect(await fixOf(apps, line.split(' ')), line).toBe(`bun run ${apps} --help`);
    // With `--json` alone on the line nothing was judged, and the last one won.
    const help = 'scripts/help.ts';
    expect(await fixOf(help, ['--json=false', '--json'])).toBe(`bun run ${help} --help`);
    const levels = 'scripts/log-levels.ts';
    for (const argv of [
      ['--explain=no', '--explain'],
      ['--explain', '--explain=no'],
    ])
      expect(await fixOf(levels, argv), argv.join(' ')).toBe(`bun run ${levels} --help`);
    // A flag nobody knows is no wish to write, `--dry-run` least of all.
    for (const script of ['scripts/advisory-floors.ts', 'scripts/ci-gate-matrix.ts'])
      expect(await fixOf(script, ['--dry-run']), script).toStartWith(`bun run ${script} --json`);
  });

  test('a ratchet knows its own three flags and no other', async () => {
    const wrong = await ran('scripts/log-levels.ts', ['--write-pin', 'core']);
    expect(wrong.code).toBe(1);
    expect(wrong.out).toContain('--explain, --unpin <value>');
    const bare = await ran('scripts/log-levels.ts', ['--unpin']);
    expect(bare.code).toBe(1);
    expect(bare.out).toContain('--unpin takes a value');
    expect((await ran('scripts/log-levels.ts', ['--explain', '--json'])).code).toBe(0);
  });

  // A plain scan answered in its place, green, and nothing was lowered.
  test('a list that names nothing is refused, however it is spelt', async () => {
    for (const [line, said] of [
      ['--unpin=', '--unpin takes a value and got none'],
      ['--unpin ,', '--unpin takes a value and its value names nothing'],
    ] as const) {
      const { code, out } = await ran('scripts/log-levels.ts', line.split(' '));
      expect([line, code, out.includes(said)]).toEqual([line, 1, true]);
    }
  });

  test('two edits of the pins, or a run beside a merge, are refused before either is done', async () => {
    const pins = 'scripts/node-imports.ts';
    const two = await ran(pins, ['--write-pin', 'core', '--unpin', 'core', '--json']);
    expect(two.code).toBe(1);
    expect(answerOf(two.out)).toMatchObject({
      findings: [{ code: 'X_CLI_BAD_FLAG', fix: `bun run ${pins} --json` }],
    });
    const merge = await ran('scripts/verify.ts', [
      'merge',
      'no-part.json',
      '--only',
      'lint',
      '--json',
    ]);
    expect(merge.code).toBe(1);
    expect(answerOf(merge.out)).toMatchObject({
      findings: [{ fix: 'bun run scripts/verify.ts merge no-part.json --json' }],
    });
    // The list was dropped for the edit. On a regression the name it is given lowers nothing.
    const effects = 'scripts/side-effects.ts';
    const listed = await ran(effects, ['--unpin', 'no/such', '--explain', '--json']);
    expect(answerOf(listed.out)).toMatchObject({
      findings: [{ code: 'X_CLI_BAD_FLAG', fix: `bun run ${effects} --explain --json` }],
    });
  });

  test("a script's own refusal is a finding too, never a stack trace", async () => {
    const { code, out } = await ran('scripts/preflight.ts', ['--nope', '--json']);
    expect(code).toBe(1);
    expect(answerOf(out)).toMatchObject({ findings: [{ code: 'X_CLI_BAD_FLAG' }] });
  });
});

describe('live process · a value that narrows a check to nothing is refused', () => {
  test('boundaries --package <typo> was "0 files, no boundary violations", exit 0', async () => {
    const typo = await ran('scripts/boundaries.ts', ['--package', 'nope', '--json']);
    expect(typo.code).toBe(1);
    expect(answerOf(typo.out)).toMatchObject({ findings: [{ code: 'X_CLI_BAD_FLAG' }] });
    expect(typo.out).toContain('nope');
    const real = await ran('scripts/boundaries.ts', ['--package', 'time', '--json']);
    expect(answerOf(real.out)).toMatchObject({ ok: true, findings: [] });
  });
});

describe('live process · a red answer says what to run instead', () => {
  test('coverage --jobs abc was refused with no code and no fix', async () => {
    for (const [flag, value] of [
      ['--jobs', 'abc'],
      ['--unit-timeout', '4x'],
    ] as const) {
      const argv = ['--package', 'time', flag, value, '--json'];
      const { code, out } = await ran('scripts/coverage-gate.ts', argv);
      expect(code).toBe(1);
      const answer = answerOf(out) as { findings: readonly { code: string; fix: string }[] };
      expect(answer.findings.map((finding) => finding.code)).toEqual(['X_CLI_BAD_FLAG']);
      // The same run with the one value put right: `--all` in its place is minutes of every suite.
      expect(answer.findings[0]?.fix).toMatch(
        new RegExp(`^bun run scripts/coverage-gate.ts --package time ${flag} \\d+ --json$`),
      );
    }
  });
});

describe('live process · --help is the header, and runs nothing', () => {
  test('--help and -h print the header and the flags, exit 0', async () => {
    for (const ask of ['--help', '-h']) {
      const { code, out } = await ran('scripts/vanished-tests.ts', [ask]);
      expect(code).toBe(0);
      expect(out).toContain('bun run scripts/vanished-tests.ts [--base <ref>] [--json]');
      expect(out).toContain('takes --base <value>, --json');
      expect(out).not.toContain('no test case vanished');
    }
  });

  test('--help turned off is refused, and never answered with the help', async () => {
    const { code, out } = await ran('scripts/vanished-tests.ts', ['--help=false']);
    expect(code).toBe(1);
    expect(out).toContain('--help is a boolean flag and was given a value (false)');
    expect(out).toMatch(/fix: {3}bun run scripts\/vanished-tests\.ts$/m);
  });

  test('a script that takes words says so', async () => {
    expect((await ran('scripts/preflight.ts', ['--help'])).out).toContain('takes <word>…, --json');
  });

  test('--help --json is one document naming each flag', async () => {
    const { code, out } = await ran('scripts/vanished-tests.ts', ['--help', '--json']);
    expect(code).toBe(0);
    expect(answerOf(out)).toMatchObject({
      ok: true,
      script: 'vanished-tests',
      data: { flags: [{ name: 'base', kind: 'value' }], words: false },
    });
  });
});
