// The rest of an "all matching" batch whose action takes a secret. What was typed is posted on by the
// page, and a secret is never written into one: so the form asks for it again, once a round, and the
// rest runs with all of the input. Driven as a browser would: every post is the form of the last page.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import { clearRegistry, database, entity, memoryDriver, text, uuid } from '@ultimat3/entity';
import {
  defineRoles,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
  roleDefinitions,
} from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { AdminApp } from './admin';
import { MAX_BATCH_ROWS } from './batch';
import type { AdminAction } from './registry';
import { adminRepoFor } from './repo-entity';

const { renderComponent } = await import('@ultimat3/render/server');
const { defineAdmin } = await import('./admin');
const { adminRouteMatch } = await import('./routes');

const previousRoles = roleDefinitions();
const previousPermissions = knownPermissions();
const previousPermissionSites = permissionDeclarationSites();

const ENTITY = 'continue_orgs';
const orgs = entity(ENTITY, {
  columns: { id: uuid().primaryKey(), name: text({ max: 80 }) },
});
const db = database({ orgs }, { driver: memoryDriver() });
const LIST = `/continue/${ENTITY}`;
const SECRET = 'correct horse';
const ROWS = MAX_BATCH_ROWS + 1;

/** What each run was handed, and the rows a `matching` verb still has to do. */
let inputs: unknown[] = [];
let left = 0;

const action = (name: string, over: Partial<AdminAction>): AdminAction => ({
  name,
  permission: `${ENTITY}:write`,
  entity: ENTITY,
  input: t.object({ reason: t.string, passphrase: t.string.min(3).sensitive() }),
  batch: true,
  handle: async ({ input }) => {
    inputs.push(input);
  },
  ...over,
});
const matching: NonNullable<AdminAction['matching']> = async ({ input }) => {
  inputs.push(input);
  left -= 1;
  return { affected: 1, remaining: left };
};

let admin: AdminApp;

beforeAll(async () => {
  admin = defineAdmin({
    basePath: '/continue',
    entities: [orgs],
    db,
    resources: { [ENTITY]: { repo: adminRepoFor(orgs, db.orgs) } },
    actions: [
      action('rows.plain', {}),
      action('rows.final', { destructive: true }),
      action('set.plain', { matching }),
      action('set.final', { matching, destructive: true }),
    ],
  });
  defineRoles({
    ...previousRoles,
    'continue-op': {
      grants: ['admin:read', 'admin:write', 'admin:destroy', `${ENTITY}:read`, `${ENTITY}:write`],
    },
  });
  for (let n = 0; n < ROWS; n += 1) await db.orgs.insert({ name: `org ${String(n)}` });
});

beforeEach(() => {
  inputs = [];
  left = 2;
});

afterAll(() => {
  defineRoles(previousRoles);
  restorePermissions(previousPermissions, previousPermissionSites);
  clearRegistry();
});

type Fields = Readonly<Record<string, string>>;

async function post(form: Fields): Promise<string> {
  const actor = userActor({ id: 'u-op', roles: ['continue-op'] });
  return runWithContext(ctxOf({ actor, tz: 'UTC', locale: 'en' }), async () => {
    const url = new URL(LIST, 'http://localhost');
    const matched = adminRouteMatch(admin, url.pathname);
    if (matched === null) return expect.unreachable('no admin route for the list');
    const answer = await matched.route.respond({
      ctx: await admin.requestCtx(new Request(url)),
      params: matched.params,
      url: url.href,
      method: 'POST',
      form,
    });
    if (answer.kind === 'redirect') return expect.unreachable('a batch answers a page');
    return renderComponent(() => answer.body, {}, 'apps/admin/app/admin/page.tsx');
  });
}

const attribute = (tag: string, name: string): string =>
  new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] ?? '';
/** The batch form on `html` as a browser would post it untouched. */
const formOn = (html: string): Fields => {
  const form = /<form[^>]*>(?:(?!<\/form>).)*name="_operation" value="batch".*?<\/form>/s.exec(
    html,
  );
  if (form === null) return expect.unreachable('no batch form on the page');
  const tags = [...form[0].matchAll(/<input[^>]*>/g)].map(([tag]) => tag);
  return Object.fromEntries(tags.map((tag) => [attribute(tag, 'name'), attribute(tag, 'value')]));
};
/** What a person types into it: the secret, and the confirmation the page prints. */
const filled = (html: string, over: Fields): Fields => {
  const token = new RegExp(`${ENTITY}:(?:\\d+ rows|all matching)`).exec(html)?.[0];
  const fields = formOn(html);
  return {
    ...fields,
    ...over,
    ...('confirmation' in fields && token !== undefined ? { confirmation: token } : {}),
  };
};

describe('unit · the rest of a batch that took a secret', () => {
  test.each(['rows.plain', 'rows.final', 'set.plain', 'set.final'])(
    '%s: the form asks for it once a round, and the rest runs with it',
    async (name) => {
      const typed = { 'input.reason': 'abuse', 'input.passphrase': SECRET };
      const form = await post({ _operation: 'batch', name, selection: 'all' });
      expect(form).toContain('name="input.passphrase"');
      // Nobody typed anything yet: a form just opened says nothing is wrong with it.
      expect(form).not.toContain('role="alert"');

      const first = await post(filled(form, typed));
      const ran = inputs.length;
      expect(ran).toBeGreaterThan(0);
      expect(first).not.toContain(SECRET);

      // The button of the result page: the same form, with what may be shown again in it.
      const again = await post(formOn(first));
      expect(inputs).toHaveLength(ran);
      expect(formOn(again)).toMatchObject({ 'input.reason': 'abuse', 'input.passphrase': '' });
      expect(again).not.toContain(SECRET);

      await post(filled(again, { 'input.passphrase': SECRET }));
      expect(inputs).toHaveLength(name.startsWith('rows') ? ROWS : 2);
      for (const input of inputs) {
        expect(input).toMatchObject({ reason: 'abuse', passphrase: SECRET });
      }
    },
  );

  test.each(['rows.final', 'set.final'])(
    '%s: an input that is refused after the confirmation is corrected once, on one form',
    async (name) => {
      const form = await post({ _operation: 'batch', name, selection: 'all' });
      const refused = await post(
        filled(form, { 'input.reason': 'abuse', 'input.passphrase': 'ab' }),
      );
      expect(inputs).toEqual([]);
      expect(refused).toContain('role="alert"');
      // The secret and the confirmation together: asked for one by one, each form clears the other.
      expect(Object.keys(formOn(refused))).toContain('confirmation');
      await post(filled(refused, { 'input.passphrase': SECRET }));
      expect(inputs.length).toBeGreaterThan(0);
    },
  );
});
