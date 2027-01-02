/**
 * One post, for its own org. `ssr` rather than `stream`: the page is one query.
 *
 * `offline: 'runtime'` — network first, the device's copy only when the network fails — so a post
 * read once opens again in a tunnel, which is what the offline like on this page is for. A render
 * cached on the device is one principal's view, and it can only ever be shown to that principal:
 * sign-out (`endSession`, `app/auth/actions/end-session.ts`) answers `Clear-Site-Data: "cache", "storage"`,
 * which drops the service worker's caches, and the page boot wipes any other principal's stored
 * record scopes before it reads one. It was `network-only` while neither was true.
 */

import { excerptOf } from '@postly/domain';
import { useT } from '@postly/i18n';
import type { JSX } from '@solidjs/web';
import type { ActionAnswer } from '@ultimat3/action';
import { actionHttpPath, derivePath, useActionAnswer, useFormKey } from '@ultimat3/action';
import { FORM_KEY_FIELD } from '@ultimat3/core/page';
import { seedId } from '@ultimat3/entity';
import { catalogSubset } from '@ultimat3/i18n/subset';
import type { KnownPermission } from '@ultimat3/policy';
import { defineRoute, island } from '@ultimat3/render';
import {
  allLanguages,
  Button,
  ConfirmDialog,
  DateTime,
  DiffView,
  Markdown,
  RelativeTime,
  Stack,
  Text,
  Timeline,
} from '@ultimat3/ui';
import { Show } from 'solid-js';
import type { Api } from '../../../api';
import { useActor, useCan } from '../../../shared/actor';
import { memberName } from '../../../shared/member-name';
import { oneRow } from '../../../shared/rows';
import { Layout, updateBannerIsland } from '../../layout';
import { useViewer } from '../../viewer-context';
import { postById } from '../queries/post-by-id';
import { ActionRefusal } from '../ui/action-refusal';
import { LikeButton } from '../ui/like-button';
import styles from './page.module.scss';

/**
 * The action the comment form posts to, named once and checked by the compiler — the same rule
 * `site/pricing/page.tsx` follows, and `import type` keeps `app/`'s runtime edge into `api/`
 * absent. `createComment` → `POST /api/comments/create`; this file said `/_x/action/create-comment`
 * until 2026-08, a path `derivePath` has never minted and nothing mounts.
 */
const COMMENT_ACTION = 'createComment' satisfies keyof Api['actions'];
const COMMENT_ENDPOINT = derivePath(COMMENT_ACTION).path;

/**
 * `publishPost` pins `POST /api/posts/:postId/publish`, so its URL names the post — filled per
 * render from the row (`actionHttpPath`), never a module-level const: a template has no one URL.
 */
const PUBLISH_ACTION = 'publishPost' satisfies keyof Api['actions'];

/**
 * `withdrawPost` keeps its derived path, `POST /api/posts/withdraw`: the post travels in the body.
 * The write that takes a public page DOWN, so it is asked through `ConfirmDialog` — Cancel holds
 * focus, the backdrop never dismisses, and the form inside posts natively with scripting off.
 */
const WITHDRAW_ENDPOINT = derivePath('withdrawPost' satisfies keyof Api['actions']).path;

/**
 * The page's two islands, declared ABOVE `defineRoute` so the route can drain them. `props` are the
 * exact keys the browser receives, as JSON and already translated: a catalog cannot cross the wire
 * and neither can a callback. Both show `posts:<id>` — the header badge and the control read ONE
 * record out of the page's store, so a like moves both (plan 101: one record, many places).
 *
 * Named `like.island.tsx` and not `[id].island.tsx`: the two precedents name an island after their
 * directory because there the directory IS the feature, and this one is a route parameter —
 * `islandModuleId` would reduce it to `id`, and the brackets are metacharacters to every glob the
 * toolchain hands a path to.
 */
const Like = island({
  src: './like.island.tsx',
  props: ['postId', 'orgId', 'likeCount', 'labels'],
});

