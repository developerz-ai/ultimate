// What a stopped step's finding may repeat of its children: their last line and their argv, with
// every credential cut — a finding is published (CI annotations, `--json`, a PR comment), and a
// child's text is data it never vetted.

import { describe, expect, test } from 'bun:test';
import type { StepExpiry } from './verify-deadline';
import { stepTimeoutFinding } from './verify-stalled';
import { stepStalledFinding } from './verify-stalled-idle';
import { redactedText } from './verify-stalled-redact';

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
