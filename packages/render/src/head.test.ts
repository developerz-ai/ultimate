// Exercises `head.ts` in isolation from `@ultimat3/seo`: fake `HeadRenderers` stand in for the
// real catalog binding (covered separately by `head-seo.test.ts`), so this file pins the
// merge/dedupe order, the tag renderer's escaping rules, and the inlined theme script's guard.

import { describe, expect, test } from 'bun:test';
import { MOTION_STORAGE_KEY } from '@ultimat3/core';
import type { RouteMeta } from '@ultimat3/seo';
import { BudgetExceededError } from './errors';
import {
  documentBaseline,
  type HeadRenderers,
  type HeadTag,
  headFromMeta,
  mergeHead,
  renderHead,
  THEME_SCRIPT_MAX_BYTES,
  themeScript,
  themeScriptBody,
} from './head';

describe('mergeHead', () => {
  test('a later source wins over an earlier one sharing a key', () => {
    const first: HeadTag[] = [{ kind: 'title', key: 'title', content: 'First' }];
    const second: HeadTag[] = [{ kind: 'title', key: 'title', content: 'Second' }];
    const merged = mergeHead(first, second);
    expect(merged).toEqual([{ kind: 'title', key: 'title', content: 'Second' }]);
  });

  test('output is ordered by kind, then by first-seen position within a kind', () => {
    const sourceA: HeadTag[] = [
      { kind: 'script', key: 'script:a', content: 'a' },
      { kind: 'title', key: 'title', content: 'T' },
    ];
    const sourceB: HeadTag[] = [
      { kind: 'meta', key: 'meta:desc', content: 'd' },
      { kind: 'base', key: 'base', attrs: { href: '/' } },
      { kind: 'script', key: 'script:b', content: 'b' },
    ];
    const merged = mergeHead(sourceA, sourceB);
    expect(merged.map((tag) => tag.key)).toEqual([
      'base',
      'title',
      'meta:desc',
      'script:a',
      'script:b',
    ]);
  });

  test('disjoint keys across sources all survive', () => {
    const merged = mergeHead(
      [{ kind: 'meta', key: 'meta:a', content: 'a' }],
      [{ kind: 'meta', key: 'meta:b', content: 'b' }],
    );
    expect(merged.map((tag) => tag.key).sort()).toEqual(['meta:a', 'meta:b']);
  });

  test('no sources, or all-empty sources, produce an empty array', () => {
    expect(mergeHead()).toEqual([]);
    expect(mergeHead([], [])).toEqual([]);
  });
});

describe('headFromMeta', () => {
  const meta = { title: 'Home' } as RouteMeta;
  const BASELINE = new Set(documentBaseline().map((tag) => tag.key));
  /** Every document carries the baseline; these tests are about what the ROUTE contributes. */
  const routeTags = (tags: readonly HeadTag[]) => tags.filter((tag) => !BASELINE.has(tag.key));

  test('includes the tags from renderers.renderMeta', () => {
    const renderers: HeadRenderers = {
      renderMeta: () => [{ kind: 'title', key: 'title', content: 'Home' }],
    };
    const tags = headFromMeta(meta, renderers);
    expect(routeTags(tags)).toEqual([{ kind: 'title', key: 'title', content: 'Home' }]);
  });

  test('adds one ld+json script tag when renderLd returns a non-null string', () => {
    const renderers: HeadRenderers = {
      renderMeta: () => [],
      renderLd: () => '{"@type":"WebSite"}',
    };
    const tags = headFromMeta(meta, renderers);
    expect(routeTags(tags)).toEqual([
      {
        kind: 'script',
        key: 'script:ld+json',
        attrs: { type: 'application/ld+json' },
        content: '{"@type":"WebSite"}',
      },
    ]);
  });

  test('adds no ld+json tag when renderLd returns null', () => {
    const renderers: HeadRenderers = {
      renderMeta: () => [],
      renderLd: () => null,
    };
    expect(routeTags(headFromMeta(meta, renderers))).toEqual([]);
  });

  test('adds no ld+json tag when renderLd is not provided', () => {
    const renderers: HeadRenderers = { renderMeta: () => [] };
    expect(routeTags(headFromMeta(meta, renderers))).toEqual([]);
  });

  test('overrides participate in the same last-writer-wins merge', () => {
    const renderers: HeadRenderers = {
      renderMeta: () => [{ kind: 'meta', key: 'meta:description', content: 'first' }],
    };
    const overrides: HeadTag[] = [{ kind: 'meta', key: 'meta:description', content: 'second' }];
    const tags = headFromMeta(meta, renderers, overrides);
    expect(routeTags(tags)).toEqual([{ kind: 'meta', key: 'meta:description', content: 'second' }]);
  });
});

