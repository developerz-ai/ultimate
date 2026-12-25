// A mount's `tenant.resolve` throws (#1877). The app's own 4xx is its answer to a member who may
// not act now, served as itself with its own status and no error line. Everything else a lookup
// can throw was never written for this caller, and stays X_BEARER_TENANT_UNRESOLVED.

import { describe, expect, test } from 'bun:test';
import { defineError, installLogSink, UltimateError, userActor } from '@ultimat3/core';
import { bearerMount } from './bearer-mount';
import { defineHttpConfig } from './config';
import { httpPipeline } from './pipeline';
import { jsonResponse } from './response';
import { httpRouter, type Route } from './router';

const PlanRequired = defineError<{ readonly org: string }>({
  code: 'X_BEARER_TEST_PLAN_REQUIRED',
  title: 'this project has no paid plan',
  status: 402,
  cause: (p) => `project ${p.org} has no paid plan, so nothing runs in it`,
  fix: 'x actions show startPlan --json',
  callerFix: 'ask the project owner to choose a plan, then send the same call again',
  meta: (p) => ({ org: p.org, invoice: 'in_operator_only' }),
  problemMeta: ['org'],
});
const OrgNotFound = defineError({
  code: 'X_BEARER_TEST_ORG_NOT_FOUND',
  title: 'no such organisation',
  status: 404,
  cause: 'SECRET no organisation has that slug',
  fix: 'SECRET x queries show orgBySlug --json',
});
const DirectoryDown = defineError({
  code: 'X_BEARER_TEST_DIRECTORY_DOWN',
  title: 'the directory is down',
  status: 503,
  cause: 'SECRET the directory at db.internal is down',
  fix: 'SECRET restart it',
});

let ran = 0;
const api: readonly Route[] = [
  {
    method: 'GET',
    path: '/_x/query/case-list',
    meta: { name: 'caseList', auth: 'required', enforcedBy: 'handler' },
    handler: () => {
      ran += 1;
      return jsonResponse({ ok: true });
    },
  },
];

async function calling(thrown: unknown) {
  ran = 0;
  const pipeline = httpPipeline({
    table: httpRouter([
      ...api,
      ...bearerMount({
        prefix: '/v1',
        routes: api,
        scopes: { 'cases:read': ['caseList'] },
        resolveToken: () => ({
          actor: userActor({ id: 'person_1' }),
          scopes: new Set(['cases:read']),
        }),
        tenant: {
          arg: 'org',
          resolve: () => {
            throw thrown;
          },
          list: () => [{ value: 'acme' }],
        },
      }),
    ]),
    config: defineHttpConfig({ rateLimit: { scope: 'process' }, dev: false }),
  });
  const levels: unknown[] = [];
  const release = installLogSink((line) =>
    levels.push((JSON.parse(line) as { readonly level?: unknown }).level),
  );
  try {
    const response = await pipeline.handle(
      new Request('http://localhost/v1/case-list?org=acme', {
        headers: { authorization: 'Bearer tok' },
      }),
      { role: 'web' },
    );
    const body = (await response.json()) as Record<string, unknown>;
    return { status: response.status, body, levels };
  } finally {
    release();
  }
}

describe('bearerMount({ tenant }): what resolve throws', () => {
  test('the app’s own 402 is the answer: its code, cause, caller fix, meta and status', async () => {
    const { status, body, levels } = await calling(new PlanRequired({ org: 'acme' }));
    expect(status).toBe(402);
    expect(body).toMatchObject({
      status: 402,
      code: 'X_BEARER_TEST_PLAN_REQUIRED',
      title: 'this project has no paid plan',
      cause: 'project acme has no paid plan, so nothing runs in it',
      fix: 'ask the project owner to choose a plan, then send the same call again',
      meta: { org: 'acme' },
    });
    expect(JSON.stringify(body)).not.toContain('in_operator_only');
    expect(levels).not.toContain('error');
    expect(ran).toBe(0);
  });

  const cases: readonly (readonly [string, unknown])[] = [
    ['a plain Error', new Error('SECRET pool exhausted at db.internal')],
    ['the app’s own 5xx', new DirectoryDown()],
    ['the app’s own 404, which the hidden answer already says', new OrgNotFound()],
    [
      'a framework code thrown by a layer below the lookup',
      new UltimateError({ code: 'X_FORBIDDEN', cause: 'SECRET denied', fix: 'SECRET' }),
    ],
    [
      'another service’s answer, of a code this app owns too',
      new UltimateError({
        code: 'X_BEARER_TEST_PLAN_REQUIRED',
        cause: 'SECRET its own caller has no plan',
        fix: 'SECRET',
        meta: { origin: 'remote' },
      }),
    ],
  ];
  for (const [what, thrown] of cases) {
    test(`${what} stays X_BEARER_TENANT_UNRESOLVED`, async () => {
      const { status, body, levels } = await calling(thrown);
      expect(status).toBe(500);
      expect(body['code']).toBe('X_BEARER_TENANT_UNRESOLVED');
      expect(JSON.stringify(body)).not.toContain('SECRET');
      expect(levels).toContain('error');
      expect(ran).toBe(0);
    });
  }
});
