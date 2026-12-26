// An agent over admin MCP is decided with the facts its resolver answered: a tool whose rule reads one
// lists its rows for the agent who has it, and does not exist for the agent who has another.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { ActorFactMap } from '@ultimat3/core';
import { clearRegistry, database, entity, memoryDriver, text, uuid } from '@ultimat3/entity';
import { can, definePermissions } from '@ultimat3/policy';
import { type AdminApp, defineAdmin } from './admin';
import { adminMcp } from './mcp';
import { policyAuthz } from './policy-bridge';

const plan_docs = entity('admin_plan_docs', {
  columns: { id: uuid().primaryKey(), title: text({ max: 80 }) },
});
const db = database({ plan_docs }, { driver: memoryDriver() });
const PERMS = ['admin:read', 'admin_plan_docs:read'] as const;

let admin: AdminApp;
beforeAll(async () => {
  definePermissions([...PERMS]);
  await db.plan_docs.insert({ title: 'the only row' });
  admin = defineAdmin({
    basePath: '/plan-mcp',
    entities: [plan_docs],
    db,
    auth: {
      authz: policyAuthz({
        policies: {
          'admin:read': can('admin:read' as never),
          'admin_plan_docs:read': can(
            'admin_plan_docs:read' as never,
            ({ actor }) => (actor?.facts as { readonly plan?: string } | undefined)?.plan === 'pro',
          ),
        },
      }),
    },
  });
});
afterAll(clearRegistry);

const listAs = async (facts: Readonly<Record<string, unknown>>): Promise<string> => {
  const { route } = adminMcp({
    app: admin,
    actor: () => ({ id: 'g', permissions: [...PERMS], facts: facts as ActorFactMap }),
  });
  if (route === undefined) expect.unreachable('adminMcp always declares a resolveToken');
  const answer = await route.handle(
    new Request('https://app.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer agent-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'admin.admin_plan_docs.list', arguments: {} },
      }),
    }),
  );
  return answer.text();
};

test('unit · admin mcp · a rule over a fact lists the rows for the agent who has it, and for no other', async () => {
  const allowed = await listAs({ plan: 'pro' });
  expect(allowed).toContain('the only row');
  expect(JSON.parse(allowed)).not.toHaveProperty('error');

  const denied = await listAs({ plan: 'free' });
  expect(denied).not.toContain('the only row');
  expect(JSON.parse(denied)).toMatchObject({ error: { code: -32601 } });
});
