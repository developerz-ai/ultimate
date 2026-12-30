// A required string that holds no usable value — only whitespace, or the `<value>` a fix line
// prints — boots with ONE warning that names the variable and never what it holds.

import { afterEach, describe, expect, test } from 'bun:test';
import { checkEnv, defineEnv, type EnvOptions, type EnvSchema, resetEnvWarnings } from './env';
import { isUltimateError, type UltimateError } from './errors';
import { installLogSink } from './logger';

// Said once per key per process, so a test that says it hands the next run a clean process.
afterEach(resetEnvWarnings);

/** Distinctive: a line carrying the value would carry these escapes. */
const BLANK = ' \t\u00a0\t ';

interface Boot {
  readonly lines: readonly string[];
  readonly env: Readonly<Record<string, unknown>>;
  readonly error: UltimateError | undefined;
}

/** One `defineEnv`, with every line the PROCESS logger wrote while it ran. */
function boot(schema: EnvSchema, env: NonNullable<EnvOptions['env']>): Boot {
  const lines: string[] = [];
  const release = installLogSink((line) => lines.push(line));
  try {
    return { lines, env: defineEnv(schema, { env: { ROLE: 'web', ...env } }), error: undefined };
  } catch (thrown) {
    if (!isUltimateError(thrown)) return expect.unreachable('defineEnv threw an uncoded error');
    return { lines, env: {}, error: thrown };
  } finally {
    release();
  }
}

const parsed = (line: string | undefined): Record<string, unknown> =>
  JSON.parse(line ?? '{}') as Record<string, unknown>;

describe('unit · a required string that is only whitespace', () => {
  test('the app boots, and one coded line names the variable and never its value', () => {
    const { lines, env, error } = boot(
      { BLANK_API_KEY: { type: 'string', secret: true } },
      { BLANK_API_KEY: BLANK },
    );
    expect(error).toBeUndefined();
    // Unchanged on this major: the app reads exactly what it read before the warning existed.
    expect(env['BLANK_API_KEY']).toBe(BLANK);
    expect(lines).toHaveLength(1);
    const line = parsed(lines[0]);
    expect(line['level']).toBe('warn');
    expect(line['code']).toBe('X_ENV_MISSING');
    expect(line['keys']).toEqual(['BLANK_API_KEY']);
    expect(line['cause']).toContain('BLANK_API_KEY (expected a string that is not blank)');
    expect(line['fix']).toBe(
      "grep -Hno -e '^BLANK_API_KEY=' .env*   # each line to correct: BLANK_API_KEY (a string that is not blank)",
    );
    expect(lines[0]).not.toContain('\\t');
    expect(lines[0]).not.toContain('\u00a0');
  });

  test('several blank variables are one line naming each, in declaration order', () => {
    const { lines } = boot(
      {
        MANY_A: { type: 'string' },
        MANY_OK: { type: 'string' },
        MANY_B: { type: 'string' },
        MANY_C: { type: 'string' },
      },
      { MANY_A: ' ', MANY_OK: 'set', MANY_B: '\n', MANY_C: '\t' },
    );
    expect(lines).toHaveLength(1);
    expect(parsed(lines[0])['keys']).toEqual(['MANY_A', 'MANY_B', 'MANY_C']);
    expect(parsed(lines[0])['fix']).toStartWith(
      "grep -Hno -e '^MANY_A=' -e '^MANY_B=' -e '^MANY_C=' .env*",
    );
  });

  test('a second defineEnv in one process repeats nothing, and still names a new blank key', () => {
    const first = { TWICE_A: { type: 'string' } } as const satisfies EnvSchema;
    const both = { ...first, TWICE_B: { type: 'string' } } as const satisfies EnvSchema;
    expect(boot(first, { TWICE_A: ' ' }).lines).toHaveLength(1);
    expect(boot(first, { TWICE_A: ' ' }).lines).toEqual([]);
    const { lines } = boot(both, { TWICE_A: ' ', TWICE_B: ' ' });
    expect(lines).toHaveLength(1);
    expect(parsed(lines[0])['keys']).toEqual(['TWICE_B']);
  });

  test('a default does not answer a blank value, so the key is named', () => {
    const { lines, env } = boot(
      { BLANK_BUCKET: { type: 'string', default: 'uploads' } },
      { BLANK_BUCKET: '  ' },
    );
    expect(env['BLANK_BUCKET']).toBe('  ');
    expect(parsed(lines[0])['keys']).toEqual(['BLANK_BUCKET']);
    // `''` is unset, as it always was: the default answers and there is nothing to say.
    expect(
      boot({ EMPTY_BUCKET: { type: 'string', default: 'uploads' } }, { EMPTY_BUCKET: '' }),
    ).toEqual({ lines: [], env: { EMPTY_BUCKET: 'uploads' }, error: undefined });
  });

  test('an optional key is not named: the app declared that it runs without it', () => {
    const { lines, env } = boot(
      {
        OPTIONAL_KEY: { type: 'string', required: false },
        // The way to declare a variable whose value may BE whitespace, typed `string`.
        SEPARATOR: { type: 'string', required: false, default: ',' },
      },
      { OPTIONAL_KEY: ' ', SEPARATOR: '\t' },
    );
    expect(lines).toEqual([]);
    expect(env).toEqual({ OPTIONAL_KEY: ' ', SEPARATOR: '\t' });
  });

  test('required is judged for this role and this environment', () => {
    const schema = {
      SCOPED_SYNC: { type: 'string', role: 'sync' },
      SCOPED_DEPLOY: { type: 'string', required: false, requiredIn: ['production'] },
    } as const satisfies EnvSchema;
    const blank = { SCOPED_SYNC: ' ', SCOPED_DEPLOY: ' ' };
    expect(boot(schema, { ...blank, ULTIMATE_ENV: 'development' }).lines).toEqual([]);
    const deployed = boot(schema, { ...blank, ULTIMATE_ENV: 'production' });
    expect(parsed(deployed.lines[0])['keys']).toEqual(['SCOPED_DEPLOY']);
    const sync = boot(schema, { ...blank, ROLE: 'sync', ULTIMATE_ENV: 'development' });
    expect(parsed(sync.lines[0])['keys']).toEqual(['SCOPED_SYNC']);
  });

  test('every other type, and a pattern, already refuse a blank: an error, and no warning', () => {
    const { lines, error } = boot(
      {
        TYPED_URL: { type: 'url' },
        TYPED_PORT: { type: 'port' },
        TYPED_NUMBER: { type: 'number' },
        TYPED_BOOLEAN: { type: 'boolean' },
        TYPED_ENUM: { type: 'enum', values: ['us', 'eu'] },
        TYPED_PATTERN: { type: 'string', pattern: /^sk_/ },
      },
      {
        TYPED_URL: ' ',
        TYPED_PORT: ' ',
        TYPED_NUMBER: ' ',
        TYPED_BOOLEAN: ' ',
        TYPED_ENUM: ' ',
        TYPED_PATTERN: ' ',
      },
    );
    expect(lines).toEqual([]);
    expect(error?.code).toBe('X_ENV_MISSING');
    for (const key of ['URL', 'PORT', 'NUMBER', 'BOOLEAN', 'ENUM', 'PATTERN']) {
      expect(error?.cause).toContain(`TYPED_${key} is not`);
    }
  });

  test('a boot refused for another key still names the blank one: one restart fixes both', () => {
    const { lines, error } = boot(
      { REFUSED_MISSING: { type: 'string' }, REFUSED_BLANK: { type: 'string' } },
      { REFUSED_BLANK: ' ' },
    );
    expect(error?.cause).toContain('REFUSED_MISSING is missing');
    // Not an offender on this major: the refusal is about the missing key alone.
    expect(error?.cause).not.toContain('REFUSED_BLANK');
    expect(parsed(lines[0])['keys']).toEqual(['REFUSED_BLANK']);
  });

  test('a declared fix is the one the line carries', () => {
    const FIX = 'x env check --json   # the key the Stripe dashboard shows';
    const { lines } = boot(
      { DECLARED_FIX_KEY: { type: 'string', fix: FIX } },
      { DECLARED_FIX_KEY: ' ' },
    );
    expect(parsed(lines[0])['fix']).toBe(FIX);
  });
});