describe('renderHead', () => {
  test('void kinds render as a single self-closing-style tag with no closing tag', () => {
    const html = renderHead([{ kind: 'meta', key: 'meta:x', attrs: { name: 'x' } }]);
    expect(html).toBe('<meta name="x">');
    expect(html).not.toContain('</meta>');
  });

  test('link and base are void too', () => {
    expect(renderHead([{ kind: 'link', key: 'link:x', attrs: { rel: 'canonical' } }])).toBe(
      '<link rel="canonical">',
    );
    expect(renderHead([{ kind: 'base', key: 'base', attrs: { href: '/' } }])).toBe(
      '<base href="/">',
    );
  });

  test('non-void kinds render open, content, then close', () => {
    expect(renderHead([{ kind: 'title', key: 'title', content: 'Hi' }])).toBe('<title>Hi</title>');
    expect(renderHead([{ kind: 'script', key: 'script:a', content: 'var x=1;' }])).toBe(
      '<script>var x=1;</script>',
    );
    expect(renderHead([{ kind: 'style', key: 'style:a', content: 'a{}' }])).toBe(
      '<style>a{}</style>',
    );
  });

  test('boolean-true attrs render as a bare attribute name', () => {
    const html = renderHead([{ kind: 'script', key: 'script:a', attrs: { defer: true } }]);
    expect(html).toBe('<script defer></script>');
    expect(html).not.toContain('defer="true"');
  });

  test('non-boolean attr values render as name="value"', () => {
    const html = renderHead([{ kind: 'meta', key: 'meta:a', attrs: { name: 'a', content: 'b' } }]);
    expect(html).toBe('<meta name="a" content="b">');
  });

  // One escaper for the package (`html.ts`, core's `escapeHtml`), so this is its set: &, <, >, "
  // and '. It was a private copy here that left `>` alone — harmless in an attribute, but a second
  // escaper is how one of them ends up missing a character that is not harmless.
  test('attribute values are escaped for &, ", \', < and >', () => {
    const html = renderHead([{ kind: 'meta', key: 'meta:a', attrs: { content: `<a> & "b" 'c'` } }]);
    expect(html).toBe('<meta content="&lt;a&gt; &amp; &quot;b&quot; &#39;c&#39;">');
  });

  test('title content is escaped for &, < and >', () => {
    expect(renderHead([{ kind: 'title', key: 'title', content: '<a> & b' }])).toBe(
      '<title>&lt;a&gt; &amp; b</title>',
    );
  });

  // Raw text, NOT HTML text: a character reference is not decoded inside script/style, so
  // `&lt;` there would ship the six characters to the parser and break the code. `<` on its own
  // ends nothing — only `</` + the tag name does — so a comparison operator survives untouched.
  test('script and style content keep every character a comparison needs', () => {
    const scriptHtml = renderHead([
      { kind: 'script', key: 'script:a', content: 'if(1<2){var t=1}' },
    ]);
    expect(scriptHtml).toBe('<script>if(1<2){var t=1}</script>');
    expect(scriptHtml).not.toContain('&lt;');

    const styleHtml = renderHead([{ kind: 'style', key: 'style:a', content: 'a<b & c>d' }]);
    expect(styleHtml).toBe('<style>a<b & c>d</style>');
    expect(styleHtml).not.toContain('&lt;');
  });

  // The pinned assertion this replaces read "script and style content are emitted raw, not
  // escaped" and asserted the ABSENCE of any escaping — it pinned the injection below.
  test('a closing tag inside script/style content cannot end the element', () => {
    const scriptHtml = renderHead([
      { kind: 'script', key: 'script:a', content: 'var t="</script><img src=x onerror=alert(1)>"' },
    ]);
    expect(scriptHtml).toContain('<\\/script>');
    expect(scriptHtml.indexOf('</script>')).toBe(scriptHtml.length - '</script>'.length);

    const styleHtml = renderHead([
      { kind: 'style', key: 'style:a', content: 'a{content:"</style><script>alert(1)</script>"}' },
    ]);
    // An OPENING `<script>` inside a style element is inert — RAWTEXT ends at `</style` and at
    // nothing else — so the invariant is that the element still closes exactly once, at the end.
    expect(styleHtml.indexOf('</style>')).toBe(styleHtml.length - '</style>'.length);
    expect(styleHtml).toContain('<\\/style>');
  });

  // `<!--<script>` puts the tokenizer in script-data-double-escaped, where the element's own
  // closing tag does not close it — the rest of the document becomes script text.
  test('an HTML comment opener inside script content cannot start the escaped state', () => {
    const html = renderHead([{ kind: 'script', key: 'script:a', content: 'var t="<!--<script>"' }]);
    expect(html).not.toContain('<!--');
    expect(html).toContain('<\\!--');
  });
});

