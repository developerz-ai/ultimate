// What a person sees after a button was pressed. A handler that refuses by throwing is answered on
// the form it came from, in the admin's frame, with the error's words and what was typed, a secret
// never; a fault stays thrown. And an action that names where it lands is followed there, on
// success and by Cancel, inside this admin only.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, defineError, runWithContext, userActor } from '@ultimat3/core';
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
import { memoryAuditLog } from './audit';
import { AdminFilterInvalidError } from './errors';
import { adminRepoFor } from './repo-entity';
import type { AdminRouteResponse } from './screen-frame';

const { renderComponent } = await import('@ultimat3/render/server');
const { defineAdmin } = await import('./admin');
const { adminRouteMatch } = await import('./routes');

const previousRoles = roleDefinitions();
const previousPermissions = knownPermissions();
const previousPermissionSites = permissionDeclarationSites();

const ENTITY = 'refusal_orgs';
const orgs = entity(ENTITY, {
  columns: {
    id: uuid().primaryKey(),
    name: text({ max: 80 }),
    hook: text({ max: 80 }).nullable().sealed(),
  },
});
const db = database({ orgs }, { driver: memoryDriver() });
const audit = memoryAuditLog();

const SecondPersonError = defineError<{ readonly approval: string }>({
  code: 'X_REFUSAL_TEST_SECOND_PERSON',
  title: 'a change that needs a second person',
  status: 409,
  cause: (fault) => `a second person runs it with approval code ${fault.approval}`,
  fix: 'bun test ./packages/admin/src/screen-refusal.test.ts',
  callerFix: 'Hand the code to a second person.',
});
const DownError = defineError({
  code: 'X_REFUSAL_TEST_DOWN',
  title: 'the service is down',
  status: 503,
  cause: 'the ledger at db.internal does not answer',
  fix: 'bun test ./packages/admin/src/screen-refusal.test.ts',
});

/** What the next handler or write throws. */
let thrown: unknown;
const landed: unknown[] = [];
const write = `${ENTITY}:write`;
const fields = {
  reason: t.string.min(3),
  passphrase: t.string.sensitive(),
  api_token: t.string.optional(),
  hooks: t.object({ url: t.string, key: t.string.sensitive() }).optional(),
  // Nothing says `.sensitive()` of these: a name does, in the schema and in what was typed.
  target: t.object({ url: t.string, auth: t.array(t.object({ api_token: t.string })) }).optional(),
  labels: t.record(t.string).optional(),
};
const run = async () => {
  if (thrown !== undefined) throw thrown;
  return { ticket: 't-9' };
};

let admin: AdminApp;
let id = '';

beforeAll(async () => {
  const stored = adminRepoFor(orgs, db.orgs);
  admin = defineAdmin({
    basePath: '/refusal',
    entities: [orgs],
    db,
    audit,
    resources: {
      // The table's own handle, each write throwing what the test set.
      [ENTITY]: {
        repo: {
          ...stored,
          create: async (input) => {
            await run();
            return stored.create(input);
          },
          update: async (at, patch) => {
            await run();
            return stored.update(at, patch);
          },
          destroy: async (at) => {
            await run();
            await stored.destroy(at);
          },
        },
      },
    },
    actions: [
      {
        name: 'org.suspend',
        permission: write,
        entity: ENTITY,
        input: t.object(fields),
        handle: run,
      },
      { name: 'org.poke', permission: write, entity: ENTITY, handle: run },
      {
        name: 'org.rotate',
        permission: write,
        entity: ENTITY,
        input: t.object({ pin: t.string, hint: t.record(t.string) }).sensitive(),
        handle: run,
      },
      {
        name: 'org.drop',
        permission: write,
        entity: ENTITY,
        destructive: true,
        input: t.object({ reason: t.string }),
        batch: true,
        matching: async () => {
          await run();
          return { affected: 1, remaining: 0 };
        },
        handle: run,
      },
      {
        name: 'org.move',
        permission: write,
        entity: ENTITY,
        input: t.object({ to: t.string }),
        landing: (at) => {
          landed.push(at);
          return `/org?org=${encodeURIComponent(at.id ?? '')}`;
        },
        handle: run,
      },
      {
        name: 'org.stray',
        permission: write,
        entity: ENTITY,
        landing: () => '/../../elsewhere',
        handle: run,
      },
      {
        name: 'orgs.suspend_many',
        permission: write,
        input: t.object({ orgs: t.string }),
        landing: ({ output }) =>
          output === undefined
            ? '/tickets'
            : `/tickets?id=${(output as { ticket: string }).ticket}`,
        handle: run,
      },
    ],
  });
  defineRoles({
    ...previousRoles,
    'refusal-op': {
      grants: [
        'admin:read',
        'admin:write',
        'admin:destroy',
        `${ENTITY}:read`,
        write,
        `${ENTITY}:delete`,
      ],
    },
  });
  id = String((await db.orgs.insert({ name: 'Acme' })).id);
});

