// The test `x new` writes beside the `internal-href` guard: the rule's own cases, run in the app.
// Split from `guard-internal-href.ts` at the file target; the code is handed in.

export const internalHrefTest = (
  code: string,
): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { answers, deadLinks, internalPath, registryOf } from './internal-href';

const REGISTRY = {
  routes: ['/', '/home', '/projects/:slug'],
  locales: ['en', 'es'],
  mounts: ['/v1'],
};
const page = (source: string) => [{ path: 'apps/web/app/x/page.tsx', source }];

unitTest('a literal link no route answers is refused, at its line, in every spelling', () => {
  const [finding] = deadLinks(page('const a = 1;\\nconst v = <a href="/projetcs">x</a>;'), REGISTRY);
  expect(finding?.code).toBe('${code}');
  expect(finding?.at).toBe('apps/web/app/x/page.tsx:2');
  expect(finding?.cause).toContain('"/projetcs"');
  const spellings = [
    "<a href={'/settings'}>x</a>",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: JSX source text, never evaluated here
    '<a href={\`/projects/\${slug}/members\`}>x</a>',
    "const links = [{ href: '/billing', label }];",
    '<a href="/es/settings">x</a>',
  ];
  for (const source of spellings) {
    expect({ source, dead: deadLinks(page(source), REGISTRY).length }).toEqual({ source, dead: 1 });
  }
});

unitTest('a link a route or the server answers passes, whatever its spelling', () => {
  const good = [
    '<a href="/home">x</a>',
    '<a href="/es/home?tab=a#top">x</a>',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: JSX source text, never evaluated here
    '<a href={\`/projects/\${slug}\`}>x</a>',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: JSX source text, never evaluated here
    '<a href={\`/projects/\${project()?.slug}?tab=a\`}>x</a>',
    "const links = [{ href: '/projects/acme', label }];",
    '<a href="https://example.com/x">x</a>',
    '<a href="#main">x</a>',
    '<a href="/_x/routes">x</a>',
    '<a href="/api/health">x</a>',
    '<a href="/v1/posts">x</a>',
    '<a href="/robots.txt">x</a>',
    '<a href={props.href}>x</a>',
    '// <a href="/gone">a comment</a>',
  ];
  for (const source of good) {
    expect({ source, dead: deadLinks(page(source), REGISTRY) }).toEqual({ source, dead: [] });
  }
});

unitTest('a value may hold a slash, so only the text around it is judged', () => {
  const bank = (path: string) => answers('/banks/:country/:slug', path);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: JSX source text, never evaluated here
  expect(bank('/banks/\${…}')).toBe(true);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: JSX source text, never evaluated here
  expect(bank('/bankz/\${…}')).toBe(false);
  expect(bank('/banks/fr')).toBe(false);
});

unitTest('the helpers: locale prefix, patterns, the manifest read', () => {
  expect(internalPath('/es', ['es'])).toBe('/');
  expect(internalPath('//cdn.example.com/x', [])).toBeUndefined();
  expect(answers('/projects/:slug', '/projects/acme/members')).toBe(false);
  expect(
    registryOf('{"routes":[{"url":"/a"}],"locales":["en"],"mounts":[{"prefix":"/v1"}]}'),
  ).toEqual({ routes: ['/a'], locales: ['en'], mounts: ['/v1'] });
  expect(registryOf('not json')).toBeUndefined();
});
`;
