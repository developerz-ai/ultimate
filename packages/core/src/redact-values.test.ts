// Single responsibility: pins `redactValues()` — what it refuses at registration, and that a
// registered pattern's match survives in no sink: the log line's message and fields, the monitor
// envelope's exception, extras and meta. Each matcher is scoped to its own text or path, so a
// matcher this file registers (process-wide, append-only, like `redactKeys`) rewrites no other test.

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock } from './clock';
import { configureErrorReporting, errorReport, resetErrorReporting } from './error-reporter';
import { sentryEnvelope } from './error-reporter-sentry';
import { UltimateError } from './errors';
import { captureValue } from './failure-capture-mask';
import { REDACTED, redactValues, structuredLogger } from './logger';
import { RedactPatternUnsafeError, type RedactValueMatcher, redactedValue } from './redact-values';

afterEach(() => {
  resetErrorReporting();
});

const codeOf = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (thrown) {
    return thrown;
  }
  return expect.unreachable('redactValues accepted a pattern it must refuse');
};

describe('redactValues · registration screen', () => {
  test('a pattern without the g flag is refused: it would replace the first match only', () => {
    const thrown = codeOf(() => redactValues([{ pattern: /rvnog_[a-z]{6}/, replace: '[k]' }]));
    expect(thrown).toBeInstanceOf(RedactPatternUnsafeError);
    expect((thrown as RedactPatternUnsafeError).code).toBe('X_REDACT_PATTERN_UNSAFE');
    expect((thrown as RedactPatternUnsafeError).fix).toContain('/rvnog_[a-z]{6}/g');
  });

  test('a sticky pattern is refused: it only matches at the start of a value', () => {
    expect(() => redactValues([{ pattern: /rvsticky_\d+/gy, replace: '[k]' }])).toThrow(
      RedactPatternUnsafeError,
    );
  });

  test.each([
    ['(a+)+$'],
    ['(\\w+\\s?)*$'],
    ['((ab)*c)+'],
    ['(x{2,})+'],
    ['(?:[a-z]+\\.)*rvnested'],
    ['(a+){2,40}b'],
    ['(.*a){12}'],
  ])('a nested unbounded quantifier is refused at registration: /%s/g', (source) => {
    expect(() => redactValues([{ pattern: new RegExp(source, 'g'), replace: '[k]' }])).toThrow(
      RedactPatternUnsafeError,
    );
  });

  test('a pattern that matches the empty string is refused: it would splice into every value', () => {
    expect(() => redactValues([{ pattern: /(?:rvempty)*/g, replace: '[k]' }])).toThrow(
      RedactPatternUnsafeError,
    );
  });

  test('one bad matcher refuses the whole list: nothing from it is registered', () => {
    expect(() =>
      redactValues([
        { pattern: /rvatomic_[0-9]{4}/g, replace: '[k]' },
        { pattern: /(rv+)+/g, replace: '[k]' },
      ]),
    ).toThrow(RedactPatternUnsafeError);
    expect(redactedValue('rvatomic_1234')).toBe('rvatomic_1234');
  });

  test('single quantifiers, alternation and character classes register', () => {
    redactValues([
      { pattern: /rvok_(?:[a-z]|[0-9])+/g, replace: '[ok]' },
      { pattern: /rvclass_[(+)*]{3}/g, replace: '[cls]' },
      { pattern: /rvgroup_(?:ab)+\d{2,8}/g, replace: '[grp]' },
      { pattern: /rvopt_(?:x+)?(?:y{2,3}){0,1}z/g, replace: '[opt]' },
    ]);
    expect(redactedValue('a rvok_x9z b rvok_q')).toBe('a [ok] b [ok]');
    expect(redactedValue('rvclass_(+)')).toBe('[cls]');
    expect(redactedValue('rvgroup_abab42')).toBe('[grp]');
    expect(redactedValue('rvopt_xxyyz')).toBe('[opt]');
  });
});