afterAll(() => {
  defineRoles(previousRoles);
  restorePermissions(previousPermissions, previousPermissionSites);
  clearRegistry();
});

const LIST = `/refusal/${ENTITY}`;

async function ask(
  path: string,
  form: Readonly<Record<string, unknown>> | null = null,
): Promise<{ readonly answer: AdminRouteResponse; readonly html: string }> {
  return runWithContext(
    ctxOf({ actor: userActor({ id: 'u-op', roles: ['refusal-op'] }), tz: 'UTC', locale: 'en' }),
    async () => {
      const url = new URL(path, 'http://localhost');
      const matched = adminRouteMatch(admin, url.pathname);
      if (matched === null) return expect.unreachable(`no admin route matches ${path}`);
      const answer = await matched.route.respond({
        ctx: await admin.requestCtx(new Request(url)),
        params: matched.params,
        url: url.href,
        method: form === null ? 'GET' : 'POST',
        form,
      });
      const html =
        answer.kind === 'redirect'
          ? ''
          : await renderComponent(() => answer.body, {}, 'apps/admin/app/admin/page.tsx');
      return { answer, html };
    },
  );
}

/** One post while the handler throws `error`. */
async function refusing(error: unknown, path: string, form: Readonly<Record<string, unknown>>) {
  thrown = error;
  try {
    return await ask(path, form);
  } finally {
    thrown = undefined;
  }
}

const action = (name: string, input: Readonly<Record<string, string>> = {}) => ({
  _operation: 'action',
  name,
  ...Object.fromEntries(Object.entries(input).map(([key, value]) => [`input.${key}`, value])),
});
const statusOf = (answer: AdminRouteResponse) => (answer.kind === 'document' ? answer.status : 303);

