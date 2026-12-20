// `openapi.json` carries BOTH halves of the API: the actions `@ultimat3/action` projects and the
// reads `@ultimat3/query` projects, merged here because the two packages are one tier. Until
// 2026-09 the file had only the actions, and every `GET /_x/query/<name>` the server mounted was
// a route the spec had never heard of.

import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove.
import { tmpdir } from 'node:os'; // why: Bun exposes no tmpdir().
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { action, defineApi, resetActions } from '@ultimat3/action';
import { can, clearPermissions } from '@ultimat3/policy';
import { from, query, resetQueries } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { t } from '@ultimat3/schema';
import {
  mergeOpenApiPaths,
  OpenApiMethodClashError,
  OpenApiTemplateClashError,
  openApiArtifacts,
  openApiJson,
  openApiStaleness,
} from './app-openapi';

const manifest = {
  app: { name: 'fixture', version: '1.2.3' },
} as Parameters<typeof openApiJson>[0];

// Every `can()` here names a permission no `definePermissions()` declares, which is legal only
// while the set is EMPTY. A file that ran first in this process may have imported
// `@ultimat3/admin`, whose module scope declares `admin:*` for good — so this file empties the set
// itself; the file boundary (`registry-leak-guard.ts`) puts it back after.
beforeAll(clearPermissions);

describe('openApiJson', () => {
  afterEach(() => resetQueries());

  test('a registered read is a GET path with the page controls, beside the actions', () => {
    registerQuery(
      'orgFeed',
      query({
        input: t.object({ orgId: t.uuid }),
        policy: can('feed:read'),
        sql: () => from<{ id: string }>('posts', []).orderBy('id'),
      }),
    );
    const document = JSON.parse(openApiJson(manifest)) as {
      paths: Record<string, { get?: { parameters: readonly { name: string }[] } }>;
      components: { schemas: Record<string, unknown> };
    };
    const operation = document.paths['/_x/query/org-feed']?.get;
    expect(operation?.parameters.map((p) => p.name)).toEqual(['orgId', '_first', '_after']);
    // The `$ref` the read's refusals point at is a component the action side puts in the document.
    expect(document.components.schemas['Problem']).toBeDefined();
  });

  test('the same registry twice is the same bytes', () => {
    expect(openApiJson(manifest)).toBe(openApiJson(manifest));
  });
});