// The injection this file exists to refuse: `meta.ld` is built from route data — a title, a
// product name, an author's bio — and `renderTag` is the path every `x dev` and every build takes.
describe('JSON-LD content', () => {
  const ldHead = (node: unknown): string =>
    renderHead(
      headFromMeta({ title: 'T' } as RouteMeta, {
        renderMeta: () => [],
        renderLd: () => JSON.stringify(node),
      }),
    );

  const ldBody = (html: string): string => {
    const match = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
    if (match?.[1] === undefined) return expect.unreachable(`no ld+json script in ${html}`);
    return match[1];
  };

  test('a closing script tag in a JSON-LD string cannot escape the element', () => {
    const name = '</script><img src=x onerror=alert(1)>';
    const html = ldHead({ '@type': 'WebSite', name });
    expect(html).not.toContain('<img');
    expect(html).not.toContain('</script><');
    // Exactly one `</script>` in the document: the one this renderer wrote.
    expect(html.split('</script>').length - 1).toBe(1);
  });

  test('the escaped JSON-LD is still the same JSON', () => {
    const name = '</script> & <!--<script>   done';
    const parsed: unknown = JSON.parse(ldBody(ldHead({ '@type': 'WebSite', name })));
    expect(parsed).toEqual({ '@type': 'WebSite', name });
  });

  test('a charset parameter does not downgrade the JSON escaper to the raw-text one', () => {
    // A real document writes `application/ld+json; charset=utf-8`. That does not end in `json`, so
    // the suffix test alone sent the block built from route data — the path attacker text takes —
    // to `escapeRawTextContent`, which escapes `</` and nothing else. `<`, `>` and `&` survived.
    const html = renderHead([
      {
        kind: 'script',
        key: 'script:ld+json',
        attrs: { type: 'application/ld+json; charset=utf-8' },
        content: JSON.stringify({ '@type': 'WebSite', name: '<a> & </b>' }),
      },
    ]);

    expect(html).toContain('\\u003c');
    expect(html).toContain('\\u0026');
    expect(html).not.toContain('<a>');
    expect(html).not.toContain(' & ');
  });

  test('the JSON escape is \\u-form, never an HTML entity — an entity is not decoded here', () => {
    const html = ldHead({ '@type': 'WebSite', name: '<a> & </b>' });
    expect(html).not.toContain('&lt;');
    expect(html).not.toContain('&amp;');
    expect(ldBody(html)).toContain('\\u003c');
  });

  test('a tag with no content renders empty content, not the string "undefined"', () => {
    expect(renderHead([{ kind: 'title', key: 'title' }])).toBe('<title></title>');
  });
});

