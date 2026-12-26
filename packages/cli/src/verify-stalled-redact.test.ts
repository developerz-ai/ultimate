// What a stopped step's finding may repeat of its children: their last line and their argv, with
// every credential cut — a finding is published (CI annotations, `--json`, a PR comment), and a
// child's text is data it never vetted.

import { describe, expect, test } from 'bun:test';
import type { StepExpiry } from './verify-deadline';
import { stalledOutput, stepTimeoutFinding } from './verify-stalled';
import { stepStalledFinding } from './verify-stalled-idle';
import { redactedArgv, redactedText, shownCommandLine } from './verify-stalled-redact';

const ENV = {
  DATABASE_URL: 'postgres://app:pw-in-env@db/app',
  API_TOKEN: 'tok-from-env',
  HOME: '/h',
};

describe('unit · redactedText', () => {
  test('a credential by name, in a URL, behind Bearer, or as this process’s secret value is cut', () => {
    expect(redactedText('connect postgres://app:hunter2@db/app failed', {})).toBe(
      'connect postgres://app:[redacted]@db/app failed',
    );
    expect(redactedText('API_KEY=sk-live-123 next', {})).toBe('API_KEY=[redacted] next');
    expect(redactedText('bun x.ts --token abc123 --password=s3cret --port 3000', {})).toBe(
      'bun x.ts --token [redacted] --password=[redacted] --port 3000',
    );
    expect(redactedText('Authorization: Bearer eyJabc.def', {})).toBe('Authorization: [redacted]');
    expect(redactedText('header Bearer eyJabc.def sent', {})).toBe('header Bearer [redacted] sent');
    expect(redactedText('using tok-from-env now', ENV)).toBe('using [redacted] now');
  });

  test('a secret-named assignment is found anywhere in a line, inside another one’s value too', () => {
    expect(redactedText('log: API_KEY=sk-live-123', {})).toBe('log: API_KEY=[redacted]');
    expect(redactedText('step=seed TOKEN=abc123 done', {})).toBe('step=seed TOKEN=[redacted] done');
  });

  test('an argv is cut per argument: a value of several words is hidden whole', () => {
    expect(redactedArgv(['tool', '--password', 'two words here', '--port', '3'])).toBe(
      'tool --password [redacted] --port 3',
    );
    expect(redactedArgv(['tool', '--password=two words', 'API_KEY=a b'])).toBe(
      'tool --password=[redacted] API_KEY=[redacted]',
    );
    expect(redactedArgv(['bun', 'test', './a.test.ts'])).toBe('bun test ./a.test.ts');
  });

  test('a scheme or a secret-named header in one argument hides the credential in the next', () => {
    expect(redactedArgv(['curl', '-H', 'Bearer', 'tok-1'])).toBe('curl -H Bearer [redacted]');
    expect(redactedArgv(['tool', 'basic', 'dXNlcjpwdw=='])).toBe('tool basic [redacted]');
    expect(redactedArgv(['tool', 'TOKEN', 'tok-2'])).toBe('tool TOKEN [redacted]');
    // `Authorization:` alone: its value is the next argument, scheme and all.
    expect(redactedArgv(['curl', '-H', 'Authorization:', 'Bearer', 'tok-3'])).toBe(
      'curl -H Authorization: [redacted] [redacted]',
    );
    expect(redactedArgv(['curl', '-H', 'Authorization: Bearer', 'tok-4'])).toBe(
      'curl -H Authorization: [redacted] [redacted]',
    );
    expect(redactedArgv(['curl', '-H', 'Authorization:', 'Bearer tok-5'])).toBe(
      'curl -H Authorization: [redacted]',
    );
    // A word that only looks like neither is left alone.
    expect(redactedArgv(['bun', 'test', 'bearer.test.ts', './a.test.ts'])).toBe(
      'bun test bearer.test.ts ./a.test.ts',
    );
  });

  test('a command line with no argument boundaries is shown as its program alone', () => {
    // procfs: NUL-separated, so each argument is known.
    expect(shownCommandLine('tool\0--password\0two words\0', true)).toBe(
      'tool --password [redacted]',
    );
    // `ps`: one line, where `--password two words` cannot be told from two arguments.
    expect(shownCommandLine('/usr/bin/tool --password two words', false)).toBe('/usr/bin/tool …');
  });

  test('text with no credential is left as printed', () => {
    const line = '(fail) user signs in [12.00ms] at ./apps/web/a.test.ts:4 error: expected 1';
    expect(redactedText(line, ENV)).toBe(line);
    // A short secret-named value (a flag) would match everywhere: never searched for.
    expect(redactedText('port 3000 ok', { SECRET_PORT: '3000' })).toBe('port 3000 ok');
  });
});

