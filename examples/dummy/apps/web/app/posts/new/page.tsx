/**
 * The editor. A native `<form>` posting to the action's generated route, so it works before
 * hydration, with JavaScript disabled, and from the offline fallback's queue. There is no
 * client-side form library, because there is nothing here a browser does not already do.
 */

import { TITLE_MAX } from '@postly/domain';
import { useT } from '@postly/i18n';
import type { JSX } from '@solidjs/web';
import type { ActionAnswer } from '@ultimat3/action';
import { derivePath, FORM_KEY_FIELD, useActionAnswer, useFormKey } from '@ultimat3/action';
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
  /**
   * measured: 2,456 B (2026-09-22; `buildIslands`, `hydrateRuntimeBytes`) — the update banner
   * 712 + the `idle` runtime 1,744, against 3,072. No page boot: no realtime island renders here.
   * why: the update banner (`app/update-banner.island.tsx`) — plain DOM, the service worker's
   * announcement, no realtime and no page boot, and `@ultimat3/core/page` for the two names it
   * shares with the worker and the render. It was 0 while the banner was a server component that
   * could never appear.
   *
   * measured: 20,741 B (2026-09-28; `x build --target static`'s `.x/build-stats.json`), against
   * 20,992 (`20.5kb`).
   * why: client navigation (`navigation: { client: ['app'] }` in `app.config.ts`) — the router,
   * `/_x/navigation/<hash>.js`, 18,276 B on every `app/` document, charged like the page boot: it
   * is interactivity this app opted into, and a route cannot remove it. +40 B in the `idle` runtime, which now visits each island root once
   * so it can re-run over a swapped-in body.
   *
   * measured: 21,536 B (2026-09-28; `x build --target static`'s `.x/build-stats.json`), against
   * 22,016 (`21.5kb`).
   * why: the router's input fixes (22.8.1) — a click the view transition aimed at `<html>` is given
   * to the element under the pointer, a press skips the running transition, and a press or click
   * cancels the pending prefetch, so a fast click sends one request, not two (+795 B).
   *
   * measured: 22,508 B (2026-10-02; `x build --target static`'s `budgets` step), against 22,528
   * (`22kb`).
   * why: the router's plan-101 slice 09 fixes (+774 B, router 19,269 → 20,043 B) — a reload or a
   * Back after a full load lands where the visitor left, the channel closes on `pagehide` so the
   * page can enter the back/forward cache, a form's line breaks go as CRLF, an aborted navigation's
   * sheets are retired, a finished older view transition no longer forgets the running one, and
   * `<a href="#">` and an unparsable href stay the browser's. The other +198 B is the router's
   * growth on main between 22.8.1's statement and this slice (19,071 → 19,269 B), unstated until now.
   * raised 22kb → 26kb (26.1.0, route-presented modals). measured: 26,580 B (2026-10-08;
   * `x build --target static`), against 26,624. why: the client router grew 19,966 → 24,058 B
   * (+4,092): `navigation: 'modal'` — a hash-addressed `<dialog>` over the page, reopened by a
   * reload, Back/Forward or a pasted URL, its forms posted through the router, and the router's
   * `refresh`/`openModal`/`closeModal` for navigating from code; charged to every
   * `app/` document, as the router is. Of the +4,072 B over 22,508, the router is
   * +4,092; −20 B is main's own drift between that measurement and 26.0.0.
   * raised 26kb → 27kb (27.2.3). measured: 26,893 B (2026-10-09; `x build --target static`),
   * against 27,648. why: a route modal closes on a press outside it — `closedby="any"` on the
   * router's `<dialog>` and the backdrop fallback for a browser without it, which closes only a
   * press that began AND ended outside the box; the router grew 24,058 → 24,371 B (+313), all of
   * the +313 B over 26,580.
   * raised 27kb → 30kb (29.1.0). measured: 30,367 B (2026-10-29; `x build --target static`),
   * against 30,720. why: the client router grew 24,448 → 27,845 B (+3,397) — a route modal
   * opens on the click as a busy frame its document then fills (`ultimate-modals`, the frame,
   * aborting on close), opened with `show()` + `showPopover()` instead of `showModal()` and so
   * keeping focus, Tab and Escape itself; charged to every `app/` document, as the router is.
   * All of the +3,397 B over main's 26,970 B.
   * raised 30kb → 31kb (30.0.0). measured: 31,740 B (2026-11-05; `x build --target static`), against
   * 31,744 and main's 30,331. why: the client router +1,409 B, all of it: `refresh()` keeps the
   * same visitor's focus (`navigation-refresh.ts`, `markFocus`/`restoreFocus`), never aborts a
   * click in flight and is asked its hold again at the swap; charged to every `app/` document.
   */
  // measured: 32067 B (2026-11-05; x build --target static, against wave 5a's 31,740) — why: the
  // client router +327 B: a navigation given up at `NAVIGATION_TIMEOUT_MS`
  // (`navigation-deadline.ts`) and a timed-out `refresh()` that fails quietly
  // (`navigation-refresh.ts`), all of it; charged to every `app/` document — raised 31kb → 32kb
  // (30.0.0, plan 101 wave 5b).
  // measured: 33294 B (2026-11-06; x build --target static, against 32,092) — why:
  // `/x-client-vitals.js` +1,202 B, real-user timings beaconed on hide (`clientErrors.vitals`,
  // `app/` only) — raised 32kb → 33kb (plan 101, 41).
  // raised 33kb → 33.1kb. measured: 33822 B (2026-11-12; x build --target static) — why: the client
  // router grew 29,764 → 29,884 (+120 B): a stylesheet that fails to load on navigation now forces a
  // full load and keeps the old sheets, so a page is never left unstyled.
  // measured: 33993 B (2026-11-19; x build --target static) — why: +145 B, no island of its own:
  // the client router +45 B (29,910 → 29,955), a soft navigation to a malformed fragment (`#50%`)
  // still runs scripts and fires `ultimate:navigated`, and `navigate()` to a fragment of the page
  // on screen scrolls instead of refetching and disposing its islands; the inline hydration runtime
  // +100 B, an island boots with the props inside its own wrapper, not the first script in the
  // document with its id (a modal's island took the page's). Against 33,848, origin/main built the
  // same way. Raised 33.1kb → 33.2kb.
  // measured: 35942 B (2026-11-24; x build --target static) — why: the client router +1,949 B
  // (29,955 → 31,904): a soft visit to a `stream` page reads the answer as it arrives, swaps
  // the shell in at the server's flush mark and fills each hole as its chunk lands, so the page
  // paints before its slowest hole (65 ms p95 against 2,041 ms). Raised 33.2kb → 35.1kb.
  // measured: 36776 B (2026-11-24; x build --target static) — why: the client router +834 B
  // (31,904 → 32,738): a streamed soft visit scrolls to a fragment its hole brings, holds its
  // recovery while the next visit is on its way, reloads a fragment URL it must load for real,
  // and drops keep-alive frames as they arrive. Raised 35.1kb → 36kb.
  // measured: 37045 B (2026-11-30; x build --target static) — why: the client router +210 B (32,797
  // → 33,007): a modal route's focus passes over an element the dialog does not display. Raised
  // 36kb → 37kb.
  // measured: 37980 B (2026-11-30; x build --target static) — why: the client router reads a modal
  // route's declared `reserve` and sizes its loading skeleton to it. Raised 37kb → 37.5kb.
  // measured: 43,039 B (2026-12-23; x build --target static; main built the same way: 38,019) —
  // why: the client router +4,885 B (33,981 → 38,866): a form is submitted without a page load, a
  // refused one keeps what was typed, and Back keeps an unsent draft, and the inline runtime +135
  // B. Raised 37.5kb → 42.5kb.
  budget: { js: '42.5kb' },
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
