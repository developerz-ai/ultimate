// The inbox and its unread count. `ssr`, `hydrate: 'never'`, 0kb: a list to read, rendered once on
// the server. An island calling `useMutation` on `markNotificationsRead` is how a row would be
// marked read from here.
//
// The count is DERIVED (`readAt is null`), never stored and never decremented, which is the same
// property that makes the offline twin in `actions/mark-notifications-read.ts` safe to replay.

import { actorOf, useContext } from '@ultimat3/core';
import { t } from '@ultimat3/i18n';
import { defineRoute } from '@ultimat3/render';
import { DateTime, EmptyState, Icon } from '@ultimat3/ui';
import { iconBell } from '@ultimat3/ui/icons/bell';
import { AppShell } from '../../shared/ui/app-shell';
import { PageHeading } from '../../shared/ui/page-heading';
import styles from './page.module.scss';
import { type Inbox, inboxFor } from './service';

export const config = defineRoute({
  render: 'ssr',
  hydrate: 'never',
  offline: 'runtime',
  policy: { permission: 'notification:read' },
  budget: { js: '0kb' },
  load: async (): Promise<{ readonly inbox: Inbox }> => {
    const viewer = actorOf(useContext());
    return { inbox: viewer === null ? { items: [], unread: 0 } : await inboxFor(viewer.id) };
  },
  // An authed screen is never indexable — see app/messages/page.tsx.
  meta: () => ({
    title: t('app.notifications.title'),
    description: t('app.notifications.description'),
    robots: { index: false },
  }),
});

export function Page(props: {
  readonly data: { readonly inbox: Inbox };
  readonly url?: string | undefined;
}) {
  const ctx = useContext();
  const { inbox } = props.data;

  return (
    <AppShell url={props.url}>
      <PageHeading
        title={t('app.notifications.title')}
        lede={t('app.notifications.description')}
        actions={
          <span class={inbox.unread > 0 ? styles.countLive : styles.countQuiet}>
            {t('app.notifications.unread', { count: inbox.unread })}
          </span>
        }
      />

      {inbox.items.length === 0 ? (
        // The demo seed creates no notifications yet, so this is what the screen actually shows.
        <EmptyState
          icon={<Icon glyph={iconBell} />}
          title={t('app.notifications.empty')}
          description={t('app.notifications.emptyHelp')}
        />
      ) : (
        <ul class={styles.list}>
          {inbox.items.map((item) => (
            <li class={item.readAt === null ? styles.new : styles.item}>
              <span class={styles.kind}>{t(`app.notifications.kind.${item.kind}`)}</span>
              <DateTime
                class={styles.when}
                value={item.createdAt}
                timeZone={ctx.tz}
                dateStyle="medium"
                timeStyle="short"
              />
              <span class={styles.state}>
                {item.readAt === null
                  ? t('app.notifications.stateUnread')
                  : t('app.notifications.stateRead')}
              </span>
            </li>
          ))}
        </ul>
      )}
    </AppShell>
  );
}
