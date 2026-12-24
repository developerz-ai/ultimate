// A page that did not load answers why, at its own URL, from the finding the terminal prints.

import { describe, expect, test } from 'bun:test';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { failedPageRoutes } from './dev-overlay';
import type { Finding } from './output';

const broken = (over: Partial<Finding> = {}): Finding => ({
  code: 'X_APP_MODULE_LOAD_FAILED',
  cause: 'apps/web/site/pricing/page.tsx:5:13 does not parse: Unexpected ;',
  fix: 'edit apps/web/site/pricing/page.tsx:5 — the parser stopped at column 13',
  at: 'apps/web/site/pricing/page.tsx:5:13',
  frame: ['> 5 |   const x = <;', '    |             ^'],
  ...over,
});

const paths = (...findings: Finding[]) => failedPageRoutes(findings).map((route) => route.path);

/** `httpServer` over the routes, as `x dev` runs it: `dev: true`, asked from this machine. */
async function ask(findings: readonly Finding[], url: string, accept: string): Promise<Response> {
  const server = httpServer({
    routes: failedPageRoutes(findings),
    config: defineHttpConfig({ dev: true, port: 0, rateLimit: { scope: 'process' } }),
  });
  return server.fetch(new Request(`http://localhost${url}`, { headers: { accept } }));
}

describe('which pages answer', () => {
  test('the page the finding is about, at the URL its directory names', () => {
    expect(paths(broken())).toEqual(['/pricing']);
    expect(paths(broken({ at: 'apps/web/app/posts/[id]/page.tsx' }))).toEqual(['/posts/:id']);
    expect(paths(broken({ at: 'apps/web/site/page.tsx:1:1' }))).toEqual(['/']);
  });

  test('every page a broken module took down, not the module', () => {
    const at = 'apps/web/shared/price.ts:2:8';
    expect(
      paths(
        broken({ at, meta: { module: 'apps/web/site/a/page.tsx' } }),
        broken({ at, meta: { module: 'apps/web/site/b/page.tsx' } }),
        broken({ at }),
      ),
    ).toEqual(['/a', '/b']);
  });

  test('two findings of one page are one route', () => {
    expect(paths(broken(), broken({ cause: 'and another' }))).toEqual(['/pricing']);
  });

  test.each([
    ['apps/web/api/index.ts:3:1'],
    ['apps/web/app/posts/service.ts:3:1'],
    ['apps/web/site/pricing.tsx'],
    ['packages/i18n/src/index.ts:1:1'],
    ['posts'],
  ])('a module with no URL mounts nothing: %s', (at) => {
    expect(paths(broken({ at }))).toEqual([]);
  });
});

describe('what the page answers', () => {
  test('a browser: the overlay, with the place, the line and the caret, escaped', async () => {
    const response = await ask([broken()], '/pricing', 'text/html');
    expect(response.status).toBe(500);
    const page = await response.text();
    expect(page).toContain('<h1>X_APP_MODULE_LOAD_FAILED');
    expect(page).toContain('apps/web/site/pricing/page.tsx:5:13 does not parse: Unexpected ;');
    expect(page).toContain(
      '&gt; 5 |   const x = &lt;;\n    |             ^\n    at apps/web/site/pricing/page.tsx:5:13',
    );
    expect(page).not.toContain('Page not found');
  });

  test('an agent: the same finding as a problem document', async () => {
    const response = await ask([broken()], '/pricing', 'application/json');
    expect(response.status).toBe(500);
    const { code, cause, fix } = (await response.json()) as Record<string, unknown>;
    expect({ code, cause, fix }).toEqual({
      code: broken().code,
      cause: broken().cause,
      fix: broken().fix,
    });
  });
});
