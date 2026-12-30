// The one rule for what of a thrown value a remote reader sees — and what the LOG keeps of the
// half it withholds. The logger redacts by field name, never by content, so the withheld half is
// logged as facts that cannot carry PII: the code, the error's name, and the frames.

import { afterEach, describe, expect, test } from 'bun:test';
import { structuredLogger, UltimateError } from '@ultimat3/core';
import { registerErrorStatus, resetErrorStatus, routineRefusal } from '@ultimat3/http';
import { discloseFailure } from './failure-disclosure';

/** A logger whose lines land in `lines`, at the level the withheld half is logged on. */
const capture = () => {
  const lines: string[] = [];
  return {
    lines,
    logger: structuredLogger({ level: 'error', writer: (line) => lines.push(line) }),
  };
};

describe('a withheld failure is logged without its content', () => {
  test('a foreign error with an email in its message: the address is in no log line', () => {
    const { lines, logger } = capture();
    const thrown = new Error('Key (email)=(ceo@corp.com) already exists');
    const shown = discloseFailure(thrown, logger, 'tool insertUser');
    expect(shown.cause).toBeUndefined();
    const log = lines.join('\n');
    expect(log).not.toContain('ceo@corp.com');
    expect(log).toContain('uncoded');
    expect(log).toContain('"name":"Error"');
    expect(log).toContain('failure-disclosure.test.ts');
  });

  test('a withheld 5xx cause stays out of the log; its code is in it', () => {
    const { lines, logger } = capture();
    const thrown = new UltimateError({
      code: 'X_INVARIANT',
      cause: 'tenant org-42 row for ceo@corp.com has no owner',
      fix: 'psql -c "select * from x_users where email = $EMAIL"   # EMAIL=ceo@corp.com',
    });
    discloseFailure(thrown, logger, 'hive member 0');
    const log = lines.join('\n');
    expect(log).not.toContain('ceo@corp.com');
    expect(log).not.toContain('org-42');
    expect(log).toContain('X_INVARIANT');
  });

  test('a message spanning several lines leaves none of them in the frames', () => {
    const { lines, logger } = capture();
    discloseFailure(new Error('first line\nsecond: ceo@corp.com\n    at not-a-frame'), logger, 'x');
    expect(lines.join('\n')).not.toContain('ceo@corp.com');
  });

  // #773: Bun can hand back a stack whose `name: message` line is a bare `Error`. Skipping the
  // message's two lines off THAT stack ate the first frame, so the log said nowhere it was thrown.
  test('a stack whose header the runtime dropped still logs its first frame', () => {
    const { lines, logger } = capture();
    const thrown = {
      name: 'TypeError',
      message: 'first line\nsecond: ceo@corp.com',
      stack: 'Error\n    at insertUser (users.ts:4:2)',
    };
    discloseFailure(thrown, logger, 'tool insertUser');
    expect(lines.join('\n')).toContain('at insertUser (users.ts:4:2)');
    expect(lines.join('\n')).not.toContain('ceo@corp.com');
  });

  test('a shown failure logs nothing', () => {
    const { lines, logger } = capture();
    const shown = discloseFailure(
      new UltimateError({ code: 'X_INPUT_INVALID', cause: 'title is required', fix: 'send one' }),
      logger,
      'x',
    );
    expect(shown.cause).toBe('title is required');
    expect(lines).toEqual([]);
  });
});

// The rule `@ultimat3/http` and `@ultimat3/mcp` log by: an open breaker refuses every agent's call,
// and an `error` line for each of them pages somebody for a refusal that worked.
describe('a 503 the app refuses on purpose', () => {
  afterEach(resetErrorStatus);
  const levelOf = (
    mark: (error: UltimateError) => UltimateError,
    meta?: { retryAfterSeconds: number },
  ) => {
    registerErrorStatus({ X_PARTNER_DEGRADED: 503 });
    const lines: { level: string; code: string }[] = [];
    const shown = discloseFailure(
      mark(
        new UltimateError({
          code: 'X_PARTNER_DEGRADED',
          cause: 'breaker at db-1.internal',
          fix: 'x logs',
          ...(meta === undefined ? {} : { meta }),
        }),
      ),
      structuredLogger({ level: 'info', writer: (line) => lines.push(JSON.parse(line)) }),
      'tool partner',
    );
    // Withheld from the model whatever the level is: the mark says who to wake, never what to show.
    expect(shown).toEqual({ code: 'X_PARTNER_DEGRADED', cause: undefined, fix: undefined });
    expect(lines.map((line) => line.code)).toEqual(['X_PARTNER_DEGRADED']);
    return lines[0]?.level;
  };

  test('marked and saying when to come back is a warn line', () => {
    expect(levelOf(routineRefusal, { retryAfterSeconds: 30 })).toBe('warn');
  });

  test('without the mark, or without the delay, it stays an error line', () => {
    expect(levelOf((error) => error, { retryAfterSeconds: 30 })).toBe('error');
    expect(levelOf(routineRefusal)).toBe('error');
  });
});
