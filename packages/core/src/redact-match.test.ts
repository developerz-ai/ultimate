// `redactValues()` matchers that are told where a value sits (`when`) and that read numbers
// (`numbers`). Both are asked for: a matcher naming neither rewrites exactly what it always did.
// Patterns here match only their own probes: registration is process-wide and append-only.

import { describe, expect, test } from 'bun:test';
import { UltimateError } from './errors';
import { redactValues, structuredLogger } from './logger';
import { applyMatcher, type RedactValueMatcher } from './redact-match';

const lineOf = (message: string, fields?: Record<string, unknown>): Record<string, unknown> => {
  const lines: string[] = [];
  structuredLogger({ level: 'info', writer: (line) => lines.push(line) }).info(message, fields);
  return JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
};

describe('when · the matcher is told the field', () => {
  test("an app's own id stays and a secret spelt alike goes", () => {
    const asked: [string, readonly string[]][] = [];
    redactValues([
      {
        pattern: /\bRW[0-9]{8}\b/g,
        replace: '[acct]',
        when: (match, path) => {
          asked.push([match, path]);
          return path.at(-1) !== 'importId';
        },
      },
    ]);
    const line = lineOf('paid RW00000001', {
      importId: 'RW00000002',
      order: { lines: [{ iban: 'RW00000003', importId: 'RW00000004' }], refs: ['RW00000005'] },
      failure: new Error('declined RW00000006'),
      refusal: new UltimateError({
        code: 'X_WHEN_FIXTURE',
        cause: 'c RW00000007',
        fix: 'f',
        meta: { importId: 'RW00000008' },
      }),
    });
    expect(line).toMatchObject({
      msg: 'paid [acct]',
      importId: 'RW00000002',
      order: { lines: [{ iban: '[acct]', importId: 'RW00000004' }], refs: ['[acct]'] },
      failure: { message: 'declined [acct]' },
      refusal: { cause: 'c [acct]', meta: { importId: 'RW00000008' } },
    });
    expect(asked).toEqual([
      ['RW00000001', []],
      ['RW00000002', ['importId']],
      ['RW00000003', ['order', 'lines', 'iban']],
      ['RW00000004', ['order', 'lines', 'importId']],
      ['RW00000005', ['order', 'refs']],
      ['RW00000006', ['failure', 'message']],
      ['RW00000007', ['refusal', 'cause']],
      // A stack opens with the error's own message, so it holds what the cause does.
      ['RW00000007', ['refusal', 'stack']],
      ['RW00000008', ['refusal', 'meta', 'importId']],
    ]);
  });

  test('two matches in one text are asked about apart', () => {
    redactValues([
      {
        pattern: /\brwm_\d+\b/g,
        replace: '[n]',
        when: (match) => Number(match.slice(4)) % 2 === 0,
      },
    ]);
    expect(lineOf('rwm_1 rwm_2 rwm_3 rwm_4')['msg']).toBe('rwm_1 [n] rwm_3 [n]');
  });

  test('a predicate that throws, or answers nothing, redacts', () => {
    redactValues([
      {
        pattern: /\brwt_\d+\b/g,
        replace: '[t]',
        when: () => {
          throw new UltimateError({ code: 'X_WHEN_FIXTURE', cause: 'c', fix: 'f' });
        },
      },
      {
        pattern: /\brwu_\d+\b/g,
        replace: '[u]',
        when: (() => undefined) as unknown as () => boolean,
      },
    ]);
    expect(lineOf('rwt_1 rwu_1')['msg']).toBe('[t] [u]');
  });
});

describe('numbers · a number field is offered only to a matcher that asked', () => {
  test('a matcher written for text never sees a count', () => {
    redactValues([{ pattern: /777000\d{4}/g, replace: '[text only]' }]);
    expect(lineOf('m', { page: 7770001234, note: '7770001234' })).toMatchObject({
      page: 7770001234,
      note: '[text only]',
    });
  });

  test('with `numbers`, a match goes and everything else stays a NUMBER', () => {
    redactValues([
      {
        pattern: /888000\d{4}/g,
        replace: '[card]',
        numbers: true,
        when: (_match, path) => path[0] !== 'page',
      },
    ]);
    const line = lineOf('m', {
      card: 8880001234,
      big: 8880001234n,
      deep: { list: [8880001234, 7] },
      page: 8880001234,
      took: 12.5,
      other: 12n,
    });
    expect(line).toMatchObject({
      card: '[card]',
      big: '[card]',
      deep: { list: ['[card]', 7] },
      page: 8880001234,
      took: 12.5,
      other: '12n',
    });
  });
});

describe('when · the replacement means what it means without one', () => {
  const always: RedactValueMatcher['when'] = () => true;
  const text = 'ab12-cd34 ef56';

  test.each([
    ['[$&]'],
    ['$1/$2'],
    ['$2$1$1'],
    ['$$1'],
    ['$`|'],
    ["|$'"],
    ['$3'],
    ['$0'],
    ['$01'],
    ['$10'],
    ['$12'],
    ['$<letters>'],
    ['$<none>'],
    ['$<open'],
    ['$'],
    ['$x'],
  ])('%s', (replace) => {
    for (const pattern of [
      /([a-z]{2})(\d\d)/g,
      /(?<letters>[a-z]{2})(?<digits>\d\d)/g,
      /(?:([a-z])|(\d))+?/g,
      /\d\d/g,
    ]) {
      expect(applyMatcher({ pattern, replace, when: always }, text, undefined, undefined)).toBe(
        text.replace(pattern, replace),
      );
    }
  });
});

test('bytes in a field are said by their size, never one key per byte', () => {
  expect(
    lineOf('m', { body: new Uint8Array(2_000_000), list: [new Uint16Array(2)] }),
  ).toMatchObject({ body: '[2000000 bytes]', list: ['[4 bytes]'] });
});
