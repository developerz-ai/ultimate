// `budget.query`: what every weighing of a route asks with (#1870). Registration holds it to a query
// the route's `load` is really given, and the descriptor reports the values it checked.

import { afterEach, describe, expect, test } from 'bun:test';
import { RouteModeInvalidError } from './errors';
import { clearRoutes, describePages, registerRoute, routeEntries } from './registry';
import { defineRoute, type RouteConfig } from './route';

afterEach(() => clearRoutes());

const INDEX = 'apps/web/app/posts/page.tsx';
const POST = 'apps/web/app/posts/[slug]/page.tsx';
const BLOG = 'apps/web/site/blog/[slug]/page.tsx';

const register = (file: string, budget: unknown, extra: Partial<RouteConfig> = {}): unknown => {
  clearRoutes();
  const config = defineRoute({
    render: 'ssr',
    offline: 'network-only',
    hydrate: 'never',
    budget: budget as { js: string },
    meta: () => ({ title: 'Posts', description: 'every post' }),
    ...extra,
  });
  try {
    registerRoute({ file, config });
  } catch (error) {
    return error;
  }
  return undefined;
};

const isr = (query: readonly string[]): Partial<RouteConfig> => ({
  render: 'isr',
  offline: 'runtime',
  revalidate: { ttl: '5m', query },
  prerender: () => [{ slug: 'a' }],
});

const said = (thrown: unknown): { readonly cause: string; readonly fix: string } => {
  expect(thrown).toBeInstanceOf(RouteModeInvalidError);
  const { cause, fix } = thrown as RouteModeInvalidError;
  return { cause, fix };
};

describe('unit · budget.query', () => {
  test('alone, beside params, and beside an isr route`s own list, it registers frozen', () => {
    const query: Record<string, string> = { edit: '1' };
    expect(register(INDEX, { js: '10kb', query })).toBeUndefined();
    query['edit'] = '2';
    expect(describePages()[0]?.budgetQuery).toEqual({ edit: '1' });
    expect(Object.isFrozen(routeEntries()[0]?.config.budget.query)).toBe(true);
    expect(register(POST, { js: '10kb', params: { slug: 'x' }, query })).toBeUndefined();
    expect(describePages()[0]).toMatchObject({
      budgetParams: { slug: 'x' },
      budgetQuery: { edit: '2' },
    });
    expect(register(BLOG, { js: '10kb', query }, isr(['edit']))).toBeUndefined();
    register(INDEX, { js: '10kb' });
    expect(describePages()[0]).not.toHaveProperty('budgetQuery');
  });

  test.each([
    ['no parameter', {}],
    ['a non-string value', { edit: 1 }],
    ['an array', ['edit']],
    ['a string', 'edit=1'],
  ])('%s is refused with the shape to write', (_label, query) => {
    const { fix } = said(register(INDEX, { js: '10kb', query }));
    expect(fix).toStartWith("budget: { js: '10kb', query: { <name>: '<value>' } }");
  });

  test('a query the page is never given is refused: a static file, an isr key not listed', () => {
    const file = 'apps/web/site/about/page.tsx';
    const query = { edit: '1' };
    const fixed = said(
      register(file, { js: '10kb', query }, { render: 'static', offline: 'precache' }),
    );
    expect(fixed.cause).toContain("budget.query with render: 'static'");
    expect(fixed.fix).toStartWith("budget: { js: '10kb' }");
    const unlisted = said(register(BLOG, { js: '10kb', query }, isr(['page'])));
    expect(unlisted.cause).toContain('budget.query edit, which revalidate.query does not list');
    expect(unlisted.fix).toStartWith("revalidate: { query: ['page', 'edit'] }");
  });
});
