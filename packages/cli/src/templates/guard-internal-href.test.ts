// The `internal-href` guard as `x new` emits it, run through the gate's own seam: a literal link no
// route in `x.manifest.json` answers is reported at its line, REPORT ONLY; a registered route, a
// locale-prefixed one, an API mount and an app with no manifest are not.

import { describe, expect, test } from 'bun:test';
import { shippedGuardReport } from './shipped-guard-fixture';

const MANIFEST = JSON.stringify({
  routes: [{ url: '/' }, { url: '/posts/:id' }],
  locales: ['en', 'es'],
  mounts: [{ prefix: '/v1' }],
});
const PAGE = 'apps/web/site/home/page.tsx';

describe('unit · shipped guard · internal-href', () => {
  test('a link no route answers is X_INTERNAL_HREF at its line, a warning', async () => {
    const report = await shippedGuardReport('internal-href', {
      'x.manifest.json': MANIFEST,
      [PAGE]: 'export const Page = () => (\n  <a href="/postz/1">x</a>\n);\n',
    });
    expect(report.findings).toEqual([]);
    expect(report.warnings.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_INTERNAL_HREF', `${PAGE}:2`],
    ]);
  });

  // A static route holds every literal of the link, in its order and none over another. `*`: a value.
  test.each([
    ['/a*b*c', '/axxc', 1],
    ['/a*b*c', '/axbyc', 0],
    ['/a*bb*bc', '/axbbc', 1],
    ['/a*b*c*d', '/axcybd', 1],
    ['/a*b*c', '/:page', 0],
    ['/a*b*c', '/ax/yc', 0],
  ])('a segment of several values: %s beside %s warns %i time(s)', async (link, url, warned) => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the source the guard reads.
    const href = link.replaceAll('*', '${value}');
    const report = await shippedGuardReport('internal-href', {
      'x.manifest.json': JSON.stringify({ routes: [{ url }], locales: [], mounts: [] }),
      [PAGE]: `export const Page = () => <a href={\`${href}\`}>x</a>;\n`,
    });
    expect(report.warnings.map((finding) => finding.code)).toEqual(
      Array.from({ length: warned }, () => 'X_INTERNAL_HREF'),
    );
  });

  test('a registered route, a locale prefix, a mount, a file and a framework path are silent', async () => {
    const report = await shippedGuardReport('internal-href', {
      'x.manifest.json': MANIFEST,
      [PAGE]: [
        'export const Page = () => (',
        '  <nav>',
        '    <a href="/">x</a>',
        '    <a href="/es/posts/7?tab=a">x</a>',
        '    <a href="/v1/posts">x</a>',
        '    <a href="/robots.txt">x</a>',
        '    <a href="/_x/routes">x</a>',
        '    <a href="/api/health">x</a>',
        '  </nav>',
        ');',
        '',
      ].join('\n'),
    });
    expect([...report.findings, ...report.warnings]).toEqual([]);
  });

  test('a catch-all route answers its prefix and any depth below it, never a sibling', async () => {
    const report = await shippedGuardReport('internal-href', {
      'x.manifest.json': JSON.stringify({ routes: [{ url: '/docs/*path' }] }),
      [PAGE]: [
        'export const Page = () => (',
        '  <nav>',
        '    <a href="/docs">x</a>',
        '    <a href="/docs/a">x</a>',
        '    <a href="/docs/a/b/c">x</a>',
        '    <a href="/doc/a">x</a>',
        '  </nav>',
        ');',
        '',
      ].join('\n'),
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual([`${PAGE}:6`]);
  });

  test('an app with no x.manifest.json has nothing to judge against', async () => {
    const report = await shippedGuardReport('internal-href', { [PAGE]: '<a href="/gone">x</a>\n' });
    expect([...report.findings, ...report.warnings]).toEqual([]);
  });

  test('an interpolated segment keeps its literal text; a computed object href is no literal', async () => {
    const report = await shippedGuardReport('internal-href', {
      'x.manifest.json': JSON.stringify({ routes: [{ url: '/home' }, { url: '/posts/:id' }] }),
      [PAGE]: [
        'export const links = (slug: string, id: string) => [',
        `  { href: \`/projetcs-\${slug}\` },`,
        `  { href: \`/home-\${slug}\` },`,
        `  { href: \`/h\${slug}e\` },`,
        `  { href: \`/ho\${slug}ome\` },`,
        "  { href: '/posts/' + id },",
        `  { href: \`/posts/\${id}\` },`,
        '];',
        '',
      ].join('\n'),
    });
    // Line 5 needs two letters o: its halves never overlap in the one of `/home`.
    expect(report.warnings.map((finding) => finding.at)).toEqual([
      `${PAGE}:2`,
      `${PAGE}:3`,
      `${PAGE}:5`,
    ]);
  });

  // `?.`, a nested template's `/` and an object's `}` are code: cut at the `?`, the link was judged
  // as `/posts/${post()` and reported dead beside the route that answers it.
  test('an interpolation is one opaque part, whatever its code holds; the query after it is cut', async () => {
    const report = await shippedGuardReport('internal-href', {
      'x.manifest.json': JSON.stringify({ routes: [{ url: '/' }, { url: '/posts/:id/edit' }] }),
      [PAGE]: [
        'export const Page = () => (',
        '  <nav>',
        `    <a href={\`/posts/\${post()?.id}/edit\`}>x</a>`,
        `    <a href={\`/posts/\${post()?.id}/edit?tab=\${tab ?? 1}#top\`}>x</a>`,
        `    <a href={\`/posts/\${ids[total / 2]}/edit\`}>x</a>`,
        `    <a href={\`/posts/\${pick({ of: posts }).id}/edit\`}>x</a>`,
        `    <a href={\`/posts/\${post()?.id}/edti\`}>x</a>`,
        '  </nav>',
        ');',
        `export const cut = { href: \`/posts/\${post(\` };`,
        '',
      ].join('\n'),
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual([`${PAGE}:7`, `${PAGE}:10`]);
    expect(report.warnings[0]?.cause).toContain(`answers /posts/\${…}/edti`);
  });

  // #1868: `row.key` is `fr/bnp`, so `/banks/${row.key}` is the two-segment page. Only the text
  // around a value is known: how many segments the value fills is not.
  test('a value may hold a slash: its link is dead only when no number of segments would answer', async () => {
    const report = await shippedGuardReport('internal-href', {
      'x.manifest.json': JSON.stringify({
        routes: [
          { url: '/' },
          { url: '/banks/:country/:slug' },
          { url: '/banks/:country/:slug/edit' },
          { url: '/reports/monthly/:id' },
        ],
      }),
      [PAGE]: [
        'export const links = (row: Row, id: string) => [',
        `  { href: \`/banks/\${row.key}\` },`,
        `  { href: \`/banks/\${row.key}/edit\` },`,
        `  { href: \`/banks/\${row.key}?tab=fees\` },`,
        `  { href: \`/reports/\${row.period}/\${id}\` },`,
        `  { href: \`/\${row.path}\` },`,
        '  // Dead whatever the value holds: nothing under it, or nothing ending so.',
        `  { href: \`/bankz/\${row.key}\` },`,
        `  { href: \`/banks/\${row.key}/edit/history\` },`,
        `  { href: \`/reports/yearly/\${id}\` },`,
        "  { href: '/banks/fr' },",
        '];',
        '',
      ].join('\n'),
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual([
      `${PAGE}:8`,
      `${PAGE}:9`,
      `${PAGE}:10`,
      `${PAGE}:11`,
    ]);
  });

  test('a value where the locale goes is the prefix; a string added to is no whole link', async () => {
    const report = await shippedGuardReport('internal-href', {
      'x.manifest.json': JSON.stringify({
        routes: [{ url: '/about' }],
        locales: ['en', 'es'],
      }),
      [PAGE]: [
        'export const links = (locale: string, id: string) => [',
        `  { href: \`/\${locale}/about\` },`,
        `  { href: \`/\${locale}/abuot\` },`,
        '];',
        "const href = '/posts/' + id;",
        "location.href = '/gone';",
        '',
      ].join('\n'),
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual([`${PAGE}:3`, `${PAGE}:6`]);
  });

  // #1775: one shipped scanner that never ended hung the whole gate.
  test('a large page, no quote or brace of it closed, is read in one pass', async () => {
    const report = await shippedGuardReport('internal-href', {
      'x.manifest.json': MANIFEST,
      [PAGE]: 'href={`/a'.repeat(20_000),
      'apps/web/site/quotes/page.tsx': 'href="/a \n'.repeat(20_000),
      'apps/web/site/values/page.tsx': `const x = { href: \`${'/${a'.repeat(20_000)}\` };`,
      'apps/web/site/links/page.tsx': '<a href="/gone">x</a>\n'.repeat(20_000),
    });
    expect(report.warnings.length).toBeGreaterThanOrEqual(20_000);
  }, 10_000);
});