const expiry = (command: readonly string[]): StepExpiry => ({
  killed: [{ pid: 7, command: command.join(' ') }],
  inFlight: [{ command }],
});

describe('unit · a stopped step’s finding repeats no credential', () => {
  const argv = ['bun', 'run', 'seed.ts', '--token', 'argv-secret-1'];

  test('X_VERIFY_STEP_STALLED: neither its cause nor its meta', () => {
    const finding = stepStalledFinding(
      'unit',
      { idleMs: 1_000, quietMs: 1_200, lastLine: 'dial postgres://u:line-secret-2@db/x' },
      expiry(argv),
      'x verify',
    );
    const text = JSON.stringify(finding);
    expect(text).not.toContain('line-secret-2');
    expect(text).not.toContain('argv-secret-1');
    expect(finding.cause).toContain('postgres://u:[redacted]@db/x');
    expect((finding.meta as { killed: { command: string }[] }).killed[0]?.command).toBe(
      'bun run seed.ts --token [redacted]',
    );
  });

  test('X_VERIFY_STEP_TIMEOUT: neither its cause nor its meta', () => {
    const finding = stepTimeoutFinding(
      'unit',
      { ms: 1_000, declaredMs: 1_000 },
      expiry(argv),
      'x verify',
    );
    expect(JSON.stringify(finding)).not.toContain('argv-secret-1');
  });

  test('its output: a credential the shown tail would have started in', () => {
    const body = Array.from({ length: 2_000 }, (_, at) => `body-${String(at)}`);
    const quoted = `PRIVATE_KEY="${body.join('\n')}"\nthe end`;
    // A word of 17,000 characters, of which only the last could be in the shown tail.
    const word = `API_KEY=${body.join('-')}\nthe end`;
    for (const output of [quoted, word]) {
      expect(output.length).toBeGreaterThan(16_000);
      const shown = stalledOutput({ killed: [], inFlight: [{ command: ['bun', 'x.ts'], output }] });
      expect(shown).not.toContain('body-');
      expect(shown).toEndWith('\nthe end');
    }
  });

  test('its last line, when the kept end of the output began in the middle of a credential', () => {
    const secret = Array.from({ length: 600 }, (_, at) => `part${String(at)}`).join('-');
    const lastLine = `API_KEY=${secret} refused`.slice(-2_048);
    const inFlight = [{ command: ['bun', 'x.ts'], output: `dial\nAPI_KEY=${secret} refused\n` }];
    const stall = { idleMs: 1_000, quietMs: 1_200, lastLine };
    const { cause, meta } = stepStalledFinding('unit', stall, { killed: [], inFlight }, 'x verify');
    expect(JSON.stringify([cause, meta])).not.toContain('part');
    expect(cause).toContain('the last line printed was "[');
    expect(cause).toContain(' refused"');
  });

  test('the stuck file is one rooted argv word, the same rule as the timeout’s', () => {
    const output = 'apps/web/a b.test.ts:\n';
    const finding = stepStalledFinding(
      'unit',
      { idleMs: 1_000, quietMs: 1_200 },
      { killed: [], inFlight: [{ command: ['bun', 'test', 'apps/web/a b.test.ts'], output }] },
      'x verify',
    );
    expect(finding.fix).toStartWith("bun test './apps/web/a b.test.ts'");
  });
});
