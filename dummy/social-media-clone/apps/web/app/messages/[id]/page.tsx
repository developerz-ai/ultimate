// One thread. The directory is the URL: `app/messages/[id]/page.tsx` -> `/messages/:id`.
//
// `ssr`, `hydrate: 'never'`, 0kb: the thread and its composer work with no script. The rows are
// rendered once, on the server, from the same bounded read `liveThread` declares; an island calling
// `useQuery` on that live read is how they would move without a reload.
//
// The composer is a NATIVE form posting to the action's own HTTP projection. That is a real send
// path with no client JS — `@ultimat3/http` parses `application/x-www-form-urlencoded`
// (packages/http/src/request.ts:162) — and `sendMessage` declares `native`, so the browser lands
// back on this re-rendered thread rather than on the action's JSON. A refused send (an empty body)
// lands here too, its code read once in `load`.

import type { ActionAnswer } from '@ultimat3/action';
import { useActionAnswer, useFormKey } from '@ultimat3/action';
import { actorOf, useContext } from '@ultimat3/core';
import { FORM_KEY_FIELD } from '@ultimat3/core/page';
import { t } from '@ultimat3/i18n';
import { defineRoute, type RouteParams } from '@ultimat3/render';
import { Button, DateTime, EmptyState, Icon } from '@ultimat3/ui';
import { iconArrowLeft } from '@ultimat3/ui/icons/arrow-left';
import { iconMessageSquare } from '@ultimat3/ui/icons/message-square';
import { ActionRefusal, typedValues } from '../../../shared/ui/action-refusal';
import { AppShell } from '../../../shared/ui/app-shell';
import { type Thread, threadFor } from '../service';
import styles from './page.module.scss';

export const config = defineRoute({
  render: 'ssr',
  hydrate: 'never',
  offline: 'runtime',
  policy: { permission: 'message:read' },
  budget: { js: '0kb' },
  // Refuses before reading a single message, and refuses identically for a conversation that does
  // not exist. The rejection is never caught here: `routeDataFor` rethrows an `UltimateError` as
  // itself, with its code, cause and fix, and a page that turned a denial into an empty list would
  // be a page that lies about authorization.
  load: async ({ params }): Promise<ThreadData> => ({
    thread: await threadFor(actorOf(useContext())?.id ?? null, params.id ?? ''),
    answer: useActionAnswer('sendMessage'),
    formKey: useFormKey(),
  }),
  meta: () => ({ title: t('app.messages.thread.title'), robots: { index: false } }),
});

/** The thread, and what the composer's last send left. */
interface ThreadData {
  readonly thread: Thread;
  readonly answer?: ActionAnswer | null;
  readonly formKey?: string | null;
}

export function Page(props: {
  readonly data: ThreadData;
  readonly params: RouteParams;
  readonly url?: string | undefined;
}) {
  const ctx = useContext();
  const viewer = actorOf(ctx);
  const conversationId = props.params.id ?? '';
  const { thread } = props.data;

  return (
    <AppShell url={props.url}>
      <a class={styles.back} href="/messages">
        <Icon glyph={iconArrowLeft} />
        {t('app.messages.thread.back')}
      </a>
      <h1 class={styles.title}>{thread.title ?? t('app.messages.thread.title')}</h1>

      {thread.messages.length === 0 ? (
        <EmptyState
          icon={<Icon glyph={iconMessageSquare} />}
          title={t('app.messages.thread.empty')}
          description={t('app.messages.thread.emptyHelp')}
        />
      ) : (
        <ul class={styles.list}>
          {thread.messages.map((message) => (
            <li class={message.authorId === viewer?.id ? styles.mine : styles.theirs}>
              <header class={styles.byline}>
                <span class={styles.who}>
                  {message.authorId === viewer?.id
                    ? t('app.messages.you')
                    : (thread.namesById.get(message.authorId) ?? t('app.messages.them'))}
                </span>
                <DateTime
                  value={message.createdAt}
                  timeZone={ctx.tz}
                  dateStyle="medium"
                  timeStyle="short"
                />
              </header>
              <p class={styles.body}>{message.body}</p>
            </li>
          ))}
        </ul>
      )}

      <form class={styles.compose} method="post" action="/api/messages/send">
        <ActionRefusal answer={props.data.answer} />
        <input type="hidden" name="conversationId" value={conversationId} />
        {/* The page runs no script, so a double click is two requests: with the key, one message. */}
        <input type="hidden" name={FORM_KEY_FIELD} value={props.data.formKey ?? ''} />
        <label class={styles.label} for="message-body">
          {t('app.messages.compose.label')}
        </label>
        <textarea
          class={styles.field}
          id="message-body"
          name="body"
          rows={3}
          placeholder={t('app.messages.compose.placeholder')}
          // A refused send: the line is here again, and the browser opens the page on it — in a
          // long thread the reason beside it was below the fold.
          autofocus={props.data.answer?.outcome === 'refusal'}
        >
          {typedValues(props.data.answer).body}
        </textarea>
        <Button type="submit">{t('app.messages.compose.send')}</Button>
      </form>
    </AppShell>
  );
}