describe('unit · an action that refuses', () => {
  const typed = {
    reason: 'abuse of the api',
    passphrase: 'correct horse',
    api_token: 'tok-typed',
    hooks: '{"url":"https://a.test","key":"battery staple"}',
    target: '{"url":"https://b.test","auth":[{"api_token":"tok-nested"}]}',
    labels: '{"team":"blue","password":"hunter-typed"}',
  };
  const SECRETS = ['correct horse', 'tok-typed', 'battery staple', 'tok-nested', 'hunter-typed'];

  test('is answered on its own form: the words, what was typed, and no secret', async () => {
    const error = new SecondPersonError({ approval: 'K7-QX' });
    const { answer, html } = await refusing(error, `${LIST}/${id}`, action('org.suspend', typed));
    expect(statusOf(answer)).toBe(409);
    expect(answer).toMatchObject({ refusal: error });
    expect(html).toContain('<nav');
    expect(html).toContain('role="alert"');
    expect(html).toContain('X_REFUSAL_TEST_SECOND_PERSON');
    expect(html).toContain('a second person runs it with approval code K7-QX');
    // The fix written for the person, not the developer's command.
    expect(html).toContain('Hand the code to a second person.');
    expect(html).not.toContain('bun test');
    expect(html).toContain('abuse of the api');
    for (const secret of SECRETS) expect(html).not.toContain(secret);
    expect(html).toMatch(/<input[^>]*name="input.passphrase"[^>]*>/);
    expect(html.match(/<input[^>]*name="input.passphrase"[^>]*>/)?.[0]).toContain(
      'type="password"',
    );
    // Said once, as the failure it was, whatever page answered it.
    const [entry] = await audit.entries({ limit: 1 });
    expect(entry).toMatchObject({ operation: 'org.suspend', outcome: 'failed' });
  });

  test('a form its schema refused holds no secret either', async () => {
    const { answer, html } = await ask(
      `${LIST}/${id}`,
      action('org.suspend', { ...typed, reason: 'no' }),
    );
    expect(statusOf(answer)).toBe(422);
    expect(html).toContain('value="no"');
    for (const secret of SECRETS) expect(html).not.toContain(secret);
  });

  test.each([
    ['under a name the schema never said', '{"team":"blue","password":"hunter-typed"}'],
    ['with the name in escapes', '{"team":"blue","p\\u0061ssword":"hunter-typed"}'],
    ['deep in a list', '[{"a":[{"api_token":"hunter-typed"}]}]'],
    ['in JSON that is none yet', '{"team":"blue","note":"hunter-typed",'],
    // Read, the last of the two is all there is. In the text both are.
    ['under a name that is typed twice', '{"a":{"password":"hunter-typed"},"a":"blue"}'],
  ])('a credential typed %s is not drawn back', async (_how, labels) => {
    const { html } = await ask(
      `${LIST}/${id}`,
      action('org.suspend', { ...typed, reason: 'no', labels }),
    );
    expect(html).toContain('name="input.labels"');
    expect(html).not.toContain('hunter-typed');
  });

  test('JSON that holds none is, and an input that is a secret as a whole is not', async () => {
    const { html: harmless } = await ask(
      `${LIST}/${id}`,
      action('org.suspend', { ...typed, reason: 'no', labels: '{"team":"blue"}' }),
    );
    expect(harmless).toContain('blue');
    const { answer, html } = await refusing(
      new SecondPersonError({ approval: 'K12' }),
      `${LIST}/${id}`,
      action('org.rotate', { pin: 'pin-typed', hint: '{"first":"hint-typed"}' }),
    );
    expect(statusOf(answer)).toBe(409);
    expect(html).not.toContain('pin-typed');
    expect(html).not.toContain('hint-typed');
    expect(html.match(/<input[^>]*name="input.pin"[^>]*>/)?.[0]).toContain('type="password"');
  });

  test('one without input has its button again, under the words', async () => {
    const { answer, html } = await refusing(
      new SecondPersonError({ approval: 'K8' }),
      `${LIST}/${id}`,
      action('org.poke'),
    );
    expect(statusOf(answer)).toBe(409);
    expect(html).toContain('approval code K8');
    expect(html).toContain('name="name" value="org.poke"');
  });

  test('one of no row is answered on the home, where its form is', async () => {
    const { answer, html } = await refusing(
      new SecondPersonError({ approval: 'K9' }),
      '/refusal',
      action('orgs.suspend_many', { orgs: 'a, b' }),
    );
    expect(statusOf(answer)).toBe(409);
    expect(html).toContain('approval code K9');
    expect(html).toContain('a, b');
    // It is of no row, so no line above its fields says what it runs on.
    const form = /<form(?:(?!<\/form>).)*name="input.orgs"/s.exec(html)?.[0] ?? '';
    expect(form).not.toBe('');
    expect(form).not.toContain('class="note_');
  });

  test('a batch that refuses as a whole is answered on its form, the selection kept', async () => {
    const { answer, html } = await refusing(new SecondPersonError({ approval: 'K10' }), LIST, {
      _operation: 'batch',
      name: 'org.drop',
      _step: 'run',
      selection: 'all',
      confirmation: `${ENTITY}:all matching`,
      'input.reason': 'left over',
    });
    expect(statusOf(answer)).toBe(409);
    expect(html).toContain('approval code K10');
    expect(html).toContain('left over');
    expect(html).toContain(`${ENTITY}:all matching`);
  });

  test('a filter error of a set’s own handler is a fault, and never the list’s word on its URL', async () => {
    const own = new AdminFilterInvalidError({
      entity: 'tickets',
      asked: 'state=lost',
      cause: 'is not a state of a ticket',
      known: ['state=open'],
    });
    const form = {
      _operation: 'batch',
      name: 'org.drop',
      _step: 'run',
      selection: 'all',
      confirmation: `${ENTITY}:all matching`,
      'input.reason': 'left over',
    };
    await expect(refusing(own, LIST, form)).rejects.toBe(own);
    const { answer, html } = await ask(`${LIST}?nope=1`, form);
    expect(statusOf(answer)).toBe(400);
    expect(html).toContain('nope');
  });

  test('a fault, a sign-in and a hang-up stay thrown: the host answers those', async () => {
    const down = new DownError();
    const faults: readonly unknown[] = [
      new TypeError('reading a row'),
      down,
      Object.assign(new SecondPersonError({ approval: 'x' }), { code: 'X_UNAUTHENTICATED' }),
      Object.assign(new SecondPersonError({ approval: 'x' }), { code: 'X_ABORTED' }),
    ];
    for (const fault of faults) {
      const answer = refusing(fault, `${LIST}/${id}`, action('org.poke'));
      await expect(answer).rejects.toBe(fault as Error);
    }
  });
});

