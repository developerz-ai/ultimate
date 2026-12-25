// The roster as an admin and as its owner read it: who is in, who was asked, and which rows either
// may take away.
import { db } from '@postly/db';
import { useT } from '@postly/i18n';
import { derivePath } from '@ultimat3/action';
import { ctxOf, runWithContext } from '@ultimat3/core';
import { expect, renderRoute, unitTest } from '@ultimat3/testing';
import { type DemoMemberName, demoActorFor } from '../../auth/demo-actor';
import * as page from './page';

const url = 'https://example.test/orgs/invites';
const REVOKE = `action="${derivePath('revokeInvite').path}"`;
const rendered = (name: DemoMemberName) =>
  renderRoute(page, { url, cookies: {}, actor: demoActorFor(name) });
const times = (html: string, part: string): number => html.split(part).length - 1;

unitTest('it lists the org and the open invites, each with its own way out', async ({ seed }) => {
  const t = useT();
  const { ada } = await seed('dev').pick({ ada: 'member:ada' });
  await runWithContext(ctxOf({ actor: demoActorFor('ada') }), () =>
    db.members.insert({
      orgId: ada.orgId,
      userId: null,
      email: 'lin@postly.example',
      name: 'lin',
    }),
  );
  const view = await rendered('ada');

  expect(view.text).toContain(t('orgs.invites.seats', { count: 4, seats: 25 }));
  expect(view.text).toContain('lin@postly.example');
  expect(view.text).toContain(t('orgs.invites.pending', { role: t('orgs.roles.author') }));
  // Bruno and Kenji can be removed and Lin's invite withdrawn; Ada is the owner, and herself.
  expect(times(view.html, REVOKE)).toBe(3);
  expect(view.html).toContain(t('orgs.invites.withdrawOne', { name: 'lin' }));
  expect(view.html).toContain(`value="${view.data.formKey}"`);
  // Tinta's roster is Tinta's.
  expect(view.text).not.toContain('mara@tinta.example');
});

unitTest('only an owner gives the owner role, and takes back an invite to it', async ({ seed }) => {
  const t = useT();
  const { ada } = await seed('dev').pick({ ada: 'member:ada' });
  await runWithContext(ctxOf({ actor: demoActorFor('ada') }), () =>
    db.members.insert({
      orgId: ada.orgId,
      userId: null,
      email: 'second@acme.example',
      name: 'second',
      role: 'owner',
    }),
  );
  const withdraw = t('orgs.invites.withdrawOne', { name: 'second' });
  const owner = await rendered('ada');
  expect(owner.html).toContain('value="owner"');
  expect(owner.html).toContain(withdraw);
  const admin = demoActorFor('ada');
  const view = await renderRoute(page, {
    url,
    cookies: {},
    actor: {
      ...admin,
      roles: ['admin'],
      facts: { ...admin.facts, member: { ...Object(admin.facts?.member), role: 'admin' } },
    },
  });
  expect(view.html).toContain('value="admin"');
  expect(view.html).not.toContain('value="owner"');
  expect(view.html).not.toContain(withdraw);
});