describe('themeScript', () => {
  test('defaults to attrs-less script keyed script:theme', () => {
    const tag = themeScript();
    expect(tag.kind).toBe('script');
    expect(tag.key).toBe('script:theme');
    expect(tag.attrs).toBeUndefined();
    expect(typeof tag.content).toBe('string');
  });

  test('the script checks localStorage under the default key and falls back to matchMedia', () => {
    const tag = themeScript();
    expect(tag.content).toContain('localStorage.getItem("ultimate.theme")');
    expect(tag.content).toContain('matchMedia("(prefers-color-scheme: dark)")');
    expect(tag.content).toContain('d.setAttribute("data-theme",t)');
  });

  test('custom attribute/storageKey options appear in the emitted source', () => {
    const tag = themeScript({ attribute: 'data-x-theme', storageKey: 'my-theme' });
    expect(tag.content).toContain('localStorage.getItem("my-theme")');
    expect(tag.content).toContain('d.setAttribute("data-x-theme",t)');
    expect(tag.content).not.toContain('localStorage.getItem("ultimate.theme")');
    expect(tag.content).not.toContain('setAttribute("data-theme"');
  });

  test('throws BudgetExceededError when the script exceeds maxBytes', () => {
    expect(() => themeScript({ maxBytes: 1 })).toThrow(BudgetExceededError);
  });

  test('THEME_SCRIPT_MAX_BYTES is the documented default cap of 512', () => {
    expect(THEME_SCRIPT_MAX_BYTES).toBe(512);
  });

  test('a script within the default cap does not throw', () => {
    expect(() => themeScript()).not.toThrow();
  });

  test("fallback: 'dark' stamps dark when storage holds no choice, and never asks the OS", () => {
    const body = themeScriptBody({ fallback: 'dark' });
    expect(body).toContain('t=s==="light"||s==="dark"?s:"dark"');
    expect(body).not.toContain('matchMedia');
  });

  test("fallback: 'system' is the default and asks the OS", () => {
    expect(themeScriptBody()).toBe(themeScriptBody({ fallback: 'system' }));
    expect(themeScriptBody()).toContain('matchMedia("(prefers-color-scheme: dark)")');
  });

  test('a stored value that is neither light nor dark falls through to the fallback', () => {
    // The script only honours the two schemes the tokens have blocks for; a stale or foreign
    // value must not be stamped onto the document.
    const body = themeScriptBody({ fallback: 'light' });
    expect(body).toContain('s==="light"||s==="dark"?s:"light"');
  });

  test('the fallback itself is stamped beside the theme, so the client can tell an app default from the OS', () => {
    // `@ultimat3/ui`'s `clearTheme` / `watchOsTheme` read it: with `defaultMode: 'dark'` an OS flip
    // or a "system" pick must not override the app's own opinion.
    for (const fallback of ['light', 'dark', 'system'] as const) {
      expect(themeScriptBody({ fallback })).toContain(
        `setAttribute("data-theme-default",${JSON.stringify(fallback)})`,
      );
    }
    expect(themeScriptBody({ attribute: 'data-scheme', fallback: 'dark' })).toContain(
      'setAttribute("data-scheme-default","dark")',
    );
  });

  test('the tag carries exactly the body, so one hash admits it', () => {
    expect(themeScript({ fallback: 'dark' }).content).toBe(themeScriptBody({ fallback: 'dark' }));
  });

  test('every fallback stays under the 512-byte cap', () => {
    for (const fallback of ['light', 'dark', 'system'] as const) {
      expect(
        new TextEncoder().encode(themeScriptBody({ fallback })).byteLength,
      ).toBeLessThanOrEqual(THEME_SCRIPT_MAX_BYTES);
    }
  });
});

describe('themeScript — the reader’s motion pause, before first paint', () => {
  /** Run the body against a document and a storage that answer only what they were given. */
  const run = (stored: Record<string, string>, throwing = false): Map<string, string> => {
    const attrs = new Map<string, string>();
    const document = {
      documentElement: { setAttribute: (k: string, v: string) => attrs.set(k, v) },
    };
    const localStorage = {
      getItem: (key: string) => {
        // What a browser with storage blocked throws: a DOMException, never a plain Error.
        if (throwing) throw new DOMException('storage refused', 'SecurityError');
        return stored[key] ?? null;
      },
    };
    const matchMedia = () => ({ matches: false });
    new Function('document', 'localStorage', 'matchMedia', themeScriptBody())(
      document,
      localStorage,
      matchMedia,
    );
    return attrs;
  };

  test('a stored pause stamps html[data-motion="paused"], under the key MotionToggle writes', () => {
    expect(MOTION_STORAGE_KEY).toBe('ultimate.motion');
    expect(run({ [MOTION_STORAGE_KEY]: 'paused' }).get('data-motion')).toBe('paused');
  });

  test('no stored pause, or any other value, stamps nothing', () => {
    expect(run({}).has('data-motion')).toBe(false);
    expect(run({ [MOTION_STORAGE_KEY]: 'yes' }).has('data-motion')).toBe(false);
  });

  test('a storage that throws still leaves the theme default and stamps no pause', () => {
    const attrs = run({}, true);
    expect(attrs.get('data-theme-default')).toBe('system');
    expect(attrs.has('data-motion')).toBe(false);
  });
});

