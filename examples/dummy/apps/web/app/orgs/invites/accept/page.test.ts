// The accept page, by who reads it: a stranger is sent to sign in, an account with no org can
// accept, and one that has an org is told which and offered nothing to press.
import { useT } from '@postly/i18n';
import { derivePath } from '@ultimat3/action';
import { userActor } from '@ultimat3/core';
import { expect, renderRoute, unitTest } from '@ultimat3/testing';
import { DEMO_VIEWERS, demoActorFor } from '../../../auth/demo-actor';
import { auth } from '../../../auth/login';
import { inviteAcceptPath } from '../../invite-link';
import * as page from './page';

const ACME = DEMO_VIEWERS.ada.org;
const url = `https://example.test${inviteAcceptPath({ orgId: ACME.id, token: 'a-token' })}`;
const ACCEPT_FORM = `action="${derivePath('acceptInvite').path}"`;

unitTest('a stranger is offered the ways in and nothing to accept with', async () => {
  const t = useT();
  const view = await renderRoute(page, { url, cookies: {} });
  expect(view.text).toContain(t('orgs.accept.signInFirst'));
  expect(view.html).toContain('href="/auth/sso/dev"');
  expect(view.html).not.toContain(ACCEPT_FORM);
  expect(view.islands).toEqual([]);
});

unitTest('an account with no org can accept, and reads which account it is', async () => {
  const t = useT();
  const id = '00000000-0000-4000-8000-00000000ab01';
  await auth.adapter.createUser({
    id,
    email: 'lin@postly.example',
    passwordHash: null,
    orgId: null,
    roles: [],
    createdAt: new Date(0),
  });
  const view = await renderRoute(page, { url, cookies: {}, actor: userActor({ id }) });
  expect(view.text).toContain(t('orgs.accept.ready', { email: 'lin@postly.example' }));
  expect(view.html).toContain(ACCEPT_FORM);
  // The link's two halves reach the form, or every accept posts empty values.
  expect(view.html).toContain(`value="${ACME.id}"`);
  expect(view.html).toContain('value="a-token"');
});

unitTest(
  'a member of this org is shown the way in, and one of another org is told so',
  async () => {
    const t = useT();
    const ours = await renderRoute(page, { url, cookies: {}, actor: demoActorFor('kenji') });
    expect(ours.text).toContain(t('orgs.accept.already', { org: ACME.name }));
    expect(ours.html).toContain('href="/feed"');

    const theirs = await renderRoute(page, { url, cookies: {}, actor: demoActorFor('mara') });
    expect(theirs.html).toContain(DEMO_VIEWERS.mara.org.name);
    expect(theirs.html).not.toContain(ACCEPT_FORM);
    // The org they are not in is not named: they have proved nothing about it.
    expect(theirs.text).not.toContain(ACME.name);
  },
);

unitTest('a link cut short says so, and offers nothing', async () => {
  const t = useT();
  const view = await renderRoute(page, {
    url: `https://example.test/orgs/invites/accept?orgId=${ACME.id}`,
    cookies: {},
  });
  expect(view.text).toContain(t('orgs.accept.broken'));
  expect(view.html).not.toContain('/auth/sso/');
});
