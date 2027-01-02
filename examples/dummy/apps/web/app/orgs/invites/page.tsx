/**
 * The roster: who holds a seat in the org, who was asked and has not answered, and the form that
 * asks. Native forms at the routes `inviteMember` and `revokeInvite` derive, so it all works with
 * scripting off; each lands back here, where the list has moved.
 */

import { mayGrant, mayUnseat } from '@postly/core';
import { MEMBER_ROLES } from '@postly/domain';
import { useT } from '@postly/i18n';
import type { JSX } from '@solidjs/web';
import { derivePath, useActionAnswer, useFormKey } from '@ultimat3/action';
import { FORM_KEY_FIELD } from '@ultimat3/core/page';
import type { KnownPermission } from '@ultimat3/policy';
import { defineRoute } from '@ultimat3/render';
import { Badge, Button, Field, Input, Select, Stack, Text } from '@ultimat3/ui';
import type { Api } from '../../../api';
import { useActor } from '../../../shared/actor';
import { Layout, updateBannerIsland } from '../../layout';
import { ActionRefusal } from '../../posts/ui/action-refusal';
import { orgMembers } from '../queries/org-members';
import styles from './page.module.scss';

const INVITE_ACTION = 'inviteMember' satisfies keyof Api['actions'];
const REVOKE_ACTION = 'revokeInvite' satisfies keyof Api['actions'];

/** The layout's update banner — an island of THIS route, so it is declared here. */
const Banner = updateBannerIsland('../../update-banner.island.tsx');

/**
 * The key makes a double click one invite: without it two mails go out and the second link kills
 * the first. Withdrawing twice changes nothing, so that form carries none.
 */
const load = async () => ({
  members: await orgMembers({ orgId: useActor().orgId }),
  answer: useActionAnswer(INVITE_ACTION) ?? useActionAnswer(REVOKE_ACTION),
  formKey: useFormKey(),
});

export const config = defineRoute({
  render: 'ssr',
  policy: { permission: 'org:invite' satisfies KnownPermission },
  /** Never kept: a stale roster is a person shown a seat they lost. */
  offline: 'network-only',
  hydrate: 'idle',
  // measured: 43,377 B (2026-12-24; x build --target static) — why: the client router every `app/`
  // document carries (39,085 B, `navigation` in `app.config.ts`), the layout's update banner island
  // and the inline scripts that start it (3,090 B), page vitals (1,202 B). The forms need none of it.
  // measured: 43,662 B (2026-12-27, the same way) — why: the client router +137 B: a refresh says
  // what it is, and takes no other page for its answer, so an offline service worker, an older one
  // too, leaves the page on screen. Raised 42.5kb → 43kb.
  // measured: 44,109 B (2026-12-31, the same way) — why: +447 B, the client router's: a stylesheet or a
  // script that does not answer ends a navigation in a full load, where it held it open for good, and
  // the scripts of a page that was left no longer run in the next one. Raised 43kb → 43.1kb.
  // measured: 44,169 B (2027-01-01, the same way) — why: the client router +72 B: a visit still on its way
  // when the page is left is given up. Raised 43.1kb → 43.2kb.
  budget: { js: '43.2kb' },
  load,
  meta: ({ t }) => ({ title: t('orgs.invites.metaTitle'), robots: { index: false } }),
});

export function Page(props: { readonly data: Awaited<ReturnType<typeof load>> }): JSX.Element {
  const t = useT();
  const { id, member, orgId, org } = useActor();
  /** What `inviteSeat` and `leaveOrg` decide by, so nothing is offered that they would refuse. */
  const acting = { memberId: id, orgId, role: member.role };

  return (
    <Layout banner={Banner} here="/settings">
      <Stack gap={6}>
        <header>
          <h1>{t('orgs.invites.heading', { org: org.name })}</h1>
          <Text tone="muted">
            {t('orgs.invites.seats', { count: props.data.members.length, seats: org.seats })}
          </Text>
        </header>
        <ActionRefusal answer={props.data.answer} />

        <ul class={styles.roster}>
          {props.data.members.map((row) => (
            <li>
              <span class={styles.person}>
                <strong>{row.name}</strong>
                <Text tone="muted" as="span">
                  {row.email}
                </Text>
              </span>
              <Badge tone={row.joined ? 'neutral' : 'info'}>
                {row.joined
                  ? t(`orgs.roles.${row.role}`)
                  : t('orgs.invites.pending', { role: t(`orgs.roles.${row.role}`) })}
              </Badge>
              {mayUnseat(acting, row) ? (
                <form method="post" action={derivePath(REVOKE_ACTION).path}>
                  <input type="hidden" name="orgId" value={orgId} />
                  <input type="hidden" name="memberId" value={row.id} />
                  <Button
                    type="submit"
                    variant="ghost"
                    size="sm"
                    aria-label={t(
                      row.joined ? 'orgs.invites.removeOne' : 'orgs.invites.withdrawOne',
                      { name: row.name },
                    )}
                  >
                    {row.joined ? t('orgs.invites.remove') : t('orgs.invites.withdraw')}
                  </Button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>

        <form class={styles.form} method="post" action={derivePath(INVITE_ACTION).path}>
          <Stack gap={4}>
            <h2>{t('orgs.invite.heading')}</h2>
            <input type="hidden" name="orgId" value={orgId} />
            <input type="hidden" name={FORM_KEY_FIELD} value={props.data.formKey ?? ''} />
            <Field label={t('orgs.invite.emailLabel')} hint={t('orgs.invites.resendHint')} required>
              {(control) => <Input {...control} name="email" type="email" autocomplete="off" />}
            </Field>
            <Field label={t('orgs.invite.roleLabel')}>
              {(control) => (
                <Select
                  {...control}
                  name="role"
                  value="author"
                  options={MEMBER_ROLES.filter((role) => mayGrant(acting, role)).map((role) => ({
                    value: role,
                    label: t(`orgs.roles.${role}`),
                  }))}
                />
              )}
            </Field>
            <Button type="submit">{t('orgs.invite.submit')}</Button>
          </Stack>
        </form>
      </Stack>
    </Layout>
  );
}