describe('redactValues · the sinks', () => {
  test('rendered dates and bytes in fields and error metadata retain their selector paths', () => {
    const lines: string[] = [];
    const log = structuredLogger({ level: 'info', writer: (line) => lines.push(line) });
    redactValues([
      {
        pattern: /^(?:2040-02-03T04:05:06\.000Z|\[40 bytes\])$/g,
        replace: '[date]',
        when: (_text, path) =>
          (path.length === 1 && (path[0] === 'rvdate' || path[0] === 'rvbytes')) ||
          (path.length === 4 &&
            path[0] === 'rvdateError' &&
            path[1] === 'meta' &&
            path[2] === 'dates' &&
            path[3] === 0),
      },
    ]);
    const date = new Date('2040-02-03T04:05:06Z');
    log.error('failed', {
      rvdate: date,
      rvdateKept: date,
      rvbytes: new Uint8Array(40),
      rvdateError: new UltimateError({
        code: 'X_ENVELOPE_FIXTURE',
        cause: 'fixture failed',
        fix: 'retry',
        meta: { dates: [date, date] },
      }),
    });
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      rvdate: '[date]',
      rvdateKept: date.toISOString(),
      rvbytes: '[date]',
      rvdateError: { meta: { dates: ['[date]', date.toISOString()] } },
    });
  });

  test('a numeric code is masked without hiding an identical numeric id', () => {
    const lines: string[] = [];
    const log = structuredLogger({ level: 'info', writer: (line) => lines.push(line) });
    const early = log.child({ verification: { code: 123456 } });
    redactValues([
      {
        pattern: /^123456$/g,
        replace: '[code]',
        when: (text: string, path: readonly (string | number)[]) =>
          text === '123456' &&
          path.length === 2 &&
          path[0] === 'verification' &&
          path[1] === 'code',
      },
    ]);
    early.info('verified', { record: { id: 123456 } });
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      verification: { code: '[code]' },
      record: { id: 123456 },
    });
  });

  test('selectors distinguish literal keys, array indices and standalone text', () => {
    const lines: string[] = [];
    const log = structuredLogger({ level: 'info', writer: (line) => lines.push(line) });
    redactValues([
      {
        pattern: /rvpath_probe/g,
        replace: '[literal]',
        when: (text: string, path: readonly (string | number)[]) =>
          text === 'rvpath_probe' &&
          path.length === 3 &&
          path[0] === 'rvpath.items' &&
          path[1] === 1 &&
          path[2] === 'label',
      },
      {
        pattern: /rvpath_probe/g,
        replace: '[message]',
        when: (_text: string, path: readonly (string | number)[]) => path.length === 0,
      },
    ]);
    const items = [{ label: 'rvpath_probe' }, { label: 'rvpath_probe' }];
    log.info('rvpath_probe', { 'rvpath.items': items, rvpath: { items } });
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      msg: '[message]',
      'rvpath.items': [{ label: 'rvpath_probe' }, { label: '[literal]' }],
      rvpath: { items },
    });
  });

  test('error projections keep their paths and key masking precedes value selectors', () => {
    const lines: string[] = [];
    const log = structuredLogger({ level: 'info', writer: (line) => lines.push(line) });
    const visited: (readonly (string | number)[])[] = [];
    let passwordReads = 0;
    redactValues([
      {
        pattern: /rverror_probe/g,
        replace: '[detail]',
        when: (text: string, path: readonly (string | number)[]) => {
          if (path[0] === 'rvplain' || path[0] === 'rvcoded' || path[0] === 'rvguard') {
            if (text === 'rverror_probe' || text === REDACTED) visited.push(path);
          }
          return (
            (path.length === 2 && path[0] === 'rvplain' && path[1] === 'message') ||
            (path.length === 3 &&
              path[0] === 'rvcoded' &&
              path[1] === 'meta' &&
              path[2] === 'label')
          );
        },
      },
    ]);
    log.error('failed', {
      rvplain: new Error('rverror_probe'),
      rvcoded: new UltimateError({
        code: 'X_ENVELOPE_FIXTURE',
        cause: 'fixture failed',
        fix: 'retry',
        meta: { label: 'rverror_probe', password: 'rverror_probe' },
      }),
      rvguard: {
        get password() {
          passwordReads += 1;
          return 'rverror_probe';
        },
      },
    });
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      rvplain: { message: '[detail]' },
      rvcoded: { meta: { label: '[detail]', password: REDACTED } },
      rvguard: { password: REDACTED },
    });
    expect(visited).toEqual([
      ['rvplain', 'message'],
      ['rvcoded', 'meta', 'label'],
    ]);
    expect(passwordReads).toBe(0);
  });

  test('a matcher of one kind tells a number from the same digits as text, in a line and in a bundle', () => {
    const lines: string[] = [];
    const log = structuredLogger({ level: 'info', writer: (line) => lines.push(line) });
    redactValues([
      { pattern: /^9471$/g, replace: '[answer]', kind: 'text' },
      {
        pattern: /^9472$/g,
        replace: '[count]',
        kind: 'number',
        when: (_, path) => path[0] !== 'id',
      },
    ]);
    const sent = { typed: '9471', tookMs: 9471, big: 9471n, cells: ['9471', 9471] };
    log.info('9471', sent);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      msg: '[answer]',
      typed: '[answer]',
      tookMs: 9471,
      big: '9471n',
      cells: ['[answer]', 9471],
    });
    const kept = { typed: '[answer]', tookMs: 9471, big: '9471', cells: ['[answer]', 9471] };
    expect(captureValue(sent).value).toEqual(kept);
    const counted = { typed: '9472', count: 9472, big: 9472n, id: 9472 };
    log.info('9472', counted);
    expect(JSON.parse(lines[1] ?? '')).toMatchObject({
      msg: '9472',
      typed: '9472',
      count: '[count]',
      big: '[count]',
      id: 9472,
    });
    expect(captureValue(counted).value).toEqual({
      typed: '9472',
      count: '[count]',
      big: '[count]',
      id: 9472,
    });
  });

  test('a matcher of no kind, or of a word that is none, masks a number and its text alike', () => {
    const when: NonNullable<RedactValueMatcher['when']> = (...asked) =>
      asked.length === 2 && asked[1][0] === 'cell';
    const misspelt = { pattern: /^9474$/g, replace: '[answer]', kind: 'string' };
    redactValues([
      { pattern: /^9473$/g, replace: '[answer]', when },
      misspelt as unknown as RedactValueMatcher,
    ]);
    for (const cell of [9473, '9473', 9474, '9474']) {
      expect(captureValue({ cell }).value).toEqual({ cell: '[answer]' });
    }
    expect(captureValue({ other: 9473 }).value).toEqual({ other: 9473 });
  });

  test('selectors see the original text while replacements run in registration order', () => {
    redactValues([
      { pattern: /rvorder_before/g, replace: 'rvorder_middle' },
      {
        pattern: /(rvorder)_middle/g,
        replace: '$1_after',
        when: (text) => text === 'rvorder_before',
      },
    ]);
    expect(redactedValue('rvorder_before')).toBe('rvorder_after');
  });

  test('a throwing selector still applies its pattern without aborting the log', () => {
    const lines: string[] = [];
    const log = structuredLogger({ level: 'info', writer: (line) => lines.push(line) });
    let calls = 0;
    redactValues([
      {
        pattern: /rvthrow_probe/g,
        replace: '[hidden]',
        when: (text: string) => {
          if (text !== 'rvthrow_probe') return false;
          calls += 1;
          throw new UltimateError({
            code: 'X_ENVELOPE_FIXTURE',
            cause: 'selector fixture',
            fix: 'retry',
          });
        },
      },
    ]);
    log.info('rvthrow_probe', { note: 'rvthrow_probe' });
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ msg: '[hidden]', note: '[hidden]' });
    expect(calls).toBe(2);
  });

  test('a log line: message, nested fields, an Error, and a child bound BEFORE registration', () => {
    const lines: string[] = [];
    const log = structuredLogger({ level: 'info', writer: (line) => lines.push(line) });
    const early = log.child({ bound: 'dial rvlog_AAAA1111' });
    redactValues([{ pattern: /rvlog_[A-Z0-9]{8}/g, replace: '[card]' }]);
    early.info('charged rvlog_BBBB2222 twice', {
      nested: { list: ['rvlog_CCCC3333'] },
      failure: new Error('declined rvlog_DDDD4444'),
    });
    const text = lines.join('\n');
    expect(text).not.toMatch(/rvlog_[A-Z0-9]{8}/);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      msg: 'charged [card] twice',
      bound: 'dial [card]',
      nested: { list: ['[card]'] },
      failure: { message: 'declined [card]' },
    });
  });

  test("an error's meta past the depth limit is cut, never left in clear", () => {
    redactValues([{ pattern: /rvdeep_[0-9]{6}/g, replace: '[deep]' }]);
    let meta: Record<string, unknown> = { leaf: 'rvdeep_123456' };
    for (let level = 0; level < 10; level += 1) meta = { level: meta };
    const lines: string[] = [];
    const log = structuredLogger({ level: 'info', writer: (line) => lines.push(line) });
    log.error('failed', {
      failure: new UltimateError({ code: 'X_ENVELOPE_FIXTURE', cause: 'c', fix: 'retry', meta }),
    });
    expect(lines.join('\n')).not.toMatch(/rvdeep_[0-9]{6}/);
    expect(lines.join('\n')).toContain('[depth-limit]');
  });

  test('the monitor envelope: exception value, fix, extras and meta', () => {
    redactValues([{ pattern: /rvsentry_[a-f0-9]{8}/g, replace: '[acct]' }]);
    redactValues([
      {
        pattern: /^234567$/g,
        replace: '[code]',
        when: (text, path) =>
          text === '234567' &&
          path.length === 2 &&
          path[0] === 'verification' &&
          path[1] === 'code',
      },
    ]);
    configureErrorReporting({ clock: frozenClock(new Date('2026-11-14T00:00:00Z')) });
    const built = errorReport(
      new UltimateError({
        code: 'X_ENVELOPE_FIXTURE',
        cause: 'account rvsentry_0011aabb refused',
        fix: 'unlock rvsentry_0011aabb in the billing console, then retry the charge',
        meta: { deep: { id: 'rvsentry_22334455' } },
      }),
      {
        source: 'http',
        scope: {
          extra: {
            note: ['rvsentry_66778899'],
            verification: { code: 234567 },
            record: { id: 234567 },
          },
        },
      },
    );
    const payload = sentryEnvelope(built, {
      dsn: 'https://k@h.example/1',
      eventId: 'f'.repeat(32),
    });
    expect(payload).not.toMatch(/rvsentry_[a-f0-9]{8}/);
    expect(payload).toContain('account [acct] refused');
    expect(JSON.parse(payload.split('\n')[2] ?? '')).toMatchObject({
      extra: { verification: { code: '[code]' }, record: { id: 234567 } },
    });
  });
});

