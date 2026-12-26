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
    // A switch is kept bare: with its value it would be refused in its turn.
    const { code, out } = await ran('scripts/log-levels.ts', ['--explain=no', '--explain']);
    expect(code).toBe(1);
    expect(out).toContain('--explain was given twice (no, then bare)');
    expect(out).toMatch(/bun run scripts\/log-levels\.ts --explain$/m);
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
      expect(answer.findings[0]?.fix).toContain(`bun run scripts/coverage-gate.ts --all ${flag} `);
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
