// The friends screen: who asked you, who you asked, who said yes, who said no, and who you blocked.
//
// Five lists rather than one, because DIRECTION carries meaning. A single "friends" list would have
// to invent back the fact the `(requesterId, addresseeId)` key exists to keep, and the inbox is the
// only one of the five with a control on it — you cannot answer your own request.
//
// The five lists are the route's `load`, resolved once per render inside the request's context —
// which is what lets it read the signed-in viewer — and handed to the page as `data`.

import type { ActionAnswer } from '@ultimat3/action';
import { useActionAnswer, useFormKey } from '@ultimat3/action';
import { t } from '@ultimat3/i18n';
import { defineRoute } from '@ultimat3/render';
import { Stack, Text } from '@ultimat3/ui';
import { currentViewer } from '../../shared/actor';
import { ActionRefusal } from '../../shared/ui/action-refusal';
import { AppShell } from '../../shared/ui/app-shell';
import { PageHeading } from '../../shared/ui/page-heading';
import styles from './page.module.scss';
import { type FriendsScreen, friendsScreen } from './screen';
import { EdgeList } from './ui/edge-list';
import { RespondForm } from './ui/respond-form';
import { UnblockForm } from './ui/unblock-form';

export const config = defineRoute({
  render: 'ssr',
  // Nothing on this screen is interactive without a server round trip: every control is a real
  // form. So the page ships no JS, and says so in bytes rather than in a comment.
  hydrate: 'never',
  offline: 'network-only',
  // Auth is a policy, never a route-local flag: `friend:read` is the same object the actions and
  // the MCP tools are gated by.
  policy: { permission: 'friend:read' },
  budget: { js: '0kb' },
  // `null` for no viewer. Unreachable through HTTP — `friend:read` denies an anonymous caller
  // before the render — but a loader is not the place to assert that: an empty screen beats a
  // thrown TypeError.
  load: async (): Promise<FriendsData> => {
    const viewer = currentViewer();
    return {
      screen: viewer === null ? null : await friendsScreen(viewer.id),
      // What the last answer to a request, or the last unblock, was refused with.
      answer: useActionAnswer(),
      // One key for every form on the page: a double click is one submission.
      formKey: useFormKey(),
    };
  },
  meta: () => ({
    title: t('app.friends.title'),
    description: t('app.friends.description'),
    // Somebody's social graph is not search-engine material, whatever the gate in front of it.
    robots: { index: false, follow: false },
  }),
});

interface FriendsData {
  readonly screen: FriendsScreen | null;
  readonly answer?: ActionAnswer | null;
  readonly formKey?: string | null;
}

export function Page(props: { readonly data: FriendsData; readonly url?: string | undefined }) {
  const { screen } = props.data;
  if (screen === null) {
    return (
      <AppShell url={props.url} width="wide">
        <Text as="p" tone="muted">
          {t('app.friends.description')}
        </Text>
      </AppShell>
    );
  }

  return (
    <AppShell url={props.url} width="wide">
      <PageHeading
        eyebrow={t('app.friends.eyebrow')}
        title={t('app.friends.title')}
        lede={t('app.friends.description')}
      />
      <ActionRefusal answer={props.data.answer} />
      <Stack gap={8} class={styles.sections}>
        <EdgeList
          title={t('app.friends.incoming.title')}
          description={t('app.friends.incoming.description')}
          empty={t('app.friends.incoming.empty')}
          items={screen.incoming}
          dateKey="app.friends.asked"
          badge={{ label: t('app.friends.status.pending'), tone: 'warning' }}
          // The ONLY list with controls. `friendRespond` loads the row by `(requester, caller)`, so
          // the rule that renders these buttons is the rule that answers the call.
          control={(item) => (
            <RespondForm requesterId={item.person.id} formKey={props.data.formKey} />
          )}
        />
        <EdgeList
          title={t('app.friends.outgoing.title')}
          description={t('app.friends.outgoing.description')}
          empty={t('app.friends.outgoing.empty')}
          items={screen.outgoing}
          dateKey="app.friends.asked"
          badge={{ label: t('app.friends.status.pending'), tone: 'neutral' }}
        />
        <EdgeList
          title={t('app.friends.current.title')}
          description={t('app.friends.current.description')}
          empty={t('app.friends.current.empty')}
          items={screen.friends}
          dateKey="app.friends.answered"
          badge={{ label: t('app.friends.status.accepted'), tone: 'success' }}
        />
        <EdgeList
          title={t('app.friends.declined.title')}
          description={t('app.friends.declined.description')}
          empty={t('app.friends.declined.empty')}
          items={screen.declined}
          dateKey="app.friends.answered"
          badge={{ label: t('app.friends.status.declined'), tone: 'danger' }}
        />
        <EdgeList
          title={t('app.friends.blocked.title')}
          description={t('app.friends.blocked.description')}
          empty={t('app.friends.blocked.empty')}
          items={screen.blocked}
          dateKey="app.friends.blockedOn"
          control={(item) => <UnblockForm userId={item.person.id} formKey={props.data.formKey} />}
        />
      </Stack>
    </AppShell>
  );
}
