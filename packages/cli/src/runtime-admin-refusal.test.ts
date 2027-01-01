// An admin action that refuses by throwing, through the real HTTP pipeline. A person gets the form
// back in the admin's frame, scripts on or off; a program gets the problem document it always got;
// and the refusal is recorded once, as a throw is. And where an action names its landing, both kinds
// of browser are sent there.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { CLIENT_NAVIGATION_HEADER, defineError, userActor } from '@ultimat3/core';
import { clearRegistry } from '@ultimat3/entity';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import {
  defineRoles,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
  roleDefinitions,
} from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { adminMountRoutes } from './runtime-admin';

await import('@ultimat3/render/server');
const { clearAdminMounts, defineAdmin } = await import('@ultimat3/admin');

const BUILD_ID = 'build-under-test';
const previousRoles = roleDefinitions();
const previousPermissions = knownPermissions();
const previousPermissionSites = permissionDeclarationSites();
const OPERATOR = userActor({ id: 'operator', roles: ['cli_refusal_operator'] });

const BusyError = defineError<{ readonly approval: string }>({
  code: 'X_CLI_REFUSAL_TEST_BUSY',
  title: 'a change that waits',
  status: 409,
  cause: (fault) => `a second person runs it with approval code ${fault.approval}`,
  fix: 'bun test ./packages/cli/src/runtime-admin-refusal.test.ts',
  meta: () => ({ retryAfterSeconds: 30 }),
});

let thrown: unknown;
const heard: unknown[] = [];

beforeAll(() => {
  clearAdminMounts();
  defineAdmin({
    entities: [],
    actions: [
      {
        name: 'orgs.suspend',
        permission: 'cli_refusal_orgs:write',
        input: t.object({ orgs: t.string }),
        landing: () => '/jobs',
        handle: async () => {
          if (thrown !== undefined) throw thrown;
        },
      },
    ],
  });
  defineRoles({
    ...previousRoles,
    cli_refusal_operator: { grants: ['admin:read', 'admin:write', 'cli_refusal_orgs:write'] },
  });
});

beforeEach(() => {
  thrown = undefined;
  heard.length = 0;
});

afterAll(() => {
  clearAdminMounts();
  defineRoles(previousRoles);
  restorePermissions(previousPermissions, previousPermissionSites);
  clearRegistry();
});

const FIELDS = { _operation: 'action', name: 'orgs.suspend', 'input.orgs': 'acme, globex' };
const BROWSER = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };
const ROUTER = { accept: 'text/html', [CLIENT_NAVIGATION_HEADER]: 'soft' };

const press = (headers: Readonly<Record<string, string>>, json = false): Promise<Response> =>
  httpServer({
    routes: adminMountRoutes({ buildId: BUILD_ID }),
    role: 'web',
    config: defineHttpConfig({ dev: false, buildId: BUILD_ID, rateLimit: { scope: 'process' } }),
    hooks: {
      authenticate: () => OPERATOR,
      onError: (error) => {
        heard.push(error);
      },
    },
  }).fetch(
    new Request('http://dev.test/admin', {
      method: 'POST',
      headers: {
        'content-type': json ? 'application/json' : 'application/x-www-form-urlencoded',
        origin: 'http://dev.test',
        'sec-fetch-site': 'same-origin',
        ...headers,
      },
      body: json ? JSON.stringify(FIELDS) : new URLSearchParams(FIELDS).toString(),
    }),
  );

describe('unit · an admin action that refuses, over HTTP', () => {
  test.each([
    ['a browser with scripts off', BROWSER],
    ['the client router', ROUTER],
  ])('%s gets the form back, with the words and what was typed', async (_who, headers) => {
    thrown = new BusyError({ approval: 'K7-QX' });
    const response = await press(headers);
    expect(response.status).toBe(409);
    expect(response.headers.get('content-type')).toStartWith('text/html');
    expect(response.headers.get('retry-after')).toBe('30');
    expect(response.headers.get('cache-control')).toContain('no-store');
    // What the router goes by, status 409 or not (`navigation-forms.test.ts`): a page, and no address
    // to go to instead.
    expect(response.headers.get('x-ultimate-location')).toBeNull();
    expect(response.headers.get('x-ultimate-refused')).toBeNull();
    const html = await response.text();
    expect(html).toContain('a second person runs it with approval code K7-QX');
    expect(html).toContain('acme, globex');
    expect(html).toContain('<nav');
    // Recorded as the throw it was: once, for the app's own sink and the log.
    expect(heard).toEqual([thrown]);
  });

  test.each([
    ['a form', false],
    ['a JSON body', true],
  ])('a program posting %s gets the problem document, as from any route', async (_what, json) => {
    thrown = new BusyError({ approval: 'K7-QX' });
    const response = await press({ accept: 'application/json' }, json);
    expect(response.status).toBe(409);
    expect(response.headers.get('content-type')).toStartWith('application/problem+json');
    expect(response.headers.get('retry-after')).toBe('30');
    expect(await response.json()).toMatchObject({
      code: 'X_CLI_REFUSAL_TEST_BUSY',
      detail: 'a second person runs it with approval code K7-QX',
    });
    expect(heard).toEqual([thrown]);
  });

  test('a fault is the error page it was: nothing of it is on a form', async () => {
    thrown = new TypeError('password=hunter2 in a driver message');
    const response = await press(BROWSER);
    expect(response.status).toBe(500);
    const html = await response.text();
    expect(html).not.toContain('hunter2');
    expect(html).not.toContain('<form');
    expect(heard).toEqual([thrown]);
  });
});

describe('unit · an admin action that names its landing, over HTTP', () => {
  test('a browser follows a 303, and the client router the address it is handed', async () => {
    const browser = await press(BROWSER);
    expect([browser.status, browser.headers.get('location')]).toEqual([303, '/admin/jobs']);
    const router = await press(ROUTER);
    expect(router.status).toBe(204);
    expect(router.headers.get('x-ultimate-location')).toEndWith('/admin/jobs');
    expect(heard).toEqual([]);
  });
});