describe('documentBaseline', () => {
  // Every deployed Ultimate app rendered zoomed-out on a phone because of the missing one.
  test('every document carries charset, viewport and color-scheme', () => {
    const keys = documentBaseline().map((tag) => tag.key);
    expect(keys).toEqual(['meta:charset', 'meta:viewport', 'meta:color-scheme']);
  });

  test('they arrive through headFromMeta, ahead of the seo tags', () => {
    const html = renderHead(headFromMeta({ title: 'T' } as never, { renderMeta: () => [] }));
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
  });

  // Baseline, not a lock: an app that wants `maximum-scale` or a fixed width must be able to say
  // so, and merge order is what makes "first, but overridable" one rule instead of two.
  test('an explicit override wins without changing the other route metadata', () => {
    const html = renderHead(
      headFromMeta(
        { title: 'T', viewport: 'cover', colorScheme: 'dark' },
        { renderMeta: () => [] },
        [{ kind: 'meta', key: 'meta:viewport', attrs: { name: 'viewport', content: 'width=420' } }],
      ),
    );
    expect(html).toBe(
      '<meta charset="utf-8"><meta name="viewport" content="width=420">' +
        '<meta name="color-scheme" content="dark">',
    );
  });
});

/**
 * `themeScript`'s two options are pasted between quotes inside a `<script>` body. Author-supplied
 * today, and that is exactly the status `emitIslandAttributes`'s five values had before the sweep:
 * one `"` ends the JS string and the rest of the option is code the page runs.
 */
describe('themeScript encodes its options as JS string literals', () => {
  test('a quote in the storage key cannot close the string it sits in', () => {
    const tag = themeScript({ storageKey: 'x");alert(1);//' });
    expect(tag.content).not.toContain('localStorage.getItem("x");alert(1);//")');
    expect(tag.content).toContain(String.raw`localStorage.getItem("x\");alert(1);//")`);
  });

  test('a quote in the attribute cannot either', () => {
    const tag = themeScript({ attribute: 'data-theme");alert(1);//' });
    expect(tag.content).not.toContain('setAttribute("data-theme");alert(1);//"');
    expect(tag.content).toContain(String.raw`setAttribute("data-theme\");alert(1);//"`);
  });

  test('the ordinary options are unchanged, so the encoder did not rewrite them', () => {
    const tag = themeScript({ attribute: 'data-x-theme', storageKey: 'my-theme' });
    expect(tag.content).toContain('localStorage.getItem("my-theme")');
    expect(tag.content).toContain('d.setAttribute("data-x-theme",t)');
  });
});

/**
 * `bytes > NaN` is false for every byte count, so a `maxBytes` that arrived non-finite does not
 * cap a smaller script — it removes the cap. The only script a 0kb `site/` route may ship is the
 * one this budget exists to bound.
 */
describe('the theme script budget refuses a bound it cannot enforce', () => {
  test('a NaN maxBytes is refused rather than passing every script through', () => {
    expect(() => themeScript({ maxBytes: Number.NaN })).toThrow(/maxBytes/);
  });

  test('an Infinity maxBytes is refused too — a budget of everything is not a budget', () => {
    expect(() => themeScript({ maxBytes: Number.POSITIVE_INFINITY })).toThrow(/maxBytes/);
  });

  test('the shipped default still admits the script it was measured against', () => {
    expect(themeScript({ maxBytes: THEME_SCRIPT_MAX_BYTES }).kind).toBe('script');
  });
});
