// The `error-map` stage's one log line, driven through the real stage runner with a real
// context. `logger.emit()` redacts `bound`, `contextFields` and `fields` — and never `msg` — so
// a cause interpolated into the message reached the log store past every rule that exists to
// stop it. A rejected `{"password":"…"}` was written verbatim, at 4xx, which is logged and not
// reported and therefore kept for the full retention.
import { beforeEach, describe, expect, test } from 'bun:test';
import { structuredLogger, UltimateError } from '@ultimat3/core';
import { defineHttpConfig } from './config';
import { requestContext } from './context';
import { routineRefusal } from './error-log-level';
import { bodyInvalid, unauthenticated } from './errors';
import { resetRefusalLog } from './refusal-log';
import { UltimateRequest } from './request';
import { httpRouter } from './router';
import { stageRunners } from './stages';

// The routine-refusal window is per process: another suite's login wall on the same route label
// within a minute demoted this file's line to `debug` in a full run, never alone.
beforeEach(() => resetRefusalLog());

const config = defineHttpConfig({ rateLimit: { scope: 'process' }, dev: false, buildId: null });

const runErrorMap = async (error: unknown) => {
  const lines: Record<string, unknown>[] = [];
  const url = new URL('http://app.test/login');
  const ctx = requestContext({
    url,
    method: 'POST',
    role: 'web',
    config,
    logger: structuredLogger({
      level: 'trace',
      writer: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    }),
  });
  ctx.error = error;
  const run = stageRunners({
    table: httpRouter([]),
    config,
    limiter: {
      scope: 'process',
      check: async () => never(),
      peek: async () => never(),
      headers: () => ({}),
      assert: async () => never(),
    },
    hooks: {},
    middleware: [],
  });
  const response = await run['error-map'](
    new UltimateRequest(new Request(url, { method: 'POST' }), ctx),
    ctx,
  );
  return { lines, response };
};

const never = (): never => {
  expect.unreachable('the limiter is not consulted by the error-map stage');
};

describe('the error-map log line', () => {
  test('msg is the CODE alone — nothing variable is interpolated into it', async () => {
    const { lines } = await runErrorMap(
      bodyInvalid('/login', ['password: expected at least 12 chars, received a string of 7']),
    );
    const [line] = lines;
    expect(line?.['msg']).toBe('X_BODY_INVALID');
  });

  test('the cause is a FIELD, which is the only path redaction can reach', async () => {
    const { lines } = await runErrorMap(
      bodyInvalid('/login', ['password: expected at least 12 chars, received a string of 7']),
    );
    const [line] = lines;
    expect(String(line?.['cause'])).toContain('password:');
    expect(line?.['status']).toBe(422);
  });

  // The regression, stated as the property rather than as one value: whatever a cause carries,
  // the message never carries it too.
  test('the message never repeats the cause', async () => {
    const { lines } = await runErrorMap(bodyInvalid('/login', ['password: secret']));
    const [line] = lines;
    expect(String(line?.['msg'])).not.toContain('secret');
    expect(String(line?.['msg'])).not.toContain('password');
  });

  // The line goes through `ctx.logger`, the child `requestContext` builds — which is the
  // member `asCtx` used to assert and never set.
  test('the line carries the request and trace ids without being told', async () => {
    const { lines } = await runErrorMap(bodyInvalid('/login', ['nope']));
    const [line] = lines;
    expect(String(line?.['requestId']).length).toBeGreaterThan(0);
    expect(String(line?.['traceId'])).toMatch(/^[0-9a-f]{32}$/);
  });
});

// Every 4xx was logged at `error`, so an alert on error lines paged for a mistyped URL. The level
// now distinguishes server faults, deliberate refusals and the caller's own mistakes.
describe('the level follows the status', () => {
  const coded = (code: string) => new UltimateError({ code, cause: 'c', fix: 'x routes list' });
  test.each([
    ['X_INTERNAL', 'error'],
    ['X_UNAUTHENTICATED', 'warn'],
    ['X_FORBIDDEN', 'warn'],
    ['X_RATE_LIMITED', 'warn'],
    ['X_ROUTE_NOT_FOUND', 'info'],
    ['X_PATH_INVALID', 'info'],
    ['X_BODY_INVALID', 'info'],
  ])('%s logs at %s', async (code, level) => {
    const { lines } = await runErrorMap(coded(code));
    const [line] = lines;
    expect(line?.['level']).toBe(level);
  });
});

describe('only a marked 503 with a usable delay logs at warn', () => {
  const cases = [
    ['marked 503 with a delay', 'X_OVERLOADED', true, 4.2, 503, '5', 'warn'],
    ['unmarked 503 with a delay', 'X_OVERLOADED', false, 4.2, 503, '5', 'error'],
    ['marked 503 without a delay', 'X_OVERLOADED', true, undefined, 503, null, 'error'],
    ['marked 503 with an invalid delay', 'X_OVERLOADED', true, -1, 503, null, 'error'],
    ['marked 503 with an exponential delay', 'X_OVERLOADED', true, 1e21, 503, null, 'error'],
    [
      'marked 503 below the exponential boundary',
      'X_OVERLOADED',
      true,
      1e20,
      503,
      '100000000000000000000',
      'warn',
    ],
    ['marked 504 with a delay', 'X_TIMEOUT', true, 4.2, 504, '5', 'error'],
  ] as const;
  test.each(cases)('%s', async (_name, code, marked, seconds, status, retryAfter, level) => {
    const error = new UltimateError({
      code,
      cause: 'try later',
      fix: 'x routes list',
      ...(seconds === undefined ? {} : { meta: { retryAfterSeconds: seconds } }),
    });
    const { lines, response } = await runErrorMap(marked ? routineRefusal(error) : error);
    expect(response?.status).toBe(status);
    expect(response?.headers.get('retry-after')).toBe(retryAfter);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['level']).toBe(level);
  });

  test('a delay getter is read once for both the level and header', async () => {
    let reads = 0;
    const error = routineRefusal(
      new UltimateError({
        code: 'X_OVERLOADED',
        cause: 'try later',
        fix: 'x routes list',
        meta: {
          get retryAfterSeconds() {
            return ++reads === 1 ? 4.2 : undefined;
          },
        },
      }),
    );
    const { lines, response } = await runErrorMap(error);
    expect(response?.status).toBe(503);
    expect(response?.headers.get('retry-after')).toBe('5');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['level']).toBe('warn');
    expect(reads).toBe(1);
  });
});

// An anonymous visit to a signed-in page is the pipeline's own refusal, and in production it is
// mostly scanners: at warn it buried the refusals worth a look. A credential a checker REJECTED
// (`X_UNAUTHENTICATED` from `@ultimat3/auth`, a bad token) stays warn — only the no-actor wall drops.
describe('the anonymous login wall is routine', () => {
  test("the auth stage's no-actor refusal logs at info", async () => {
    const { lines } = await runErrorMap(unauthenticated('/account'));
    const [line] = lines;
    expect(line?.['msg']).toBe('X_UNAUTHENTICATED');
    expect(line?.['status']).toBe(401);
    expect(line?.['level']).toBe('info');
  });

  test('the same code from anywhere else is still a refused credential, at warn', async () => {
    const rejected = new UltimateError({
      code: 'X_UNAUTHENTICATED',
      cause: 'wrong password',
      fix: 'x routes list',
    });
    const { lines } = await runErrorMap(rejected);
    const [line] = lines;
    expect(line?.['level']).toBe('warn');
  });
});