const LikesBadge = island({
  src: './likes-badge.island.tsx',
  props: ['postId', 'likeCount', 'likes'],
});

/**
 * `summarize` read as it is written: an `llm()` declares `stream`, so the island asks the action's
 * own route for `text/event-stream` and shows each token as it lands (`summary.island.tsx`).
 */
const Summary = island({
  src: './summary.island.tsx',
  props: ['postId', 'orgId', 'writingLabel', 'failedLabel'],
});

/** The layout's update banner — an island of THIS route, so it is declared here. */
const Banner = updateBannerIsland('../../update-banner.island.tsx');

export const config = defineRoute({
  render: 'ssr',
  /**
   * A post — including a draft — is org-only, so the route declares the gate. Without a `policy`
   * the route registers as `auth: 'public'` and the render skips its gated branch, which is a
   * per-member page with no `vary: cookie` on it. The row-level half stays with `postRead`, which
   * `postById` evaluates against the org this page reads under.
   */
  policy: { permission: 'post:read' satisfies KnownPermission },
  offline: 'runtime',
  /**
   * `idle`, decided on BEHAVIOUR, and the bytes agree it is close to free: the `idle` runtime is
   * 1,744 B against `interaction`'s 1,629 (measured 2026-09-22, `hydrateRuntimeBytes`) — 115 B.
   *
   * Both now catch a click on the server's markup before the chunk arrives and replay it once the
   * island mounts (`catchUp` in `packages/render/src/hydrate.ts`, re-aimed at whatever is under
   * the pointer when the shell was replaced) — which is why `ui/like-button.tsx`'s button is no
   * longer `disabled`. So the first press is safe either way, and that is no longer the argument.
   *
   * The argument is that this page is LIVE before anyone touches it. The like control subscribes
   * the org's `posts` channel, so a like from another tab or another member moves both counts with
   * no click here ("one record, many places"); `interaction` would boot nothing until the reader
   * pressed something, and every like elsewhere would be invisible until then. 115 B buys that.
   */
  hydrate: 'idle',
  // What each earlier raise bought is in this file's `git log`.
  // measured: 240,307 B (2026-12-24; x build --target static; was 229,822, summed by hand and never
  // enforced: `params` is what lets the build weigh this route) — why: the page boot +7,495 B
  // (87,307 → 94,802), a write queued offline that is refused is kept for the page to show and one
  // that waits is asked about again; the like control and the count +2,109 B, `subsetTranslator`, the
  // framework's plural forms where the app had a copy of its own. Raised 225kb → 235kb.
  // measured: 240,746 B (2026-12-27, the same way) — why: the client router +137 B: a refresh says
  // what it is, and takes no other page for its answer, so an offline service worker, an older one
  // too, leaves the page on screen. Raised 235kb → 235.5kb.
  // measured: 241,236 B (2026-12-31, the same way) — why: +490 B, the client router's: a stylesheet or a
  // script that does not answer ends a navigation in a full load, where it held it open for good, and
  // the scripts of a page that was left no longer run in the next one. Raised 235.5kb → 235.6kb.
  // measured: 242,638 B (2027-01-01, the same way; main: 241,224) — why: Solid 2.0.6 +779 B; the summary
  // stops being written when its reader leaves the page, +563 B; the client router gives up a visit still
  // on its way then, +72 B. Raised 235.6kb → 237kb.
  budget: { js: '237kb', params: { id: seedId('post:tenancy') } },
  /**
   * The org is required input, not an optional filter: `postRead` decides on it, and a
   * tenant-columned read that names no org is `X_TENANCY_UNSCOPED`. It comes off the actor rather
   * than the URL because `/posts/{id}` carries no tenant and an id from another org must read as
   * absent, which is exactly what an org-scoped read of a foreign id answers.
   */
  load: async ({ params }): Promise<PostPage> => {
    const postId = params.id ?? '';
    const row = oneRow(await postById({ orgId: useActor().orgId, postId }), postId);
    // Publish, withdraw and comment all declare `native`: each lands back here, and a refused one
    // left its code in the flash. Read once, here, where a header can still be set.
    // The key makes each of them one submission: a double click publishes, or comments, once.
    return { ...row, answer: useActionAnswer(), formKey: useFormKey() };
  },
  meta: ({ data, t }) => ({
    title: t('app.post.metaTitle', { title: data.title }),
    description: data.excerpt,
    robots: { index: false },
  }),
});

