// The social card a link preview is built from: `og:*`, `article:*`, `twitter:*`. One rule and one
// switch — a document that may not be indexed carries no card unless the route declares
// `socialCard: true`, and that field never touches the robots directives.

import { describe, expect, test } from 'bun:test';
import { type HeadTag, type RouteMeta, renderMeta } from './meta';

const META: RouteMeta = {
  title: 'Ship it',
  titleTemplate: '%s — Ultimate',
  description: 'How Ultimate makes the static path the one everyone eats first.',
  canonical: '/blog/ship-it',
  og: {
    type: 'article',
    image: { url: '/og/ship-it.png', width: 1200, height: 630 },
    publishedTime: '2026-07-26',
  },
  twitter: { site: '@ultimate', image: '/og/ship-it.png' },
  alternates: [
    { hreflang: 'en', href: '/blog/ship-it' },
    { hreflang: 'es', href: '/es/blog/ship-it' },
  ],
};

const LOCALIZATION = {
  locale: 'en',
  defaultLocale: 'en',
  alternates: [
    { locale: 'en', path: '/blog/ship-it' },
    { locale: 'es', path: '/es/blog/ship-it' },
  ],
};

function find(tags: readonly HeadTag[], attr: string, value: string) {
  return tags.filter((tag) => tag.attrs[attr] === value);
}

/** The card, whichever half declares it: `og:*`, `article:*` and `twitter:*` are one unit. */
function card(tags: readonly HeadTag[]) {
  return tags.filter((tag) =>
    /^(?:og|article|twitter):/.test(tag.attrs['property'] ?? tag.attrs['name'] ?? ''),
  );
}

describe('the social card', () => {
  test('a noindex route that opts in carries its card, declared and derived', () => {
    const tags = renderMeta(
      { ...META, robots: { index: false }, socialCard: true },
      { baseUrl: 'https://ultimate.dev', localization: LOCALIZATION },
    );

    // Declared values win.
    expect(find(tags, 'name', 'twitter:site')[0]?.attrs['content']).toBe('@ultimate');
    expect(find(tags, 'property', 'og:type')[0]?.attrs['content']).toBe('article');
    expect(find(tags, 'property', 'og:image:width')[0]?.attrs['content']).toBe('1200');
    expect(find(tags, 'property', 'article:published_time')[0]?.attrs['content']).toBe(
      '2026-07-26',
    );
    // The derived ones come with it.
    expect(find(tags, 'property', 'og:title')[0]?.attrs['content']).toBe('Ship it');
    expect(find(tags, 'property', 'og:description')[0]?.attrs['content']).toBe(META.description);
    expect(find(tags, 'property', 'og:url')[0]?.attrs['content']).toBe(
      'https://ultimate.dev/blog/ship-it',
    );
    expect(find(tags, 'property', 'og:locale')[0]?.attrs['content']).toBe('en');
    expect(find(tags, 'name', 'twitter:card')[0]?.attrs['content']).toBe('summary_large_image');
    expect(find(tags, 'name', 'twitter:title')[0]?.attrs['content']).toBe('Ship it');
    // The card is one unit — a half-card is not a preview.
    expect(card(tags).length).toBeGreaterThan(0);
  });

  test('the opt-in never touches the robots line, the canonical or the hreflang cluster', () => {
    const tags = renderMeta(
      { ...META, robots: { index: false }, socialCard: true },
      { baseUrl: 'https://ultimate.dev', localization: LOCALIZATION },
    );

    expect(find(tags, 'name', 'robots')[0]?.attrs['content']).toBe('noindex,follow');
    expect(find(tags, 'rel', 'canonical')).toHaveLength(1);
    expect(find(tags, 'rel', 'canonical')[0]?.attrs['href']).toBe(
      'https://ultimate.dev/blog/ship-it',
    );
    expect(find(tags, 'rel', 'alternate').length).toBeGreaterThan(0);
  });

  test('a document that is not indexed carries no social tags, declared or derived', () => {
    const tags = renderMeta(
      { ...META, robots: { index: false } },
      { baseUrl: 'https://ultimate.dev', localization: LOCALIZATION },
    );

    expect(card(tags)).toEqual([]);
    // Everything that is not a card survives: the page still has a title, a robots line, its
    // canonical and its hreflang cluster.
    expect(tags.some((tag) => tag.tag === 'title')).toBe(true);
    expect(find(tags, 'name', 'robots')[0]?.attrs['content']).toBe('noindex,follow');
    expect(find(tags, 'rel', 'canonical')).toHaveLength(1);
    expect(find(tags, 'rel', 'alternate').length).toBeGreaterThan(0);
  });

  test('an indexable route keeps its card, and the switch is inert there', () => {
    const opted = renderMeta({ ...META, socialCard: true });
    const plain = renderMeta(META);

    expect(find(plain, 'property', 'og:title')).toHaveLength(1);
    expect(find(plain, 'name', 'twitter:card')).toHaveLength(1);
    // The switch changes nothing on a document that keeps its card anyway.
    expect(opted).toEqual(plain);
  });

  test('`follow: false` alone keeps the card: only `index: false` withdraws it', () => {
    const tags = renderMeta({ ...META, robots: { follow: false } });
    expect(find(tags, 'property', 'og:title')).toHaveLength(1);
    expect(find(tags, 'name', 'twitter:card')).toHaveLength(1);
  });
});

