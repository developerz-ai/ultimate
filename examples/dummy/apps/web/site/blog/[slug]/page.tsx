/**
 * One public post. ISR: prerendered at build, and PURGED when anything tagged `blog` is written —
 * which is what `publishPost` and `withdrawPost` declare in their `cache.invalidates`. Purged and
 * not marked stale, because a withdrawn article must not be answered one more time; the next
 * request renders it, and finds the 404. `ttl: '5m'` is how long a replica that missed the purge
 * can still answer its copy. `query: []`: the page varies on no query parameter.
 *
 * The route never touches the database. `prerender` and the page body both go through the typed
 * read client — `Api['queries']` is a type, so this file has no edge into `app/` and stays inside
 * the 0kb budget.
 */

import { useT } from '@postly/i18n';
import { PostCard } from '@postly/ui';
import type { JSX } from '@solidjs/web';
import { defineRoute } from '@ultimat3/render';
import { ld } from '@ultimat3/seo';
import { DateTime } from '@ultimat3/ui';
import { Show } from 'solid-js';
import { queries } from '../../../shared/client';
import { blogHref, toCardPost } from '../../../shared/entities';
import { memberName } from '../../../shared/member-name';
import { oneRow } from '../../../shared/rows';
import { tag } from '../../../shared/tags';
import { anonymousViewer } from '../../../shared/viewer';
import styles from './page.module.scss';

export const config = defineRoute({
  render: 'isr',
  revalidate: { tags: [tag.blog], ttl: '5m', onInvalidate: 'purge', query: [] },
  /**
   * One page per published slug; unpublishing removes it from the sitemap in the same build. A
   * read answers rows and a prerender answers params, so the slug is projected out — a bare
   * string fills this route's single dynamic segment, and handing the row over whole would put
   * its `updatedAt` in the param map as a second segment nothing routes.
   */
  prerender: async () => (await queries.publicPostSlugs({})).map((post) => post.slug),
  offline: 'runtime',
  hydrate: 'never',
  budget: { js: '0kb' },
  /**
   * `publishedAt` is a `Date` as it comes: the read names its instants on the wire
   * (`x-ultimate-dates`) and the query client revives them, so `meta` below can call
   * `toISOString()` on it with no conversion here.
   */
  load: async ({ params }) => {
    const slug = params.slug ?? '';
    return oneRow(await queries.publicPost({ slug }), slug);
  },
  /**
   * `dateModified` is deliberately absent: `PostView` excludes `updatedAt` (`app/posts/entity.ts`)
   * because a row's storage mtime is not an editorial fact, and `ld.Article` already defaults it
   * to `datePublished`. An `Article` needs a published instant, so a row without one — which this
   * read cannot return, since it filters `status: 'published'` — emits no node rather than a node
   * a crawler rejects.
   */
  meta: ({ data, t, url }) => ({
    title: data.title,
    description: data.excerpt,
    og: { image: data.coverUrl ?? '/og/blog.png' },
    canonical: url,
    ld: [
      ld.BreadcrumbList({
        items: [
          { name: t('common.appName'), url: '/' },
          { name: t('site.blog.metaTitle'), url: '/blog' },
          { name: data.title, url },
        ],
      }),
      ...(data.publishedAt === null
        ? []
        : [
            ld.Article({
              headline: data.title,
              description: data.excerpt,
              ...(data.coverUrl === null ? {} : { image: data.coverUrl }),
              datePublished: data.publishedAt.toISOString(),
              author: { name: memberName(t, data.authorName) },
            }),
          ]),
    ],
  }),
});

/** The row the loader unwrapped, not the page of rows the read answered. */
type BlogPost = Awaited<ReturnType<typeof queries.publicPost>>[number];

export function Page(props: { readonly data: BlogPost }): JSX.Element {
  const t = useT();
  // An ISR document is ONE page for every reader, so it renders in the default zone — never one
  // reader's, and never the server's. The locale is the render's own. There is no `request` prop:
  // no renderer passes one, and reading it crashed this page as soon as a post was published.
  const viewer = () => anonymousViewer({ locale: t.locale });

  return (
    <main class={styles.page}>
      <article>
        <header class={styles.header}>
          <h1>{props.data.title}</h1>
          <p class={styles.meta}>
            {t('site.blog.by', { name: memberName(t, props.data.authorName) })}
            <Show when={props.data.publishedAt}>
              {(publishedAt) => (
                <DateTime value={publishedAt()} timeZone={viewer().zone} dateStyle="long" />
              )}
            </Show>
          </p>
        </header>

        <div class={styles.body}>{props.data.body}</div>
      </article>

      <aside class={styles.related}>
        <a href="/blog">{t('site.blog.backToBlog')}</a>
        {/* Same card component the authed feed uses — one mapping, two surfaces, zero JS here. */}
        <PostCard post={toCardPost(props.data)} href={blogHref(props.data)} zone={viewer().zone} />
      </aside>
    </main>
  );
}
