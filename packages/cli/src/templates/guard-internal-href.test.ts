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
        "  { href: '/posts/' + id },",
        `  { href: \`/posts/\${id}\` },`,
        '];',
        '',
      ].join('\n'),
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual([`${PAGE}:2`, `${PAGE}:3`]);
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
});