describe('the complete document and a mount document', () => {
  // Before as well as after: `declare()` switches the path style, which refuses any path an EARLIER
  // file handed out by name and never reset (`X_ACTION_PATH_DERIVED_EARLY`) — this block's premise
  // is a registry holding only what it declares, whatever ran before it in the process.
  beforeEach(() => {
    resetQueries();
    resetActions();
  });
  afterEach(() => {
    resetQueries();
    resetActions();
  });

  const declare = (openapi?: { title: string; version: string }) =>
    defineApi({
      actions: {
        createCase: action({
          input: t.object({ title: t.string }),
          output: t.object({ ok: t.boolean }),
          policy: can('cases:create'),
          handle: () => ({ ok: true }),
        }),
      },
      http: {
        pathStyle: 'readable',
        mounts: [
          {
            prefix: '/v1',
            scopes: { 'cases:write': ['createCase'] },
            resolveToken: () => null,
            openapi: 'openapi.v1.json',
          },
        ],
      },
      ...(openapi === undefined ? {} : { openapi }),
    });

  test('without an openapi block the bytes are the shape they always were', () => {
    declare();
    const document = JSON.parse(openApiJson(manifest)) as Record<string, unknown>;
    expect(document['info']).toEqual({ title: 'fixture', version: '1.2.3' });
    expect(document['servers']).toBeUndefined();
    expect((document['components'] as Record<string, unknown>)['securitySchemes']).toBeUndefined();
  });

  test('declared, openapi.json is complete and openapi.v1.json holds only the cut', () => {
    declare({ title: 'Acme API', version: '1.0.0' });
    const [main, v1] = openApiArtifacts(manifest);
    expect(main?.file).toBe('openapi.json');
    expect(v1?.file).toBe('openapi.v1.json');
    const mainDoc = JSON.parse(main?.text ?? '{}') as {
      info: unknown;
      paths: Record<string, { post: { responses: Record<string, unknown> } }>;
    };
    expect(mainDoc.info).toEqual({ title: 'Acme API', version: '1.0.0' });
    expect(Object.keys(mainDoc.paths['/api/create-case']?.post.responses ?? {})).toContain('401');
    const v1Doc = JSON.parse(v1?.text ?? '{}') as { paths: Record<string, unknown> };
    expect(Object.keys(v1Doc.paths)).toEqual(['/v1/create-case']);
  });

  test('openapi.v1.json secures each operation with the scope the mount maps it to', () => {
    declare({ title: 'Acme API', version: '1.0.0' });
    const v1 = openApiArtifacts(manifest).find((artifact) => artifact.file === 'openapi.v1.json');
    const v1Doc = JSON.parse(v1?.text ?? '{}') as {
      paths: Record<string, { post?: { security?: unknown } }>;
      components: { securitySchemes: Record<string, { 'x-ultimate'?: unknown }> };
    };
    expect(v1Doc.paths['/v1/create-case']?.post?.security).toEqual([{ bearer: ['cases:write'] }]);
    expect(v1Doc.components.securitySchemes['bearer']?.['x-ultimate']).toEqual({
      scopes: { 'cases:write': ['createCase'] },
    });
  });

  test('a declared mount document that was never written is stale', async () => {
    declare({ title: 'Acme API', version: '1.0.0' });
    const root = join(tmpdir(), `x-app-openapi-${process.pid}`);
    await rm(root, { recursive: true, force: true });
    try {
      await Bun.write(join(root, 'openapi.json'), openApiJson(manifest));
      const findings = await openApiStaleness(root, manifest);
      expect(findings.map((finding) => finding.at)).toEqual(['openapi.v1.json']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('an action and a query on one path', () => {
  beforeEach(() => {
    resetQueries();
    resetActions();
  });
  afterEach(() => {
    resetQueries();
    resetActions();
  });

  test('PUT and DELETE actions beside a pinned GET read keep every method', () => {
    const id = t.object({ id: t.string });
    defineApi({
      actions: {
        updateOrder: action({
          input: t.object({ id: t.string, title: t.string }),
          output: t.object({ ok: t.boolean }),
          policy: can('order:update'),
          http: { path: '/orders/:id', method: 'PUT' },
          handle: () => ({ ok: true }),
        }),
        deleteOrder: action({
          input: id,
          output: t.object({ ok: t.boolean }),
          policy: can('order:delete'),
          http: { path: '/orders/:id', method: 'DELETE' },
          handle: () => ({ ok: true }),
        }),
      },
    });
    registerQuery(
      'orderById',
      query({
        input: id,
        policy: can('order:read'),
        single: true,
        http: { path: '/orders/:id' },
        sql: ({ id: one }) => from<{ id: string }>('orders', []).where({ id: one }).orderBy('id'),
      }),
    );
    const document = JSON.parse(openApiJson(manifest)) as { paths: Record<string, object> };
    expect(Object.keys(document.paths['/orders/{id}'] ?? {}).sort()).toEqual([
      'delete',
      'get',
      'put',
    ]);
  });

  // An app that maintains no openapi.json never asked for the document, so a template clash in it
  // is not this check's to raise: `x verify` stayed green on it before the refusal existed.
  test('with no openapi.json and no mount document, a template clash is not a staleness', async () => {
    defineApi({
      actions: {
        updateOrder: action({
          input: t.object({ id: t.string, title: t.string }),
          output: t.object({ ok: t.boolean }),
          policy: can('order:update'),
          http: { path: '/orders/:id', method: 'PUT' },
          handle: () => ({ ok: true }),
        }),
      },
    });
    registerQuery(
      'orderById',
      query({
        input: t.object({ orderId: t.string }),
        policy: can('order:read'),
        single: true,
        http: { path: '/orders/:orderId' },
        sql: ({ orderId }) =>
          from<{ id: string }>('orders', []).where({ id: orderId }).orderBy('id'),
      }),
    );
    const root = join(tmpdir(), `x-app-openapi-absent-${process.pid}`);
    await rm(root, { recursive: true, force: true });
    try {
      expect(await openApiStaleness(root, manifest)).toEqual([]);
      // Written on purpose, it is refused: the app maintains the document.
      await Bun.write(join(root, 'openapi.json'), '{}');
      await expect(openApiStaleness(root, manifest)).rejects.toMatchObject({
        code: 'X_OPENAPI_METHOD_CLASH',
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('mergeOpenApiPaths', () => {
  test('disjoint methods on one path are both kept, and other paths pass through', () => {
    const merged = mergeOpenApiPaths(
      { '/x/{id}': { put: { operationId: 'a' } }, '/api/b': { post: {} } },
      { '/x/{id}': { get: { operationId: 'q' } }, '/_x/query/c': { get: {} } },
    );
    expect(merged['/x/{id}']).toEqual({ put: { operationId: 'a' }, get: { operationId: 'q' } });
    expect(Object.keys(merged).sort()).toEqual(['/_x/query/c', '/api/b', '/x/{id}']);
  });

  test('one method claimed by both is X_OPENAPI_METHOD_CLASH, never a silent replace', () => {
    expect(() =>
      mergeOpenApiPaths(
        { '/x/{id}': { get: { operationId: 'action' } } },
        { '/x/{id}': { get: { operationId: 'query' } } },
      ),
    ).toThrow(expect.objectContaining({ code: 'X_OPENAPI_METHOD_CLASH' }));
  });

  test('the fix pastes into TypeScript as written: its prose is a // comment, never a shell #', () => {
    const fix = new OpenApiMethodClashError({ path: '/x/{id}', method: 'get' }).fix;
    expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(fix)).not.toThrow();
    const renamed = new OpenApiTemplateClashError({ paths: ['/x/{id}', '/x/{xId}'] }).fix;
    expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(renamed)).not.toThrow();
  });

  // #1786: OpenAPI reads `/orders/{id}` and `/orders/{orderId}` as ONE template (paths that
  // differ only in a parameter's name MUST NOT both exist), though the map keys them apart. Merged
  // as two keys, the spec is invalid and a generated client drops or merges one of them.
  test('two names for one template are refused, whatever their methods', () => {
    const clash = (): unknown =>
      mergeOpenApiPaths(
        { '/orders/{id}': { put: { operationId: 'updateOrder' } } },
        { '/orders/{orderId}': { get: { operationId: 'orderById' } } },
      );
    expect(clash).toThrow(expect.objectContaining({ code: 'X_OPENAPI_METHOD_CLASH' }));
    expect(clash).toThrow(
      expect.objectContaining({
        cause: expect.stringContaining('"/orders/{id}" and "/orders/{orderId}"'),
        fix: expect.stringContaining("'/orders/:id'"),
      }),
    );
  });

  test('two actions naming one template apart are refused too', () => {
    expect(() =>
      mergeOpenApiPaths(
        { '/a/{id}/b': { put: {} }, '/a/{aId}/b': { delete: {} } },
        { '/_x/query/c': { get: {} } },
      ),
    ).toThrow(expect.objectContaining({ code: 'X_OPENAPI_METHOD_CLASH' }));
  });

  // Two operations on one verb cannot share a pin: that is the method clash. The fix moves one off
  // the template instead of telling both to spell it alike.
  test('a template clash on one verb moves one off the template, never onto one pin', () => {
    const fix = (): string => {
      try {
        mergeOpenApiPaths(
          { '/orders/{id}': { get: { operationId: 'orderAction' } } },
          { '/orders/{orderId}': { get: { operationId: 'orderById' } } },
        );
      } catch (error) {
        return (error as { fix: string }).fix;
      }
      return expect.unreachable('the clash was not refused');
    };
    expect(fix()).toContain("query({ http: { path: '/orders/:id/summary' } })");
    expect(fix()).toContain('both answer GET');
    expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(fix())).not.toThrow();
  });

  test('a longer path, or a literal segment, is another template', () => {
    const merged = mergeOpenApiPaths(
      { '/orders/{id}': { put: {} }, '/orders/{id}/summary': { post: {} } },
      { '/orders/open': { get: {} }, '/orders/{id}': { get: {} } },
    );
    expect(Object.keys(merged).sort()).toEqual([
      '/orders/open',
      '/orders/{id}',
      '/orders/{id}/summary',
    ]);
  });
});
