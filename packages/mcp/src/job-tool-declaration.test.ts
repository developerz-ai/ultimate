// `jobTool()`'s declaration-time refusals: a `jobInput` that reshapes the job's input owes a
// `resultInput` mapping back to what the `result` query declares, or it is refused where it is
// written, never on the first poll.

import { describe, expect, test } from 'bun:test';
import type { UltimateError } from '@ultimat3/core';
import { job } from '@ultimat3/jobs';
import type { AnyQuery } from '@ultimat3/query';
import { t } from '@ultimat3/schema';
import { jobTool } from './job-tool';

/** A result query no test here runs: a declaration is judged before any call. */
const reportInput = t.object({ name: t.string });
const report = { input: reportInput, as: () => Promise.resolve([]) } as unknown as AnyQuery;
let seq = 0;

describe('jobTool() declaration', () => {
  test('a jobInput can omit an optional job key and keep the identity result input', () => {
    const named = job({
      tenant: 'none',
      input: t.object({ name: t.string, memberId: t.string.optional() }),
      idempotencyKey: (input) => input.name,
      retry: { attempts: 1 },
      async run() {},
    });
    expect(() =>
      jobTool({
        job: named,
        policy: 'catalog:admin',
        description: 'For the caller.',
        input: reportInput,
        jobInput: (input) => ({ name: input.name.trim() }),
        result: report,
      }),
    ).not.toThrow();
  });

  // `result` is read from the JOB's input, and a `jobInput` that adds a key (a member id) hands the
  // query a key it does not declare — `X_INPUT_INVALID` on every `job_status` (#1281). Said where
  // the tool is declared, never on the first poll.
  test('a jobInput with no resultInput is refused at the declaration, naming resultInput', () => {
    seq += 1;
    const forMember = job({
      tenant: 'none',
      name: `declared${String(seq)}`,
      input: t.object({ name: t.string, memberId: t.string }),
      idempotencyKey: (input: { name: string }) => input.name,
      retry: { attempts: 1 },
      async run() {},
    });
    const declare = (resultInput?: (input: unknown) => unknown) => () =>
      jobTool({
        job: forMember,
        policy: 'catalog:admin',
        description: 'For the caller.',
        input: t.object({ name: t.string }),
        jobInput: (input, ctx) => ({ ...input, memberId: ctx.actor?.id ?? '' }),
        result: report,
        ...(resultInput === undefined ? {} : { resultInput }),
      });
    let refusal: unknown;
    try {
      declare()();
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ code: 'X_MCP_JOB_TOOL_INVALID' });
    // The repair keeps `jobInput` and projects EVERY key the result query declares — a projection
    // of one key (`orgId` alone) leaves a query declaring two with invalid input.
    const fix = (refusal as UltimateError).fix;
    expect(fix).toContain('resultInput:');
    expect(fix).toContain('keep jobInput');
    expect(fix).toContain('return { orgId, postId }');
    expect(fix).toContain('every key the result query declares');
    expect(declare((input) => input)).not.toThrow();
  });
});