describe('unit · the placeholder a fix line prints', () => {
  test("the refusal's own fix, pasted as it stands, boots with a warning and not in silence", () => {
    const schema = { PASTED_KEY: { type: 'string' } } as const satisfies EnvSchema;
    const fix = boot(schema, {}).error?.fix ?? '';
    // What `echo 'PASTED_KEY=<value>' >> .env…` puts in the file Bun loads on the next boot.
    const pasted = /^echo 'PASTED_KEY=(.*)' >> /.exec(fix)?.[1];
    expect(pasted).toBeDefined();
    const { lines, error } = boot(schema, { PASTED_KEY: pasted });
    expect(error).toBeUndefined();
    expect(parsed(lines[0])['keys']).toEqual(['PASTED_KEY']);
    expect(parsed(lines[0])['cause']).toContain('PASTED_KEY (expected your own value');
  });
});

describe('unit · checkEnv reports it beside the verdict', () => {
  const schema = {
    CHECKED_KEY: { type: 'string', secret: true },
    CHECKED_OK: { type: 'string' },
  } as const satisfies EnvSchema;

  test('ok stays true, the warning has the shape of an issue, and carries no value', () => {
    const report = checkEnv(schema, {
      env: { ROLE: 'web', CHECKED_KEY: BLANK, CHECKED_OK: 'set' },
    });
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.warnings).toEqual([
      {
        key: 'CHECKED_KEY',
        reason: 'invalid',
        expected: 'a string that is not blank',
        received: undefined,
        fix: "grep -Hno -e '^CHECKED_KEY=' .env*   # the line to set to a string that is not blank",
      },
    ]);
  });

  test('a clean environment has no warnings member at all', () => {
    const report = checkEnv(schema, { env: { ROLE: 'web', CHECKED_KEY: 'k', CHECKED_OK: 'set' } });
    expect('warnings' in report).toBe(false);
  });
});