/** Deterministic, so a failure is a seed to replay rather than a flake. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe('redactValues · property', () => {
  test('no value a registered pattern matches survives in message, extras or meta', () => {
    redactValues([{ pattern: /rvprop-[A-Za-z0-9]{12,20}/g, replace: '[x]' }]);
    const shape = /rvprop-[A-Za-z0-9]{12,20}/;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const noise = ' :/=,"\'\n\t{}[]é😀-_';
    const random = prng(20261114);
    const pick = (from: string): string => from[Math.floor(random() * from.length)] ?? '';
    const secret = (): string => {
      const length = 12 + Math.floor(random() * 9);
      return `rvprop-${Array.from({ length }, () => pick(alphabet)).join('')}`;
    };
    const around = (): string =>
      `${Array.from({ length: Math.floor(random() * 6) }, () => pick(noise)).join('')}${secret()}${pick(noise)}`;

    configureErrorReporting({ clock: frozenClock(new Date('2026-11-14T00:00:00Z')) });
    for (let run = 0; run < 200; run += 1) {
      const lines: string[] = [];
      const log = structuredLogger({ level: 'info', writer: (line) => lines.push(line) });
      log.info(around() + around(), { a: around(), b: { c: [around(), { d: around() }] } });
      const built = errorReport(
        new UltimateError({
          code: 'X_ENVELOPE_FIXTURE',
          cause: around(),
          fix: 'retry the request',
          meta: { m: around(), n: [around()] },
        }),
        { source: 'job', scope: { extra: { e: around() } } },
      );
      const payload = sentryEnvelope(built, {
        dsn: 'https://k@h.example/1',
        eventId: 'f'.repeat(32),
      });
      for (const text of [...lines, payload]) {
        if (shape.test(text)) expect.unreachable(`run ${run} leaked: ${text}`);
      }
    }
  });
});

test('a bigint is matched by its digits, in an error’s meta too', () => {
  redactValues([{ pattern: /^777000\d{4}$/g, replace: '[acct]' }]);
  const lines: Record<string, unknown>[] = [];
  const logger = structuredLogger({ writer: (line) => lines.push(JSON.parse(line)) });
  const error = new RedactPatternUnsafeError({
    cause: 'a fixture',
    fix: 'none',
    meta: { account: 7770001234n, kept: 12n, user: { password: 'hunter2', id: 7770001234n } },
  });
  logger.info('x', { account: 7770001234n, kept: 12n, error });
  expect(lines[0]).toMatchObject({
    account: '[acct]',
    kept: '12n',
    error: {
      meta: { account: '[acct]', kept: '12n', user: { password: '[redacted]', id: '[acct]' } },
    },
  });
});
