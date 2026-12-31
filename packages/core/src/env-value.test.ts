// One variable's text against its declaration: a refusal names the rule that was broken, not the
// type the value already satisfies, and a `url`'s own `pattern` is read rather than dropped.

import { afterEach, describe, expect, test } from 'bun:test';
import { checkEnv, defineEnv, type EnvSchema, resetEnvWarnings } from './env';
import { installLogSink } from './logger';

afterEach(resetEnvWarnings);

const issuesOf = (schema: EnvSchema, env: Record<string, string>): readonly string[] =>
  checkEnv(schema, { env: { ROLE: 'web', ...env } }).issues.map(
    ({ key, expected }) => `${key}: ${expected}`,
  );

describe('a refusal names the rule', () => {
  test('a pattern, and a bound on either side', () => {
    expect(
      issuesOf(
        {
          CODE: { type: 'string', pattern: /^[A-Z]{3}$/ },
          WORKERS: { type: 'integer', min: 1, max: 10 },
          RATIO: { type: 'number', max: 1 },
          ADMIN_PORT: { type: 'port', min: 1024 },
          PLAIN: { type: 'integer' },
        },
        { CODE: 'abc', WORKERS: '50', RATIO: '1.5', ADMIN_PORT: '80', PLAIN: 'x' },
      ),
    ).toEqual([
      'CODE: a non-empty string matching /^[A-Z]{3}$/',
      'WORKERS: an integer >= 1 and <= 10',
      'RATIO: a number <= 1',
      'ADMIN_PORT: an integer port 1-65535 >= 1024',
      'PLAIN: an integer',
    ]);
  });
});

test('the pattern of a secret is said to be there and never printed, nor by the fix', () => {
  const secret = { secret: true, pattern: /^sk_live_ada/ } as const;
  const schema = { KEY: { type: 'string', ...secret }, DSN: { type: 'url', ...secret } } as const;
  const report = checkEnv(schema, { env: { ROLE: 'web', KEY: 'sk_test', DSN: 'http://a.test' } });
  expect(report.issues[0]?.expected).toBe('a non-empty string matching its own pattern');
  expect(report.warnings?.[0]?.expected).toBe('an absolute URL matching its own pattern');
  expect(JSON.stringify([report.issues, report.warnings])).not.toContain('sk_live');
});

describe("a url's own pattern", () => {
  const schema = {
    HOOK_URL: { type: 'url', pattern: /^https:/g, required: false },
    SYNC_HOOK: { type: 'url', pattern: /^https:/, role: 'sync' },
  } as const satisfies EnvSchema;

  test('is read: the app boots with one line naming the variable and the rule', () => {
    const lines: string[] = [];
    const release = installLogSink((line) => lines.push(line));
    try {
      const env = {
        ROLE: 'web',
        HOOK_URL: 'http://hooks.example/a',
        SYNC_HOOK: 'http://b.example',
      };
      // The value is passed through as before: refusing it is the next major's.
      expect(defineEnv(schema, { env }).HOOK_URL).toBe('http://hooks.example/a');
    } finally {
      release();
    }
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      msg: 'env.unusable',
      keys: ['HOOK_URL'],
    });
    expect(lines[0]).toContain('HOOK_URL (expected an absolute URL matching /^https:/g)');
    expect(lines[0]).not.toContain('hooks.example');
  });

  test('a value it matches says nothing, twice over', () => {
    for (const _ of [1, 2]) {
      const report = checkEnv(schema, { env: { ROLE: 'web', HOOK_URL: 'https://hooks.example' } });
      expect(report).toEqual({ ok: true, issues: [], values: expect.anything() });
    }
  });

  // Resetting the declaration's own `lastIndex` threw a TypeError out of the boot.
  test('a frozen pattern is read, whatever its flags', () => {
    for (const pattern of [/^https:/, /^https:/g, /https:/y]) {
      pattern.lastIndex = 3;
      const frozen = { HOOK: { type: 'url', pattern: Object.freeze(pattern) } } as const;
      for (const _ of [1, 2]) {
        expect(checkEnv(frozen, { env: { HOOK: 'https://a.test' } }).warnings).toBeUndefined();
        expect(checkEnv(frozen, { env: { HOOK: 'http://a.test' } }).warnings).toHaveLength(1);
      }
    }
  });

  test('the line says what happens to the value: handed over as it is, refused next major', () => {
    const lines: string[] = [];
    const release = installLogSink((line) => lines.push(line));
    try {
      const HOOK_SAID = { type: 'url', pattern: /^https:/ } as const;
      const env = defineEnv({ HOOK_SAID }, { env: { HOOK_SAID: 'http://a.test' } });
      expect(env.HOOK_SAID).toBe('http://a.test');
    } finally {
      release();
    }
    expect(lines[0]).toContain('the app boots and is handed each value as it is set');
    expect(lines[0]).not.toContain('the first call that reads one fails');
  });

  test('a url that is not one is still refused', () => {
    expect(issuesOf(schema, { HOOK_URL: 'hooks' })).toEqual([
      'HOOK_URL: an absolute URL matching /^https:/g',
    ]);
  });
});
