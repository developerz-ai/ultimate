// An admin for the app's own staff: its `auth.actor` answers `null` for a customer. To them no
// address under it exists — what a made-up one answers is what a declared one answers, so nobody
// with an account can list the screens. Through the real HTTP pipeline.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { Actor } from '@ultimat3/core';
import { tryUseContext, userActor } from '@ultimat3/core';
import { clearRegistry } from '@ultimat3/entity';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import {
  defineRoles,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
  roleDefinitions,
} from '@ultimat3/policy';
import { adminMountRoutes } from './runtime-admin';

await import('@ultimat3/render/server');
const { adminActorFrom, clearAdminMounts, defineAdmin } = await import('@ultimat3/admin');

const BUILD_ID = 'build-under-test';
const previousRoles = roleDefinitions();
const previousPermissions = knownPermissions();
const previousPermissionSites = permissionDeclarationSites();

const CUSTOMER = userActor({ id: 'customer', roles: ['cli_stranger_owner'] });
const STAFF = userActor({ id: 'staff', roles: ['cli_stranger_staff'] });
const TRAINEE = userActor({ id: 'trainee', roles: ['cli_stranger_trainee'] });
const ran: string[] = [];

beforeAll(() => {
  clearAdminMounts();
  defineAdmin({
    entities: [],
    auth: {
      actor: () => {
        const actor = tryUseContext()?.actor;
        return actor === undefined || actor.roles.includes('cli_stranger_owner')
          ? null
          : adminActorFrom(actor, 'en', 'UTC');
      },
    },
    pages: [
      {
        path: '/refund',
        titleKey: 'admin.refund.title',
        permissions: ['cli_stranger_refund:write'],
        component: () => {
          ran.push('refund');
          return 'the refund form';
        },
      },
    ],
  });
  defineRoles({
    ...previousRoles,
    // A customer who holds the grant itself: `auth.actor` decides who the admin knows.
    cli_stranger_owner: { grants: ['admin:read', 'cli_stranger_refund:write'] },
    cli_stranger_staff: { grants: ['admin:read', 'cli_stranger_refund:write'] },
    cli_stranger_trainee: { grants: ['admin:read'] },
  });
});

afterAll(() => {
  clearAdminMounts();
  defineRoles(previousRoles);
  restorePermissions(previousPermissions, previousPermissionSites);
  clearRegistry();
});

const ask = async (actor: Actor | null, path: string, init: RequestInit = {}) => {
  const response = await httpServer({
    routes: adminMountRoutes({ buildId: BUILD_ID }),
    role: 'web',
    config: defineHttpConfig({ dev: true, buildId: BUILD_ID, rateLimit: { scope: 'process' } }),
    hooks: { authenticate: () => actor },
  }).fetch(new Request(`http://dev.test${path}`, init));
  // The address asked for and the request's own id are the caller's: all else has to be equal.
  const body = (await response.text())
    .replaceAll(path, '<path>')
    .replaceAll(response.headers.get('x-request-id') ?? '<none>', '<request>');
  return { status: response.status, type: response.headers.get('content-type'), body };
};

const FORM: RequestInit = {
  method: 'POST',
  headers: {
    'content-type': 'application/x-www-form-urlencoded',
    origin: 'http://dev.test',
    'sec-fetch-site': 'same-origin',
  },
  body: 'amount=1',
};

describe('unit · an admin whose auth.actor does not know the caller', () => {
  beforeEach(() => {
    ran.length = 0;
  });

  test('a declared address answers a customer as a made-up one does: 404, naming no screen', async () => {
    const ways: readonly RequestInit[] = [
      { headers: { accept: 'text/html' } },
      { headers: { accept: 'application/json' } },
      FORM,
    ];
    for (const init of ways) {
      const madeUp = await ask(CUSTOMER, '/admin/nope', init);
      expect(madeUp.status).toBe(404);
      for (const path of ['/admin', '/admin/refund', '/admin/jobs', '/admin/audit']) {
        expect(await ask(CUSTOMER, path, init)).toEqual(madeUp);
      }
    }
    expect(ran).toEqual([]);
  });

  test('an operator without the grant still reads which one, as a 403', async () => {
    const refused = await ask(TRAINEE, '/admin/refund');
    expect(refused.status).toBe(403);
    expect(refused.body).toContain('cli_stranger_refund:write');
    expect(ran).toEqual([]);
  });

  test('an operator with it gets the page, and signed out is the pipeline’s 401', async () => {
    expect((await ask(STAFF, '/admin/refund')).body).toContain('the refund form');
    expect((await ask(null, '/admin/refund')).status).toBe(401);
  });
});