describe('unit · an image on another host keeps its host', () => {
  const contentOf = (meta: RouteMeta, key: string, baseUrl = 'https://shop.example') =>
    renderMeta(meta, { baseUrl, path: '/list' }).find(
      ({ attrs }) => attrs['property'] === key || attrs['name'] === key,
    )?.attrs['content'];

  test.each([
    // How a CMS or a CDN helper writes one. Both were joined onto the site as a path, so the link
    // preview had no picture and nothing said so.
    ['//cdn.example/a.png', 'https://cdn.example/a.png'],
    ['HTTPS://cdn.example/a.png', 'HTTPS://cdn.example/a.png'],
    ['https://cdn.example/a.png', 'https://cdn.example/a.png'],
    ['/a.png', 'https://shop.example/a.png'],
    ['a.png', 'https://shop.example/a.png'],
  ])('%s', (image, expected) => {
    expect(contentOf({ og: { image } }, 'og:image')).toBe(expected);
    expect(contentOf({ og: { image: { url: image } } }, 'og:image')).toBe(expected);
    expect(contentOf({ twitter: { image } }, 'twitter:image')).toBe(expected);
  });

  test('`//` takes the site’s own scheme', () => {
    const image = '//cdn.example/a.png';
    expect(contentOf({ og: { image } }, 'og:image', 'http://localhost:3000')).toBe(
      'http://cdn.example/a.png',
    );
  });

  test('the page’s own address never leaves the site by a `//`, which a request may hold', () => {
    const tags = renderMeta(
      { canonical: '//evil.example/x', og: { url: '//evil.example/x' } },
      { baseUrl: 'https://shop.example', path: '//evil.example/x' },
    );
    const said = tags.flatMap(({ attrs }) => [attrs['href'], attrs['content']]);
    expect(said.filter((value) => value?.startsWith('https://evil'))).toEqual([]);
    expect(said).toContain('https://shop.example/evil.example/x');
  });
});

// An address the app wrote beside one a visitor chose. `//host/…` names another host, and only the
// first may: a request for `//evil.example/x` is a page of this site, and must not say otherwise.
describe('unit · a canonical written //host', () => {
  const baseUrl = 'https://shop.example';
  const hrefs = (meta: RouteMeta, path?: string) => {
    const tags = renderMeta(meta, { baseUrl, ...(path === undefined ? {} : { path }) });
    const one = (found: (attrs: Readonly<Record<string, string>>) => boolean) =>
      tags.find((tag) => found(tag.attrs))?.attrs;
    return {
      canonical: one((attrs) => attrs['rel'] === 'canonical')?.['href'],
      og: one((attrs) => attrs['property'] === 'og:url')?.['content'],
      other: one((attrs) => attrs['hreflang'] === 'de')?.['href'],
      fallback: one((attrs) => attrs['hreflang'] === 'x-default')?.['href'],
    };
  };
  const written: RouteMeta = {
    canonical: '//www.example/a',
    alternates: [{ hreflang: 'de', href: '//de.example/a' }],
    xDefault: '//www.example/a',
  };

  test('in the meta of a route is that host, on the scheme of the site', () => {
    const said = {
      canonical: 'https://www.example/a',
      og: 'https://www.example/a',
      other: 'https://de.example/a',
      fallback: 'https://www.example/a',
    };
    expect(hrefs(written, '/a')).toEqual(said);
    expect(hrefs(written)).toEqual(said);
    expect(hrefs({ canonical: '/a', og: { url: '//www.example/b' } }, '/a').og).toBe(
      'https://www.example/b',
    );
  });

  test.each(['//evil.example/x', '/de//evil.example/x', '/%2Fevil.example/x', '/%2fevil.example'])(
    'on a request for %s names no host, whichever way the route echoes the path',
    (path) => {
      const echoes = ['//evil.example/x', '///evil.example/x', path];
      for (const canonical of [undefined, ...echoes]) {
        const meta: RouteMeta = {
          ...(canonical === undefined ? {} : { canonical, og: { url: canonical } }),
          alternates: [{ hreflang: 'de', href: canonical ?? path }],
        };
        for (const href of Object.values(hrefs(meta, path))) {
          expect(URL.parse(href ?? '')?.host).toBe('shop.example');
        }
      }
    },
  );

  // `/${path}` over a path that has its slash already: a page of this site on every release so far.
  test.each(['//pricing', '//posts/hello', '//og/home.png', '//v1.2/notes', '//posts/a.b:3'])(
    '%s has no host in it, and stays a path',
    (value) => {
      const own = `https://shop.example${value.slice(1)}`;
      expect(hrefs({ canonical: value }, '/pricing').canonical).toBe(own);
      const tags = renderMeta({ og: { image: value }, twitter: { image: value } }, { baseUrl });
      const said = tags.flatMap(({ attrs }) =>
        ['og:image', 'twitter:image'].includes(attrs['property'] ?? attrs['name'] ?? '')
          ? [attrs['content']]
          : [],
      );
      expect(said).toEqual([own, own]);
    },
  );

  test.each(['//www.example', '//www.example?a=1', '//localhost/a', '//assets:3000/a'])(
    '%s has one',
    (value) => {
      expect(hrefs({ canonical: value }, '/a').canonical).toBe(`https:${value}`);
    },
  );

  test('three slashes are a path whoever wrote them', () => {
    expect(hrefs({ canonical: '///a' }, '/a').canonical).toBe('https://shop.example/a');
  });
});
