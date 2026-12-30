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
    // Of this run alone: a matcher an earlier run of the file registered would rewrite it first.
    const probe = `RW${crypto.randomUUID().slice(0, 8)}n`;
    const asked: [string, readonly string[]][] = [];
    redactValues([
      {
        pattern: new RegExp(`\\b${probe}[0-9]\\b`, 'g'),
        replace: '[acct]',
        when: (match, path) => {
          asked.push([match, path]);
          return path.at(-1) !== 'importId';
        },
      },
    ]);
    const line = lineOf(`paid ${probe}1`, {
      importId: `${probe}2`,
      order: { lines: [{ iban: `${probe}3`, importId: `${probe}4` }], refs: [`${probe}5`] },
      failure: new Error(`declined ${probe}6`),
      refusal: new UltimateError({
        code: 'X_WHEN_FIXTURE',
        cause: `c ${probe}7`,
        fix: 'f',
        meta: { importId: `${probe}8` },
      }),
    });
    expect(line).toMatchObject({
      msg: 'paid [acct]',
      importId: `${probe}2`,
      order: { lines: [{ iban: '[acct]', importId: `${probe}4` }], refs: ['[acct]'] },
      failure: { message: 'declined [acct]' },
      refusal: { cause: 'c [acct]', meta: { importId: `${probe}8` } },
    });
    expect(asked).toEqual([
      [`${probe}1`, []],
      [`${probe}2`, ['importId']],
      [`${probe}3`, ['order', 'lines', 'iban']],
      [`${probe}4`, ['order', 'lines', 'importId']],
      [`${probe}5`, ['order', 'refs']],
      [`${probe}6`, ['failure', 'message']],
      [`${probe}7`, ['refusal', 'cause']],
      // A stack opens with the error's own message, so it holds what the cause does.
      [`${probe}7`, ['refusal', 'stack']],
      [`${probe}8`, ['refusal', 'meta', 'importId']],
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
    // With no named group `$<` is two characters, and what follows it is still expanded.
    ['$<$&>'],
    ['$<a$1b>'],
    ['$<$$>'],
    ['$<$<letters>$&'],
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
