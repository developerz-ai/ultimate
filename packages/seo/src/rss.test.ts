import { describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { buildFeed, type FeedChannel, type FeedItem } from './rss';

const CHANNEL = {
  title: 'Ultimate blog',
  description: 'Notes on shipping',
  siteUrl: 'https://ultimate.dev',
  feedUrl: '/blog/feed.xml',
  language: 'en',
} satisfies FeedChannel;

const ITEMS: FeedItem[] = [
  {
    id: 'https://ultimate.dev/blog/older',
    url: 'https://ultimate.dev/blog/older',
    title: 'Older & wiser',
    published: '2026-06-01T00:00:00.000Z',
  },
  {
    id: 'https://ultimate.dev/blog/newer',
    url: 'https://ultimate.dev/blog/newer',
    title: 'Newer',
    published: '2026-07-01T00:00:00.000Z',
    contentHtml: '<p>Body</p>',
    tags: ['release'],
  },
];

describe('buildFeed', () => {
  test('emits all three formats newest-first', () => {
    const feed = buildFeed(CHANNEL, ITEMS);
    // The item titles RSS actually emitted, in order — the same claim the JSON half below makes,
    // and for the same reason: a pairwise `indexOf` answers -1 for a title that is no longer in
    // the document, and -1 is less than every real index, so a feed that had dropped its newest
    // item read as newest-first. Anchored on `<item>`, so the channel's own <title> is not one.
    const rssTitles = [...feed.rss.matchAll(/<item>[\s\S]*?<title>([^<]*)<\/title>/g)].map(
      ([, title]) => title,
    );
    expect(rssTitles).toEqual(['Newer', 'Older &amp; wiser']);
    const json = JSON.parse(feed.json) as { items: Array<{ title: string }> };
    expect(json.items.map((item) => item.title)).toEqual(['Newer', 'Older & wiser']);
  });

  test('escapes XML in RSS and Atom but not in JSON Feed', () => {
    const feed = buildFeed(CHANNEL, ITEMS);
    expect(feed.rss).toContain('Older &amp; wiser');
    expect(feed.atom).toContain('Older &amp; wiser');
    expect(JSON.parse(feed.json)).toMatchObject({ version: 'https://jsonfeed.org/version/1.1' });
  });

  test('HTML content is CDATA in RSS and escaped in Atom', () => {
    const feed = buildFeed(CHANNEL, ITEMS);
    expect(feed.rss).toContain('<![CDATA[<p>Body</p>]]>');
    expect(feed.atom).toContain('&lt;p&gt;Body&lt;/p&gt;');
  });

  test('the self link is absolute in every format', () => {
    const feed = buildFeed(CHANNEL, ITEMS);
    expect(feed.rss).toContain(
      '<atom:link href="https://ultimate.dev/blog/feed.xml" rel="self" type="application/rss+xml"/>',
    );
    expect(feed.atom).toContain(
      '<link href="https://ultimate.dev/blog/feed.xml" rel="self" type="application/atom+xml"/>',
    );
    expect(JSON.parse(feed.json)).toMatchObject({
      feed_url: 'https://ultimate.dev/blog/feed.xml',
    });
  });

  test('each format names its own supplied relative self address', () => {
    const feed = buildFeed(
      { ...CHANNEL, feedUrl: { rss: '/r.xml', atom: '/a.xml', json: '/j.xml' } },
      ITEMS,
    );
    expect(feed.rss).toContain(
      '<atom:link href="https://ultimate.dev/r.xml" rel="self" type="application/rss+xml"/>',
    );
    expect(feed.atom).toContain(
      '<link href="https://ultimate.dev/a.xml" rel="self" type="application/atom+xml"/>',
    );
    expect(JSON.parse(feed.json)).toMatchObject({ feed_url: 'https://ultimate.dev/j.xml' });
  });

  test('absolute self addresses keep their host and escape query ampersands only in XML', () => {
    const feed = buildFeed(
      {
        ...CHANNEL,
        feedUrl: {
          rss: 'https://feeds.example.com/r.xml?lang=en&limit=10',
          atom: 'https://feeds.example.com/a.xml?lang=en&limit=10',
          json: 'https://feeds.example.com/j.xml?lang=en&limit=10',
        },
      },
      ITEMS,
    );
    expect(feed.rss).toContain(
      '<atom:link href="https://feeds.example.com/r.xml?lang=en&amp;limit=10" rel="self" type="application/rss+xml"/>',
    );
    expect(feed.atom).toContain(
      '<link href="https://feeds.example.com/a.xml?lang=en&amp;limit=10" rel="self" type="application/atom+xml"/>',
    );
    expect(JSON.parse(feed.json)).toMatchObject({
      feed_url: 'https://feeds.example.com/j.xml?lang=en&limit=10',
    });
  });
});

describe('a channel published in three formats', () => {
  /** What each document says its own address is: the one place a reader goes back to. */
  const selves = (channel: FeedChannel): Record<'rss' | 'atom' | 'json', unknown> => {
    const feed = buildFeed(channel, ITEMS);
    const self = (xml: string, type: string): string | undefined =>
      new RegExp(`<(?:atom:)?link href="([^"]*)" rel="self" type="${type}"/>`).exec(xml)?.[1];
    return {
      rss: self(feed.rss, 'application/rss\\+xml'),
      atom: self(feed.atom, 'application/atom\\+xml'),
      json: (JSON.parse(feed.json) as { feed_url: unknown }).feed_url,
    };
  };

  test('each document names its own address, a path or a whole URL', () => {
    const feedUrls = {
      rss: '/blog/rss.xml',
      atom: '/blog/atom.xml',
      json: 'https://feeds.ultimate.dev/blog.json',
    };
    expect(selves({ ...CHANNEL, feedUrls })).toEqual({
      rss: 'https://ultimate.dev/blog/rss.xml',
      atom: 'https://ultimate.dev/blog/atom.xml',
      json: 'https://feeds.ultimate.dev/blog.json',
    });
  });

  test('none of the three is named in a document that is not it', () => {
    const feed = buildFeed(
      { ...CHANNEL, feedUrls: { rss: '/r.xml', atom: '/a.xml', json: '/j.json' } },
      ITEMS,
    );
    const named = (text: string): readonly string[] =>
      ['/r.xml', '/a.xml', '/j.json'].filter((path) => text.includes(path));
    expect([named(feed.rss), named(feed.atom), named(feed.json)]).toEqual([
      ['/r.xml'],
      ['/a.xml'],
      ['/j.json'],
    ]);
  });

  test('`feedUrl` is the address of every document that is given none of its own', () => {
    const one = 'https://ultimate.dev/blog/feed.xml';
    expect(selves(CHANNEL)).toEqual({ rss: one, atom: one, json: one });
    const json = 'https://ultimate.dev/blog/feed.json';
    expect(selves({ ...CHANNEL, feedUrls: { json: '/blog/feed.json' } })).toEqual({
      rss: one,
      atom: one,
      json,
    });
    // `satisfies` checks the input contract without widening this string fixture to the union.
    const read: string = CHANNEL.feedUrl;
    expect(read).toBe('/blog/feed.xml');
  });

  test('partial feedUrls override object addresses and leave other formats on their own fallback', () => {
    const feedUrl = { rss: '/r.xml', atom: '/a.xml', json: '/j.json' };
    expect(selves({ ...CHANNEL, feedUrl, feedUrls: { atom: '/override.xml' } })).toEqual({
      rss: 'https://ultimate.dev/r.xml',
      atom: 'https://ultimate.dev/override.xml',
      json: 'https://ultimate.dev/j.json',
    });
    expect(
      selves({
        ...CHANNEL,
        feedUrl,
        feedUrls: { rss: '/override-r.xml', json: 'https://feeds.ultimate.dev/override.json' },
      }),
    ).toEqual({
      rss: 'https://ultimate.dev/override-r.xml',
      atom: 'https://ultimate.dev/a.xml',
      json: 'https://feeds.ultimate.dev/override.json',
    });
  });
});

/** A row whose date column holds prose — the shape a CMS actually hands a feed route. */
const UNDATED: FeedItem = {
  id: 'https://ultimate.dev/blog/undated',
  url: 'https://ultimate.dev/blog/undated',
  title: 'Undated',
  published: 'sometime last spring',
};

describe('buildFeed dates', () => {
  test('one item whose date will not parse still renders the whole feed', () => {
    const feed = buildFeed(CHANNEL, [...ITEMS, UNDATED]);
    for (const document of [feed.rss, feed.atom, feed.json]) {
      expect(document).toContain('Undated');
      expect(document).toContain('Newer');
      expect(document).not.toContain('Invalid Date');
      expect(document).not.toContain('NaN');
    }
    expect(() => JSON.parse(feed.json)).not.toThrow();
  });

  test('an unusable date is omitted, never invented', () => {
    const feed = buildFeed(CHANNEL, [UNDATED]);
    expect(feed.rss).not.toContain('<pubDate>');
    expect(feed.atom).not.toContain('<published>');
    const json = JSON.parse(feed.json) as { items: Array<Record<string, unknown>> };
    expect(json.items[0]).not.toHaveProperty('date_published');
    // Only the date is dropped — the item itself is still in the feed, whole.
    expect(feed.rss).toContain(
      '<guid isPermaLink="false">https://ultimate.dev/blog/undated</guid>',
    );
  });

  test("an entry with no date of its own carries the feed's, which Atom requires", () => {
    const atom = buildFeed(CHANNEL, [...ITEMS, UNDATED]).atom;
    expect(atom.match(/<updated>/g)).toHaveLength(4); // the feed, then all three entries
    expect(atom.match(/<updated>2026-07-01T00:00:00\.000Z<\/updated>/g)).toHaveLength(3);
  });

  test('an item with no usable date sorts last instead of scrambling the order', () => {
    const feed = buildFeed(CHANNEL, [UNDATED, ...ITEMS]);
    const json = JSON.parse(feed.json) as { items: Array<{ title: string }> };
    expect(json.items.map((item) => item.title)).toEqual(['Newer', 'Older & wiser', 'Undated']);
  });

  test('the feed timestamp is the newest date that parsed', () => {
    const rss = buildFeed(CHANNEL, [...ITEMS, UNDATED]).rss;
    expect(rss).toContain('<lastBuildDate>Wed, 01 Jul 2026 00:00:00 GMT</lastBuildDate>');
  });

  test('a channel timestamp that will not parse falls back to the items', () => {
    const feed = buildFeed({ ...CHANNEL, updated: 'whenever' }, ITEMS);
    expect(feed.rss).toContain('<lastBuildDate>Wed, 01 Jul 2026 00:00:00 GMT</lastBuildDate>');
    expect(feed.atom).toContain('<updated>2026-07-01T00:00:00.000Z</updated>');
  });

  test('with no usable timestamp anywhere the clock supplies one', () => {
    const clock = frozenClock('2026-03-04T05:06:07.000Z');
    const feed = buildFeed(CHANNEL, [UNDATED], { clock });
    expect(feed.rss).toContain('<lastBuildDate>Wed, 04 Mar 2026 05:06:07 GMT</lastBuildDate>');
    expect(feed.atom).toContain('<updated>2026-03-04T05:06:07.000Z</updated>');
  });

  test('an empty feed takes its timestamp from the clock too', () => {
    const feed = buildFeed(CHANNEL, [], { clock: frozenClock('2026-03-04T05:06:07.000Z') });
    expect(feed.atom).toContain('<updated>2026-03-04T05:06:07.000Z</updated>');
  });

  test('the default clock is the system clock', () => {
    // Under the harness that is the frozen instant, which is the point: the default is a seam and
    // not a `Date.now()` buried in the builder where no test could reach it.
    expect(buildFeed(CHANNEL, []).atom).toContain(`<updated>${new Date().toISOString()}</updated>`);
  });

  test('an offset timestamp is the same instant in all three formats', () => {
    const item: FeedItem = {
      id: 'https://ultimate.dev/blog/offset',
      url: 'https://ultimate.dev/blog/offset',
      title: 'Offset',
      published: '2026-07-01T02:00:00+02:00',
    };
    const feed = buildFeed(CHANNEL, [item]);
    expect(feed.rss).toContain('<pubDate>Wed, 01 Jul 2026 00:00:00 GMT</pubDate>');
    expect(feed.atom).toContain('<published>2026-07-01T00:00:00.000Z</published>');
    expect(JSON.parse(feed.json)).toMatchObject({
      items: [{ date_published: '2026-07-01T00:00:00.000Z' }],
    });
  });
});

describe('authors, rights and icon reach every format that has a place for them', () => {
  const AUTHORED: FeedChannel = {
    ...CHANNEL,
    author: { name: 'Ada & Co', email: 'ada@ultimate.dev', url: 'https://ultimate.dev/ada' },
    copyright: '© 2026 Ultimate <dev>',
    icon: 'https://ultimate.dev/icon.png',
  };

  test('Atom carries the feed author — RFC 4287 §4.1.1 requires one', () => {
    const { atom } = buildFeed(AUTHORED, ITEMS);
    expect(atom).toContain(
      '  <author><name>Ada &amp; Co</name><email>ada@ultimate.dev</email><uri>https://ultimate.dev/ada</uri></author>',
    );
  });

  test('an author with only a name emits only a name', () => {
    const { atom } = buildFeed({ ...CHANNEL, author: { name: 'Ada' } }, ITEMS);
    expect(atom).toContain('  <author><name>Ada</name></author>');
    expect(atom).not.toContain('<email>');
    expect(atom).not.toContain('<uri>');
  });

  test('Atom carries rights and icon', () => {
    const { atom } = buildFeed(AUTHORED, ITEMS);
    expect(atom).toContain('  <rights>© 2026 Ultimate &lt;dev&gt;</rights>');
    expect(atom).toContain('  <icon>https://ultimate.dev/icon.png</icon>');
  });

  test('a channel with none of them emits none of them', () => {
    const { atom } = buildFeed(CHANNEL, ITEMS);
    for (const element of ['<author>', '<rights>', '<icon>']) expect(atom).not.toContain(element);
  });

  test('an Atom entry author carries email and uri too', () => {
    const first = ITEMS[0];
    if (first === undefined) expect.unreachable('the fixture has an item');
    const { atom } = buildFeed(CHANNEL, [
      { ...first, author: { name: 'Lin', email: 'lin@ultimate.dev', url: 'https://l.in' } },
    ]);
    expect(atom).toContain(
      '      <author><name>Lin</name><email>lin@ultimate.dev</email><uri>https://l.in</uri></author>',
    );
  });

  test('an RSS item author with an email is <author>, in the form RSS 2.0 asks for', () => {
    const first = ITEMS[0];
    if (first === undefined) expect.unreachable('the fixture has an item');
    const { rss } = buildFeed(CHANNEL, [
      { ...first, author: { name: 'Lin & Co', email: 'lin@ultimate.dev' } },
    ]);
    expect(rss).toContain('      <author>lin@ultimate.dev (Lin &amp; Co)</author>');
    expect(rss).not.toContain('dc:creator');
    expect(rss).not.toContain('xmlns:dc');
  });

  test('an RSS item author with no email is dc:creator, and the namespace is declared', () => {
    // RSS 2.0's <author> is an e-mail address by definition; a bare name there fails validation.
    const first = ITEMS[0];
    if (first === undefined) expect.unreachable('the fixture has an item');
    const { rss } = buildFeed(CHANNEL, [{ ...first, author: { name: 'Lin' } }]);
    expect(rss).toContain('      <dc:creator>Lin</dc:creator>');
    expect(rss).toContain('xmlns:dc="http://purl.org/dc/elements/1.1/"');
    expect(rss).not.toContain('<author>');
  });

  test('an RSS feed with no authored item declares no namespace it does not use', () => {
    expect(buildFeed(CHANNEL, ITEMS).rss).not.toContain('xmlns:dc');
  });
});

describe('an item image reaches every format, not JSON Feed alone', () => {
  const pictured = (): FeedItem => {
    const first = ITEMS[0];
    if (first === undefined) return expect.unreachable('the fixture has an item');
    return { ...first, image: 'https://ultimate.dev/img/a.png?w=640&f=webp' };
  };

  test('Atom links it as an enclosure', () => {
    const { atom } = buildFeed(CHANNEL, [pictured()]);
    expect(atom).toContain(
      '      <link rel="enclosure" href="https://ultimate.dev/img/a.png?w=640&amp;f=webp"/>',
    );
  });

  test('RSS carries it as media:content, and declares the namespace', () => {
    // Not <enclosure>: RSS 2.0 requires a byte `length` there, and nothing here knows one.
    const { rss } = buildFeed(CHANNEL, [pictured()]);
    expect(rss).toContain(
      '      <media:content url="https://ultimate.dev/img/a.png?w=640&amp;f=webp" medium="image"/>',
    );
    expect(rss).toContain('xmlns:media="http://search.yahoo.com/mrss/"');
    expect(rss).not.toContain('<enclosure');
  });

  test('a site-relative image is made absolute, as the feed URL is', () => {
    const { atom, rss } = buildFeed(CHANNEL, [{ ...pictured(), image: '/img/a.png' }]);
    expect(atom).toContain('href="https://ultimate.dev/img/a.png"');
    expect(rss).toContain('url="https://ultimate.dev/img/a.png"');
  });

  test('a feed with no pictured item declares no media namespace and links no enclosure', () => {
    const { atom, rss } = buildFeed(CHANNEL, ITEMS);
    expect(rss).not.toContain('xmlns:media');
    expect(rss).not.toContain('media:content');
    expect(atom).not.toContain('rel="enclosure"');
  });
});

describe('every address in a feed is absolute', () => {
  const relative: FeedItem = {
    id: 'post-1',
    url: '/blog/hello world',
    title: 'Relative',
    published: '2026-07-01T00:00:00.000Z',
    image: '/img/one.png',
  };
  const feed = buildFeed({ ...CHANNEL, icon: '/icon.png' }, [relative]);

  test('a site-relative item links to the site in all three formats', () => {
    const link = 'https://ultimate.dev/blog/hello%20world';
    expect(feed.rss).toContain(`<link>${link}</link>`);
    expect(feed.atom).toContain(`<link href="${link}"/>`);
    expect(JSON.parse(feed.json)).toMatchObject({ items: [{ id: 'post-1', url: link }] });
  });

  test('JSON Feed makes its image and icon absolute, as Atom does', () => {
    expect(JSON.parse(feed.json)).toMatchObject({
      icon: 'https://ultimate.dev/icon.png',
      items: [{ image: 'https://ultimate.dev/img/one.png' }],
    });
  });

  test('an address on another host keeps its host: //cdn takes the scheme, data: stays whole', () => {
    const pixel = 'data:image/png;base64,iVBORw0KGgo=';
    const other = buildFeed({ ...CHANNEL, icon: '//cdn.example.com/i.png' }, [
      { ...relative, url: '//cdn.example.com/a', image: pixel },
    ]);
    const link = 'https://cdn.example.com/a';
    expect(other.rss).toContain(`<link>${link}</link>`);
    expect(other.atom).toContain(`<link href="${link}"/>`);
    for (const text of [other.rss, other.atom]) expect(text).toContain(pixel);
    expect(other.atom).toContain('<icon>https://cdn.example.com/i.png</icon>');
    expect(JSON.parse(other.json)).toMatchObject({
      icon: 'https://cdn.example.com/i.png',
      items: [{ url: link, image: pixel }],
    });
  });

  test('a site address that is no URL joins as every other link does, and //cdn is https', () => {
    const other = buildFeed({ ...CHANNEL, siteUrl: 'ultimate.dev' }, [
      { ...relative, url: '//cdn.example.com/a' },
    ]);
    expect(other.rss).toContain('<link>https://cdn.example.com/a</link>');
    expect(other.rss).toContain('ultimate.dev/blog/feed.xml');
  });

  test('an address of another scheme is the author’s own, left alone', () => {
    const other = buildFeed(CHANNEL, [{ ...relative, url: 'urn:isbn:0451450523' }]);
    expect(other.rss).toContain('<link>urn:isbn:0451450523</link>');
  });
});