/**
 * The row the loader unwrapped, not the page of rows the read answered — and what the last native
 * form on this page left, and the key its forms carry. Both optional: a test's `load` answers the row.
 */
type PostPage = Awaited<ReturnType<typeof postById>>[number] & {
  readonly answer?: ActionAnswer | null;
  readonly formKey?: string | null;
};

export function Page(props: { readonly data: PostPage }): JSX.Element {
  const t = useT();
  const viewer = useViewer();

  /**
   * The permission half of the same `post:publish` rule the action enforces, so the button is
   * absent for anyone who holds nothing. The rule's OTHER half is authorship, which is decided
   * against the post row the browser does not have — `publishPost` re-decides with it on every
   * call, and that decision, not this one, is the authoritative answer.
   */
  const canPublish = useCan('post:publish');
  /** Every plural form of the count, for both islands: the count they show can be any number. */
  const likes = catalogSubset(t, ['app.post.likes']);

  return (
    <Layout banner={Banner} here={`/posts/${props.data.id}`}>
      <article class={styles.article}>
        <Stack gap={4}>
          <h1>{props.data.title}</h1>
          <ActionRefusal answer={props.data.answer} />

          <Show when={props.data.status === 'draft'}>
            <p class={styles.draft}>{t('app.post.draftNotice')}</p>
          </Show>

          {/* A `<div>`: an island's wrapper is one, and a `<p>` ends where a `<div>` begins. */}
          <div class={styles.meta}>
            {t('site.blog.by', { name: memberName(t, props.data.authorName) })}
            {/* The header's count: the same record the like control below writes. */}
            <LikesBadge postId={props.data.id} likeCount={props.data.likeCount} likes={likes}>
              <span>{t('app.post.likes', { count: props.data.likeCount })}</span>
            </LikesBadge>
            <Show when={props.data.publishedAt}>
              {(publishedAt) => (
                <DateTime
                  value={publishedAt()}
                  timeZone={viewer.zone}
                  dateStyle="long"
                  timeStyle="short"
                />
              )}
            </Show>
          </div>

          {/*
            The body is markdown a member — or a model through `summarize` — wrote: parsed to a
            tree and rendered as elements, never as HTML, so a `<script>` in it is text. A server
            render, so all seven languages cost the page 0 B.
          */}
          <div class={styles.body}>
            <Markdown text={props.data.body} languages={allLanguages} />
          </div>

          {/*
            A draft's excerpt is what the feed and the blog show. When the body has moved on from
            it, the author sees exactly how — the stored excerpt against the one the body now
            gives (`excerptOf`, the `postExcerpts` backfill's own rule), signed and spoken.
          */}
          <Show
            when={
              props.data.status === 'draft' && props.data.excerpt !== excerptOf(props.data.body)
            }
          >
            <section class={styles.excerpt}>
              <Text tone="muted">{t('app.post.excerptStale')}</Text>
              <DiffView
                old={props.data.excerpt}
                new={excerptOf(props.data.body)}
                label={t('app.post.excerptDiff')}
              />
            </section>
          </Show>

          {/*
            The server's half: a button that cannot stream without scripting (disabled until the
            island mounts), the region the tokens land in, and the status line.
          */}
          <Summary
            postId={props.data.id}
            orgId={props.data.orgId}
            writingLabel={t('app.post.summaryWriting')}
            failedLabel={t('app.post.summaryFailed')}
          >
            <Button type="button" disabled>
              {t('app.post.summarize')}
            </Button>
            <p data-role="summary" aria-live="polite" />
            <Text tone="muted">
              <span data-role="status" />
            </Text>
          </Summary>

          <div class={styles.actions}>
            {/*
              The island's wrapper, and what the server puts inside it: the count it already read
              and a button it cannot honour, which `mount` replaces with the one that can.
            */}
            <Like
              postId={props.data.id}
              orgId={props.data.orgId}
              likeCount={props.data.likeCount}
              labels={{
                like: t('app.post.like'),
                likes,
                queued: t('errors.offlineQueued'),
                refused: t('errors.likeRefused'),
                update: t('errors.updateAvailable'),
                reload: t('errors.updateAction'),
              }}
            >
              <LikeButton likeCount={props.data.likeCount} />
            </Like>
            {/*
              A native form, not an `onClick`: this page is server-rendered and ships no island for
              it, so a handler here never reached a browser and the button did nothing (plan 101,
              slice 16). The form posts to the action's derived route and works with scripting off,
              the same shape as the comment form below — and costs the route zero bytes.
            */}
            <Show when={props.data.status === 'draft' && canPublish}>
              <form
                method="post"
                action={actionHttpPath(PUBLISH_ACTION, { postId: props.data.id }).path}
              >
                <input type="hidden" name="postId" value={props.data.id} />
                <input type="hidden" name="orgId" value={props.data.orgId} />
                <input type="hidden" name={FORM_KEY_FIELD} value={props.data.formKey ?? ''} />
                <Button type="submit">{t('app.post.publish')}</Button>
              </form>
            </Show>
            <Show when={props.data.status === 'published' && canPublish}>
              <ConfirmDialog
                action={WITHDRAW_ENDPOINT}
                trigger={t('app.post.withdraw')}
                title={t('app.post.withdrawTitle')}
                consequence={t('app.post.withdrawConsequence')}
                confirmLabel={t('app.post.withdrawConfirm')}
              >
                <input type="hidden" name="postId" value={props.data.id} />
                <input type="hidden" name="orgId" value={props.data.orgId} />
                <input type="hidden" name={FORM_KEY_FIELD} value={props.data.formKey ?? ''} />
              </ConfirmDialog>
            </Show>
          </div>
        </Stack>
      </article>

      <section class={styles.comments}>
        <h2>{t('app.post.commentsHeading')}</h2>

        <Show
          when={props.data.comments.length > 0}
          fallback={<Text tone="muted">{t('app.post.commentsEmpty')}</Text>}
        >
          {/* The comments are an activity feed: `Timeline` + `RelativeTime`, no component of their own. */}
          <Timeline
            label={t('app.post.commentsHeading')}
            items={props.data.comments.map((comment, index) => ({
              key: comment.id,
              // An `ordinal` family: "2nd comment", "2.º comentario" — CLDR's rules per locale.
              title: (
                <Text tone="muted">{t('app.post.commentNumber', { ordinal: index + 1 })}</Text>
              ),
              detail: <Text>{comment.body}</Text>,
              when: <RelativeTime value={comment.createdAt} timeZone={viewer.zone} />,
            }))}
          />
        </Show>

        {/* Native form posting to the action's generated route: it works before hydration. */}
        <form class={styles.form} method="post" action={COMMENT_ENDPOINT}>
          <input type="hidden" name="postId" value={props.data.id} />
          {/* `postRead` decides on the org, so it travels in the input — including on the
              pre-hydration path, which would otherwise fail the action's own schema. */}
          <input type="hidden" name="orgId" value={props.data.orgId} />
          <input type="hidden" name={FORM_KEY_FIELD} value={props.data.formKey ?? ''} />
          <label class={styles.label} for="comment-body">
            {t('app.post.commentsHeading')}
          </label>
          <textarea
            id="comment-body"
            name="body"
            placeholder={t('app.post.commentPlaceholder')}
            required
          />
          <Button type="submit">{t('app.post.commentSubmit')}</Button>
        </form>
      </section>
    </Layout>
  );
}
