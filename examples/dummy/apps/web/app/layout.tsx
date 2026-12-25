/**
 * The authed shell. Flushed in the first streaming chunk, so it must not await anything: the
 * actor and their org come from the request context the framework already resolved.
 *
 * The viewer (locale + zone) is the request's, read by each page through `useViewer()`: no
 * context provider, for the reason `<UiProvider>` is absent below.
 *
 * **No `<UiProvider>` here.** It threw `X_UI_RUNTIME_MISSING` on every render of this shell — a
 * Provider needs a reactive owner and a server render has none, so its values would have reached no
 * descendant even if it had rendered. `useUi()` reads the locale and the zone off the request
 * context instead; a provider belongs inside a `*.island.tsx`, under the `mount()` that registered
 * a runtime. The member's `theme` went with it: `UiProvider` only ever wrote `data-theme` from a
 * client effect, so this shell never set the attribute its own header claimed it did.
 */

import { useT } from '@postly/i18n';
import type { JSX } from '@solidjs/web';
import { derivePath } from '@ultimat3/action';
import { type IslandComponent, island } from '@ultimat3/render';
import { BottomNav, Icon } from '@ultimat3/ui';
import { iconActivity } from '@ultimat3/ui/icons/activity';
import { iconKanban } from '@ultimat3/ui/icons/kanban';
import { iconNewspaper } from '@ultimat3/ui/icons/newspaper';
import { iconSettings } from '@ultimat3/ui/icons/settings';
import type { Api } from '../api';
import styles from './layout.module.scss';

/** `endSession` → `POST /api/sessions/end`, derived — `app/auth/actions/end-session.ts` sets the cookie. */
const SIGN_OUT_ENDPOINT = derivePath('endSession' satisfies keyof Api['actions']).path;

const BANNER_PROPS = ['label', 'action'] as const;

/** The update banner as a page declares it — `app/update-banner.island.tsx`. */
export type UpdateBannerIsland = IslandComponent<typeof BANNER_PROPS>;

/**
 * Declare the update banner on a page: call it at the PAGE's module scope, above `defineRoute`,
 * with the island's path relative to that page. An `island()` belongs to the route whose
 * `defineRoute` drains it (`@ultimat3/render`'s `island.ts`), and this module is evaluated once
 * for every page — a call here would hand the banner to whichever route loaded first.
 */
export const updateBannerIsland = (src: string): UpdateBannerIsland =>
  island({ src, props: BANNER_PROPS });

export function Layout(props: {
  readonly children: JSX.Element;
  /** This page's `updateBannerIsland(...)`. */
  readonly banner: UpdateBannerIsland;
  /**
   * The page's own path, so the phone's bottom bar marks where the reader is (`currentOf`: the
   * longest destination covering it — `/posts/new` marks nothing, `/runs` marks Runs).
   */
  readonly here: string;
}): JSX.Element {
  const t = useT();
  return (
    <div class={styles.shell}>
      <header class={styles.bar}>
        <a class={styles.brand} href="/feed">
          {t('common.appName')}
        </a>

        {/*
            No org switcher yet. `@postly/ui`'s `OrgSwitcher` posts a native form to a path nothing
            serves (`/_x/session/org`, until 2026-08). A session write IS an action's to make —
            `app/auth/actions/`' sign-out below sets its cookie on `ctx.headers` — so switching
            org is the same shape, one more action, when an org switcher earns its place.
          */}
        <nav class={styles.nav} aria-label={t('app.nav.org')}>
          <a href="/feed">{t('app.nav.feed')}</a>
          <a href="/posts/board">{t('app.nav.board')}</a>
          <a href="/runs">{t('app.nav.runs')}</a>
          <a href="/settings">{t('app.nav.settings')}</a>
        </nav>

        {/* A native form: it works with scripting off, and the redirect is the full navigation
              the page's realtime rescopes on. */}
        <form method="post" action={SIGN_OUT_ENDPOINT} class={styles.signOut}>
          <button type="submit">{t('common.signOut')}</button>
        </form>
      </header>

      <props.banner label={t('errors.updateAvailable')} action={t('errors.updateAction')}>
        {/* A deploy can take the banner's own script away, and then nothing is left on the page to
              offer the reload. This is there from the start, and the stylesheet alone shows it. */}
        <p class={styles.outdated} data-role="outdated" role="status">
          {t('errors.pageOutdated')} <a href={props.here}>{t('errors.updateAction')}</a>
        </p>
      </props.banner>

      <main class={styles.main}>{props.children}</main>

      {/* Below `md` only: the same four destinations in thumb reach, clear of the home
            indicator. Links, no script; the header's nav stays for every other width. */}
      <div class={styles.bottomNav}>
        <BottomNav
          label={t('app.nav.org')}
          currentHref={props.here}
          items={[
            { label: t('app.nav.feed'), href: '/feed', icon: <Icon glyph={iconNewspaper} /> },
            {
              label: t('app.nav.board'),
              href: '/posts/board',
              icon: <Icon glyph={iconKanban} />,
            },
            { label: t('app.nav.runs'), href: '/runs', icon: <Icon glyph={iconActivity} /> },
            {
              label: t('app.nav.settings'),
              href: '/settings',
              icon: <Icon glyph={iconSettings} />,
            },
          ]}
        />
      </div>
    </div>
  );
}
