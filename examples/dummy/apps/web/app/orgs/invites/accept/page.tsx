/**
 * Where the mailed invite lands. It says who is reading it, because that decides what they can do:
 * sign in, accept, or neither. Nobody is moved by opening a link, and an account that already has
 * an org is told so. No `policy`: the reader holds no permission yet, and `stream` keeps an answer
 * about one person out of every cache.
 */

import { orgId as toOrgId } from '@postly/domain';
import { type TranslationKey, useT } from '@postly/i18n';
import type { JSX } from '@solidjs/web';
import { type ActionAnswer, derivePath, useActionAnswer } from '@ultimat3/action';
import { useContext } from '@ultimat3/core';
import { defineRoute } from '@ultimat3/render';
import { Alert, Button, Stack, Text } from '@ultimat3/ui';
import type { Api } from '../../../../api';
import { type SignInDoor, signInDoors, signInPath } from '../../../auth/sign-in-doors';
import { AFTER_SIGN_IN } from '../../../auth/sign-in-paths';
import type { InviteStanding } from '../../entity';
import { type InviteLink, readInviteLink, rememberInvite } from '../../invite-link';
import styles from './page.module.scss';

const ACCEPT_ACTION = 'acceptInvite' satisfies keyof Api['actions'];
const SIGN_OUT_ACTION = 'endSession' satisfies keyof Api['actions'];

interface AcceptPage {
  /** `null` for a URL no invite of ours carries: cut short by a mail client, or typed. */
  readonly link: InviteLink | null;
  readonly standing: InviteStanding;
  readonly answer?: ActionAnswer | null;
  readonly doors: readonly SignInDoor[];
}

export const config = defineRoute({
  render: 'stream',
  hydrate: 'never',
  offline: 'network-only',
  // measured: 41,032 B (2026-12-30; x build --target static) — why: the client router every `app/`
  // document carries (39,677 B, `navigation` in `app.config.ts`), +592 B for one that never hangs: a
  // stylesheet or a script that does not answer ends the navigation in a full load. The page adds no
  // script of its own: its forms and links work with none. Raised 40kb → 40.2kb.
  // measured: 41,173 B (2027-01-01, the same way) — why: the client router +72 B: a visit still on its way
  // when the page is left is given up. Raised 40.2kb → 40.3kb.
  budget: { js: '40.3kb' },
  load: async ({ url }): Promise<AcceptPage> => {
    const link = readInviteLink(url);
    const standing: InviteStanding =
      link === null
        ? { state: 'anonymous' }
        : await useContext().orgs.inviteStanding(toOrgId(link.orgId));
    // The sign-in lands back here, by this cookie and not by a URL a caller could write.
    if (link !== null && standing.state === 'anonymous') rememberInvite(link);
    return { link, standing, answer: useActionAnswer(ACCEPT_ACTION), doors: signInDoors() };
  },
  meta: ({ t }) => ({
    title: t('orgs.accept.metaTitle'),
    robots: { index: false, follow: false },
  }),
});

const DOOR_LABELS: Readonly<Record<SignInDoor, TranslationKey>> = {
  github: 'orgs.accept.withGithub',
  corp: 'orgs.accept.withCorp',
  dev: 'orgs.accept.withDev',
};

/** Signing out is how somebody becomes the person the invite was sent to. */
const SignOut = (): JSX.Element => (
  <form method="post" action={derivePath(SIGN_OUT_ACTION).path}>
    <Button type="submit" variant="secondary">
      {useT()('common.signOut')}
    </Button>
  </form>
);

function Standing(props: { readonly page: AcceptPage; readonly link: InviteLink }): JSX.Element {
  const t = useT();
  const { standing, answer, doors } = props.page;
  if (standing.state === 'anonymous') {
    return (
      <>
        <Text>{t('orgs.accept.signInFirst')}</Text>
        <Stack gap={3}>
          {doors.map((door) => (
            <a class={styles.door} href={signInPath(door)}>
              {t(DOOR_LABELS[door])}
            </a>
          ))}
        </Stack>
      </>
    );
  }
  if (standing.state === 'member') {
    return (
      <>
        <Text>{t('orgs.accept.already', { org: standing.org })}</Text>
        <a class={styles.door} href={AFTER_SIGN_IN}>
          {t('orgs.accept.open', { org: standing.org })}
        </a>
      </>
    );
  }
  if (standing.state === 'elsewhere') {
    return (
      <>
        <Alert tone="warning">{t('orgs.accept.elsewhere', { org: standing.org })}</Alert>
        <SignOut />
      </>
    );
  }
  return (
    <>
      {/* One sentence for every link that does not work: which of them it was is not said to
          somebody who may only be guessing. */}
      {answer?.outcome === 'refusal' ? (
        <Alert tone="danger">{t('orgs.accept.refused', { email: standing.email })}</Alert>
      ) : null}
      <Text>{t('orgs.accept.ready', { email: standing.email })}</Text>
      <form method="post" action={derivePath(ACCEPT_ACTION).path}>
        <input type="hidden" name="orgId" value={props.link.orgId} />
        <input type="hidden" name="token" value={props.link.token} />
        <Button type="submit">{t('orgs.accept.submit')}</Button>
      </form>
      <Text tone="muted">{t('orgs.accept.notYou')}</Text>
      <SignOut />
    </>
  );
}

export function Page(props: { readonly data: AcceptPage }): JSX.Element {
  const t = useT();
  const { link } = props.data;
  return (
    <main class={styles.page}>
      <Stack gap={6}>
        <h1>{t('orgs.accept.heading')}</h1>
        {link === null ? (
          <Alert tone="danger">{t('orgs.accept.broken')}</Alert>
        ) : (
          <Standing page={props.data} link={link} />
        )}
      </Stack>
    </main>
  );
}
