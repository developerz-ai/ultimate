// The framework's own public `meta` keys: one reviewed table, held to rules a test enforces — a
// framework code, a 4xx refusal addressed to the caller, keys an app's declaration could also
// carry, and none whose name says secret. What `toProblem` does with them is the second describe.
import { afterEach, describe, expect, test } from 'bun:test';
import { metaKeyRefusal, UltimateError } from '@ultimat3/core';
import { toProblem } from './error-facts';
import { ERROR_STATUS } from './error-map';
import { problemMetaKeysFor, registerProblemMeta, resetProblemMeta } from './problem-meta';
import { FRAMEWORK_PROBLEM_META } from './problem-meta-framework';

/** A name that says what it holds is not a caller's: credentials, internals, raw input. */
const SECRET_SHAPED =
  /secret|token|password|passwd|credential|cookie|session|key$|hash|salt|sql|stack|excerpt|body|path|email|ip$/i;

const statusOf = (code: string): number | undefined =>
  Object.hasOwn(ERROR_STATUS, code) ? ERROR_STATUS[code as keyof typeof ERROR_STATUS] : undefined;

describe('FRAMEWORK_PROBLEM_META', () => {
  test('names X_METER_EXCEEDED’s meter, limit and resetsAt — and never its retryAfterSeconds', () => {
    expect(FRAMEWORK_PROBLEM_META.get('X_METER_EXCEEDED')).toEqual(['meter', 'limit', 'resetsAt']);
    expect(problemMetaKeysFor('X_METER_EXCEEDED')).toEqual(['meter', 'limit', 'resetsAt']);
  });

  test('every row is a framework code answered 4xx: a 5xx’s meta is the operator’s alone', () => {
    for (const code of FRAMEWORK_PROBLEM_META.keys()) {
      const status = statusOf(code);
      expect({ code, status: status !== undefined && status >= 400 && status < 500 }).toEqual({
        code,
        status: true,
      });
    }
  });

  test('every key passes the rule an app’s keys pass, and none is secret-shaped', () => {
    for (const [code, keys] of FRAMEWORK_PROBLEM_META) {
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect({ code, key, refusal: metaKeyRefusal(key) }).toEqual({
          code,
          key,
          refusal: undefined,
        });
        expect({ code, key, secretShaped: SECRET_SHAPED.test(key) }).toEqual({
          code,
          key,
          secretShaped: false,
        });
      }
    }
  });

  test('an app still cannot re-declare a framework row — the table is not negotiable', () => {
    expect(() => registerProblemMeta({ X_METER_EXCEEDED: ['meter', 'subject'] })).toThrow(
      'X_PROBLEM_META_INVALID',
    );
    expect(problemMetaKeysFor('X_METER_EXCEEDED')).toEqual(['meter', 'limit', 'resetsAt']);
  });

  test('names the MCP refusals’ recovery call: the caller’s own call, echoed back', () => {
    expect(FRAMEWORK_PROBLEM_META.get('X_MCP_USER_CONFIRMATION_REQUIRED')).toEqual([
      'resource',
      'action',
      'retry_with',
    ]);
    expect(FRAMEWORK_PROBLEM_META.get('X_MCP_WRONG_TOOL')).toEqual([
      'resource',
      'action',
      'called',
      'use_tool',
    ]);
    expect(problemMetaKeysFor('X_MCP_USER_CONFIRMATION_REQUIRED')).toEqual([
      'resource',
      'action',
      'retry_with',
    ]);
  });

  test('only the reviewed rows exist: nothing else a framework package throws carries meta', () => {
    expect([...FRAMEWORK_PROBLEM_META.keys()].sort()).toEqual([
      'X_IDEMPOTENCY_CONFLICT',
      'X_MCP_USER_CONFIRMATION_REQUIRED',
      'X_MCP_WRONG_TOOL',
      'X_METER_EXCEEDED',
    ]);
  });

  test('every other framework code still carries nothing', () => {
    expect(problemMetaKeysFor('X_RATE_LIMITED')).toBeUndefined();
    expect(problemMetaKeysFor('X_BODY_INVALID')).toBeUndefined();
  });
});

describe('toProblem, for a framework row', () => {
  afterEach(resetProblemMeta);

  const exceeded = (meta: Record<string, unknown>) =>
    new UltimateError({
      code: 'X_METER_EXCEEDED',
      cause: 'the "posts" meter allows 100 calls per day (UTC)',
      fix: 'x actions show createPost --json',
      meta,
    });

  test('carries exactly the declared keys; an undeclared one never crosses', () => {
    const problem = toProblem(
      exceeded({
        meter: 'posts',
        limit: 100,
        resetsAt: '2026-11-07T00:00:00.000Z',
        retryAfterSeconds: 3600,
        subject: 'org:tenant-secret-id',
      }),
    );
    expect(problem.status).toBe(429);
    expect(problem.meta).toEqual({
      meter: 'posts',
      limit: 100,
      resetsAt: '2026-11-07T00:00:00.000Z',
    });
    expect(JSON.stringify(problem)).not.toContain('tenant-secret-id');
    expect(JSON.stringify(problem)).not.toContain('retryAfterSeconds');
  });

  const confirmation = (meta: Record<string, unknown>) =>
    new UltimateError({
      code: 'X_MCP_USER_CONFIRMATION_REQUIRED',
      cause: 'crm.update commits only with confirmed_by_user: true; nothing ran',
      fix: 'delete_resource({ ... confirmed_by_user: true })',
      meta,
    });

  test('a confirmation refusal carries the call to retry, and only its declared keys', () => {
    const retryWith = {
      resource: 'crm',
      action: 'update',
      params: { id: 'c1' },
      live: true,
      confirmed_by_user: true,
    };
    const doc = toProblem(
      confirmation({ resource: 'crm', action: 'update', retry_with: retryWith, internal: 'x' }),
    );
    expect(doc.status).toBe(428);
    expect(doc.meta).toEqual({ resource: 'crm', action: 'update', retry_with: retryWith });
    expect(JSON.stringify(doc)).not.toContain('internal');
  });

  test('the redaction rules still hold on a framework row: non-JSON and oversize drop the whole meta', () => {
    const withFunction = toProblem(
      confirmation({ resource: 'crm', action: 'update', retry_with: { run: () => 1 } }),
    );
    expect(withFunction.meta).toBeUndefined();
    const oversize = toProblem(
      confirmation({ resource: 'crm', action: 'update', retry_with: { blob: 'x'.repeat(5000) } }),
    );
    expect(oversize.meta).toBeUndefined();
  });

  test('another framework code that carries the same key publishes nothing', () => {
    const other = new UltimateError({
      code: 'X_RATE_LIMITED',
      cause: 'too many requests',
      fix: 'wait',
      meta: { retry_with: { confirmed_by_user: true }, resource: 'crm' },
    });
    expect(toProblem(other).meta).toBeUndefined();
  });
});
