/**
 * The org feed. The rows are LIVE — they arrive over the sync node's socket, not from a resolving
 * promise — so the page itself renders none of them: it renders the header the server already
 * knows and the island's loading shell, and `feed.island.tsx` replaces that shell with the
 * subscription once a browser has booted it.
 *
 * That split is issue #271's other half. Until 2026-08-23 this page called `useConnection()` and
 * `useLiveFeed()` in its own body while declaring no `island()` — so no module of this route ever
 * ran in a browser, no `setLiveClient()` could happen, and the page server-rendered its loading
 * branch and stayed there, at 200, with `x verify` green. `X_LIVE_ROUTE_NO_ISLAND` is now the
 * build error that says so.
 *
 * `render: 'stream'` — the `app/` default — for the activity count, a read the shell does not wait
 * for: it is the `<Hole>` below. The rows are not a hole: nothing on the server has them.
 */

import { useT } from '@postly/i18n';
import type { JSX } from '@solidjs/web';
import { catalogSubset } from '@ultimat3/i18n/subset';
import type { KnownPermission } from '@ultimat3/policy';
import { defineRoute, Hole, island } from '@ultimat3/render';
import { Skeleton, Text, uiCatalog } from '@ultimat3/ui';
import { useActor } from '../../shared/actor';
import { Layout, updateBannerIsland } from '../layout';
import { feedActivity } from '../posts/queries/feed-activity';
import { useViewer } from '../viewer-context';
import styles from './page.module.scss';

/**
 * The page's one island, declared ABOVE `defineRoute` so the route can drain it — the same shape
 * `/settings` uses. `props` are the exact keys the browser receives, as JSON and already
 * translated: a catalog cannot cross the wire and neither can a callback.
 */
const LiveFeed = island({
  src: './feed.island.tsx',
  props: ['orgId', 'locale', 'zone', 'labels', 'ui', 'commands'],
});

/** The layout's update banner — an island of THIS route, so it is declared here. */
const Banner = updateBannerIsland('../update-banner.island.tsx');

export const config = defineRoute({
  render: 'stream',
  /**
   * The org's feed is not public, and the route has to say so: a page declaring no `policy` is
   * registered `auth: 'public'` (`metaOf` in `packages/cli/src/runtime-render.ts`), which also skips
   * `render-ssr`'s gated branch — so the response carries no `vary: cookie` and a shared cache may
   * hand one member's feed to the next visitor. The coarse permission only; `liveFeed`'s own
   * `feedRead` still decides the org, per subscriber, on every row.
   */
  policy: { permission: 'feed:read' satisfies KnownPermission },
  /**
   * Network-first for the document, cache-first for the content-hashed chunks. The feed's *rows*
   * are not cached by the service worker at all — they come from the live subscription.
   */
  offline: 'runtime',
  hydrate: 'idle',
  // Fetched on hover as well as on click: this page's GET only renders — it records nothing, so a
  // guess that never becomes a visit costs one read. The server refuses a prefetch of any page
  // that does not say this (`@ultimat3/http`'s navigation gate).
  navigation: 'prefetch',
  // What each earlier raise bought is in this file's `git log`.
  // measured: 281,002 B (2026-12-27; x build --target static; main built the same way: 279,978) — why:
  // the page boot +1,024 B: rows that share an id are told apart by their record key, in a live window
  // and in the place a page comes back with, and `core`'s actor says which facts it knows by name
  // alone. Raised 274kb → 274.5kb.
  // measured: 281,175 B (2026-12-27, the same way) — why: the client router +137 B: a refresh says
  // what it is, and takes no other page for its answer, so an offline service worker, an older one
  // too, leaves the page on screen. Raised 274.5kb → 275kb.
  // measured: 281,708 B (2026-12-31, the same way) — why: +533 B, the client router's: a stylesheet or a
  // script that does not answer ends a navigation in a full load, where it held it open for good, and
  // the scripts of a page that was left no longer run in the next one. Raised 275kb → 275.2kb.
  // measured: 282,173 B (2027-01-01, the same way; main: 281,696) — why: Solid 2.0.6 +405 B, and the client
  // router +72 B: a visit still on its way when the page is left is given up. Raised 275.2kb → 275.6kb.
  // measured: 282,231 B (2027-01-02, the same way, both merged) — why: +58 B, the dialog's: one closed by the
  // first Escape after a load tells its owner at once. Raised 275.6kb → 275.7kb.
  budget: { js: '275.7kb' },
  meta: ({ t }) => ({ title: t('app.feed.metaTitle'), robots: { index: false } }),
});

/**
 * The badge's count: the only place this page fetches, and it starts after the first flush. The
 * read answers one synthetic row per org, or none before the first post.
 */
async function activityLine(): Promise<string> {
  const t = useT();
  const rows = await feedActivity({ orgId: useActor().orgId });
  return t('app.feed.activity', { count: rows[0]?.publishedCount ?? 0 });
}

export function Page(): JSX.Element {
  const t = useT();
  const actor = useActor();
  const viewer = useViewer();

  return (
    <Layout banner={Banner} here="/feed">
      <header class={styles.header}>
        <h1>{t('app.feed.heading', { org: actor.org.name })}</h1>
        <Text tone="muted" class={styles.activity}>
          <Hole fallback={<Skeleton lines={1} />}>{activityLine}</Hole>
        </Text>
        <a class={styles.new} href="/posts/new">
          {t('app.feed.newPost')}
        </a>
      </header>

      {/*
        The island's wrapper, and what the server puts inside it: the loading state, which is the
        honest thing for a server to say about rows only a socket has. `mount` replaces it.
      */}
      <LiveFeed
        orgId={actor.orgId}
        locale={t.locale}
        zone={viewer.zone}
        labels={{
          empty: t('app.feed.empty'),
          list: t('app.nav.feed'),
          offline: t('app.feed.offlineNotice'),
          likes: catalogSubset(t, ['app.post.likes']),
          like: t('app.post.like'),
          queued: t('errors.offlineQueued'),
          refused: t('errors.likeRefused'),
          update: t('errors.updateAvailable'),
          reload: t('errors.updateAction'),
          refresh: t('app.feed.refresh'),
        }}
        ui={uiCatalog(t)}
        commands={{
          labels: {
            title: t('app.commands.title'),
            filterLabel: t('app.commands.filterLabel'),
            filterPlaceholder: t('app.commands.filterPlaceholder'),
            emptyText: t('app.commands.empty'),
            escHint: t('app.commands.esc'),
            goTo: t('app.commands.goTo'),
            posts: t('app.commands.posts'),
          },
          destinations: [
            { label: t('app.nav.feed'), href: '/feed' },
            { label: t('app.nav.runs'), href: '/runs' },
            { label: t('app.nav.settings'), href: '/settings' },
            { label: t('app.feed.newPost'), href: '/posts/new' },
          ],
        }}
      >
        <Skeleton lines={4} />
      </LiveFeed>
    </Layout>
  );
}