describe('unit · a generated form whose write refuses', () => {
  const NAME = 'Acme, twice';
  const SECRET = 'whsec-typed';
  const refuse = () => new SecondPersonError({ approval: 'K11' });

  test('create: the form again, with the words and what was typed', async () => {
    const { answer, html } = await refusing(refuse(), `${LIST}/new`, { name: NAME, hook: SECRET });
    expect(statusOf(answer)).toBe(409);
    expect(html).toContain('approval code K11');
    expect(html).toContain(`value="${NAME}"`);
    expect(html).not.toContain(SECRET);
  });

  test('edit: the same, over the row it would have changed', async () => {
    const shown = await ask(`${LIST}/${id}/edit`);
    const version = shown.html.match(/name="_version" value="([^"]*)"/)?.[1] ?? '';
    const form = { name: NAME, hook: SECRET, _version: version };
    const { answer, html } = await refusing(refuse(), `${LIST}/${id}/edit`, form);
    expect(statusOf(answer)).toBe(409);
    expect(html).toContain('approval code K11');
    expect(html).toContain(`value="${NAME}"`);
    expect(html).not.toContain(SECRET);
    expect(html).toContain(`name="_version" value="${version}"`);
  });

  test('delete: the words, and the way back to the row', async () => {
    const form = { _operation: 'delete', confirmation: `${ENTITY}:${id}` };
    const { answer, html } = await refusing(refuse(), `${LIST}/${id}`, form);
    expect(statusOf(answer)).toBe(409);
    expect(answer).toHaveProperty('refusal');
    expect(html).toContain('approval code K11');
    expect(html).toContain(`href="${LIST}/${id}"`);
    expect(await db.orgs.where({ id }).count()).toBe(1);
  });
});

describe('unit · where an action lands', () => {
  test('on the address it names, under the admin it was pressed in', async () => {
    landed.length = 0;
    const { answer } = await ask(`${LIST}/${id}`, action('org.move', { to: 'eu' }));
    expect(answer).toEqual({ kind: 'redirect', location: `/refusal/org?org=${id}` });
    expect(landed).toEqual([{ id, output: { ticket: 't-9' } }]);
  });

  test('which may be made of what the action answered', async () => {
    const { answer } = await ask('/refusal', action('orgs.suspend_many', { orgs: 'a' }));
    expect(answer).toEqual({ kind: 'redirect', location: '/refusal/tickets?id=t-9' });
  });

  test('Cancel goes there too: the page it would leave for may be refused', async () => {
    const row = await ask(`${LIST}/${id}?action=org.move`);
    expect(row.html).toContain(`href="/refusal/org?org=${id}"`);
    const app = await ask('/refusal?action=orgs.suspend_many');
    expect(app.html).toContain('href="/refusal/tickets"');
  });

  test('none named, it is the row, or the home, as before', async () => {
    expect((await ask(`${LIST}/${id}`, action('org.poke'))).answer).toEqual({
      kind: 'redirect',
      location: `${LIST}/${id}`,
    });
  });

  test('an address outside the admin is not followed: the action ran, and the row is shown', async () => {
    expect((await ask(`${LIST}/${id}`, action('org.stray'))).answer).toEqual({
      kind: 'redirect',
      location: `${LIST}/${id}`,
    });
  });
});
