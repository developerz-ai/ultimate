/**
 * The editor. A native `<form>` posting to the action's generated route, so it works before
 * hydration, with JavaScript disabled, and from the offline fallback's queue. There is no
 * client-side form library, because there is nothing here a browser does not already do.
 */

import { TITLE_MAX } from '@postly/domain';
import { useT } from '@postly/i18n';
import type { JSX } from '@solidjs/web';
import type { ActionAnswer } from '@ultimat3/action';
import { derivePath, useActionAnswer, useFormKey } from '@ultimat3/action';
import { FORM_KEY_FIELD } from '@ultimat3/core/page';
import type { KnownPermission } from '@ultimat3/policy';
import { defineRoute } from '@ultimat3/render';
import { Button, Stack, Stepper, Text } from '@ultimat3/ui';
import type { Api } from '../../../api';
import { useActor } from '../../../shared/actor';
import { Layout, updateBannerIsland } from '../../layout';
import { ActionRefusal } from '../ui/action-refusal';
import styles from './page.module.scss';

/**
 * The action this form posts to, named once and checked by the compiler — the same rule
 * `site/pricing/page.tsx` follows. `satisfies` is what makes the string safe: a renamed action is
 * a build error here, and `import type` keeps the runtime edge from `app/` into `api/` absent.
 *
 * `createPost` → `POST /api/posts/create`. Derived, never spelled out: this file said
 * `/_x/action/create-post` until 2026-08, which `derivePath` has never minted and nothing mounts.
 */
const CREATE_ACTION = 'createPost' satisfies keyof Api['actions'];
const CREATE_ENDPOINT = derivePath(CREATE_ACTION).path;

/** The layout's update banner — an island of THIS route, so it is declared here. */
const Banner = updateBannerIsland('../../update-banner.island.tsx');

export const config = defineRoute({
  render: 'ssr',
  offline: 'runtime',
  /**
   * Authoring is behind a grant, and the route has to say so: a page with no `policy` is declared
   * `auth: 'public'` (`packages/cli/src/runtime-render.ts`'s `metaOf`), which also drops `vary: cookie`
   * off the response. The row-level half stays with `createPost`'s own `postCreate`.
   */
  policy: { permission: 'post:create' satisfies KnownPermission },
  /**
   * The editor opens OVER the feed it was reached from (`/feed#/posts/new`): the feed's islands,
   * socket and scroll stay live underneath, and Escape, Back or Cancel close it. A full load of
   * `/posts/new` — a reload without the router, scripting off, a bookmark of the bare path — is
   * still this whole page; the server renders one document either way.
   */
  navigation: 'modal',
  /**
   * `idle`, for the layout's update banner alone: the form itself is the browser's, but an editor
   * left open across a deploy is exactly the page that must hear a new build is live.
   */
  hydrate: 'idle',
  // What each earlier raise bought is in this file's `git log`.
  // measured: 43,039 B (2026-12-23; x build --target static; main built the same way: 38,019) —
  // why: the client router +4,885 B (33,981 → 38,866): a form is submitted without a page load, a
  // refused one keeps what was typed, and Back keeps an unsent draft, and the inline runtime +135
  // B. Raised 37.5kb → 42.5kb.
  // measured: 43,662 B (2026-12-27, the same way) — why: the client router +137 B: a refresh says
  // what it is, and takes no other page for its answer, so an offline service worker, an older one
  // too, leaves the page on screen. Raised 42.5kb → 43kb.
  // measured: 44,109 B (2026-12-31, the same way) — why: +447 B, the client router's: a stylesheet or a
  // script that does not answer ends a navigation in a full load, where it held it open for good, and
  // the scripts of a page that was left no longer run in the next one. Raised 43kb → 43.1kb.
  // measured: 44,169 B (2027-01-01, the same way) — why: the client router +72 B: a visit still on its way
  // when the page is left is given up. Raised 43.1kb → 43.2kb.
  budget: { js: '43.2kb' },
  /**
   * The org the draft is written in, and what the last submission left: `createPost` declares
   * `native`, so a refused draft lands back HERE (`refusal: () => '/posts/new'`) and this read —
   * once, in `load`, where a header can still be set — is how the page hears why. The key makes the
   * form one submission: with no script, a double click still writes one draft.
   */
  load: async (): Promise<EditorData> => ({
    orgId: useActor().orgId,
    answer: useActionAnswer(CREATE_ACTION),
    formKey: useFormKey(),
  }),
  meta: ({ t }) => ({ title: t('posts.create'), robots: { index: false } }),
});

/** What the editor needs before it renders. A test's `load` may omit the optional two. */
interface EditorData {
  readonly orgId: string;
  readonly answer?: ActionAnswer | null;
  readonly formKey?: string | null;
}

export function Page(props: { readonly data: EditorData }): JSX.Element {
  const t = useT();

  return (
    <Layout banner={Banner} here="/posts/new">
      <form class={styles.form} method="post" action={CREATE_ENDPOINT}>
        <Stack gap={4}>
          <h1>{t('posts.create')}</h1>
          {/* Where this draft is on its way out: written here, reviewed, then published from its
              own page. Static — the current step is this page's, by position. */}
          <Stepper
            label={t('app.post.stepsLabel')}
            steps={[
              { id: 'write', label: t('app.post.stepWrite'), state: 'current' },
              { id: 'review', label: t('app.post.stepReview'), state: 'upcoming' },
              { id: 'publish', label: t('app.post.stepPublish'), state: 'upcoming' },
            ]}
          />
          <Text tone="muted">{t('app.post.draftNotice')}</Text>
          <ActionRefusal answer={props.data.answer} />
          {/* `postCreate` decides on the org, so it travels in the input — the action's schema
              requires it, and without it every scripting-off draft was a 400. */}
          <input type="hidden" name="orgId" value={props.data.orgId} />
          <input type="hidden" name={FORM_KEY_FIELD} value={props.data.formKey ?? ''} />

          <label class={styles.label} for="post-title">
            {t('posts.titleLabel')}
          </label>
          <input id="post-title" name="title" maxlength={TITLE_MAX} required type="text" />

          <label class={styles.label} for="post-body">
            {t('posts.bodyLabel')}
          </label>
          <textarea id="post-body" name="body" required />

          <div class={styles.actions}>
            <Button type="submit">{t('posts.create')}</Button>
            <a href="/feed">{t('common.cancel')}</a>
          </div>
        </Stack>
      </form>
    </Layout>
  );
}
