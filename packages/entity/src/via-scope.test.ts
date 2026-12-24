// The refusal of a `via` hop into an entity no tenant owns: it names the declaration that is
// missing. It used to answer with the no-request-context text, which claimed an orgId column the
// target does not have and sent the reader to bind an actor that was already bound.

import { afterAll, expect, test } from 'bun:test';
import { ctxOf, runWithContext, UltimateError, userActor } from '@ultimat3/core';
import { text, uuid } from './columns';
import { database, memoryDriver } from './database';
import { entity } from './entity';
import { clearRegistry } from './registry';

const ORG = '00000000-0000-7000-8000-00000000000a';

const vs_tags = entity('vs_tags', { columns: { id: uuid().primaryKey(), label: text() } });
const vs_posts = entity('vs_posts', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), tagId: uuid() },
});

afterAll(() => {
  clearRegistry();
});

test('a hop into an entity with no tenant and no reason names the declaration it lacks', async () => {
  const db = database({ vs_posts, vs_tags }, { driver: memoryDriver() });
  const node = {
    via: { column: 'tagId', entity: 'vs_tags', target: 'id' },
    where: [{ column: 'label', op: 'eq', value: 'a' }],
  } as const;
  const refused = await runWithContext(
    ctxOf({ actor: userActor({ id: ORG, orgId: ORG }) }),
    async () => {
      try {
        await db.vs_posts.andWhereNode(node as never).all();
      } catch (error) {
        return error;
      }
      return expect.unreachable('an unscoped hop was served');
    },
  );
  if (!(refused instanceof UltimateError)) return expect.unreachable('not an UltimateError');
  expect(refused.code).toBe('X_TENANCY_UNSCOPED');
  expect(refused.fix).toStartWith("entity('vs_tags', { shared:");
  expect(refused.cause).toContain('vs_posts');
  expect(refused.cause).not.toContain('has an orgId column');
});
