// A route the build could not weigh because the MEASUREMENT ACTOR was refused: the finding names
// the actor, the refusal and `defineMeasurementActor()` — the one edit that closes it (#675). Every
// other render failure keeps the generic instruction, with the refusal's code in the cause.

import { afterEach, describe, expect, test } from 'bun:test';
import type { RouteFact } from '@ultimat3/manifest';
import { buildManifest } from '@ultimat3/manifest';
import { clearRoutes, defineRoute, registerRoute, routeEntries } from '@ultimat3/render';
import { checkBudgets } from './budgets';
import { unweighedBudgetWarnings } from './budgets-unmeasured';
import { measurePaths } from './measure-paths';
import type { UnmeasuredRoute } from './static-report';

const manifest = buildManifest({
  app: { name: 'fixture', version: '1.0.0' },
  routes: [{ url: '/console', render: 'ssr', budget: { js: '60kb' } } satisfies RouteFact],
});

const ACTOR = 'service:x-build-measure (roles: none)';

const refused = (code: string, cause: string): UnmeasuredRoute => ({
  path: '/console',
  reason: `${code}: ${cause}`,
  code,
  cause,
  fix: 'a fix written for a request, not for a build',
  actor: ACTOR,
});

/** The file `/console` is declared by in this fixture — the locator an agent opens. */
const CONSOLE_FILE = 'apps/web/app/console/page.tsx';

const only = (entry: UnmeasuredRoute) => {
  const findings = checkBudgets(manifest, { routes: [] }, [entry], (url) =>
    url === '/console' ? CONSOLE_FILE : undefined,
  );
  expect(findings).toHaveLength(1);
  return findings[0];
};

describe('unit · a route the measurement actor could not render', () => {
  for (const code of ['X_FORBIDDEN', 'X_UNAUTHENTICATED', 'X_TENANCY_ACTOR_ORG_REQUIRED']) {
    test(`${code} names the actor, the refusal and defineMeasurementActor()`, () => {
      const finding = only(refused(code, 'the policy said no'));
      expect(finding?.code).toBe('X_BUDGET_UNMEASURED');
      expect(finding?.cause).toContain(ACTOR);
      expect(finding?.cause).toContain(code);
      expect(finding?.cause).toContain('the policy said no');
      expect(finding?.fix).toContain('app.config.ts');
      expect(finding?.fix).toContain('defineMeasurementActor(() => userActor({');
      expect(finding?.fix).toContain("orgId: '<");
      expect(finding?.fix).toContain("roles: ['<");
      // `at` is the file to open, never the route URL — and the route is not lost for that.
      expect(finding?.at).toBe(CONSOLE_FILE);
      expect(finding?.meta?.['route']).toBe('/console');
    });
  }

  // Not every refusal is the actor's: a database the build never had is a fact about the build,
  // and an actor edit would not move it. The code still reaches the cause — the reason was only
  // in the report, one command away.
  test('a refusal that is not the actor’s keeps the report instruction, with its code in the cause', () => {
    const finding = only(refused('X_DB_UNAVAILABLE', 'no database'));
    expect(finding?.code).toBe('X_BUDGET_UNMEASURED');
    expect(finding?.cause).toContain('X_DB_UNAVAILABLE: no database');
    expect(finding?.fix).not.toContain('defineMeasurementActor');
    expect(finding?.fix).toContain('x build --target static --json');
  });

  test('a report written before the actor was recorded still names the declaration to edit', () => {
    const { actor: _actor, ...older } = refused('X_FORBIDDEN', 'no');
    const finding = only(older);
    expect(finding?.cause).toContain('the measurement actor');
    expect(finding?.fix).toContain('defineMeasurementActor');
  });
});

describe('unit · a budget on a [param] page no build can weigh', () => {
  afterEach(() => clearRoutes());

  const page = async (file: string, budget: { js: string; params?: Record<string, string> }) => {
    registerRoute({
      file,
      config: defineRoute({
        render: 'ssr',
        hydrate: 'visible',
        offline: 'runtime',
        budget,
        meta: () => ({ title: 'Post', description: 'x'.repeat(60) }),
      }),
    });
    const entry = routeEntries().find((one) => one.file === file);
    if (entry === undefined) return expect.unreachable(`${file} did not register`);
    const plan = await measurePaths(entry);
    return {
      fact: { url: entry.path, render: 'ssr', budget: { js: budget.js } } satisfies RouteFact,
      unmeasured: 'unmeasured' in plan ? [plan.unmeasured] : [],
    };
  };
  const fileOf = (url: string): string | undefined =>
    routeEntries().find((entry) => entry.path === url)?.file;

  test('one warning a page, so the step counts them, each with the edit that weighs it', async () => {
    const post = await page('apps/web/app/posts/[id]/page.tsx', { js: '59000kb' });
    const seat = await page('apps/web/app/rooms/[room]/[seat-no]/page.tsx', { js: '60kb' });
    const warnings = unweighedBudgetWarnings(
      [...post.unmeasured, ...seat.unmeasured],
      [post.fact, seat.fact],
      fileOf,
    );
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toStartWith(
      'X_BUDGET_PARAMS_UNDECLARED apps/web/app/posts/[id]/page.tsx: ',
    );
    expect(warnings[0]).toContain('/posts/:id declares a 59000kb JS budget');
    expect(warnings[0]).toContain(
      "budget: { js: '59000kb', params: { id: '<a real id>' } }   # in apps/web/app/posts/[id]/page.tsx",
    );
    // A kebab-named segment is a quoted key, or the paste does not parse.
    expect(warnings[1]).toContain(
      "params: { room: '<a real room>', 'seat-no': '<a real seat-no>' }",
    );
  });

  test('a page that gives the build a value is weighed, and warns of nothing', async () => {
    const post = await page('apps/web/app/posts/[id]/page.tsx', {
      js: '60kb',
      params: { id: 'p1' },
    });
    expect(post.unmeasured).toEqual([]);
    expect(unweighedBudgetWarnings(post.unmeasured, [post.fact], fileOf)).toEqual([]);
  });

  // The two halves of one list: a route that was refused is `checkBudgets`' finding, never both.
  test('a route the build could not weigh for another reason stays a finding alone', () => {
    const entry = refused('X_FORBIDDEN', 'no');
    expect(unweighedBudgetWarnings([entry], manifest.routes, () => CONSOLE_FILE)).toEqual([]);
    expect(only(entry)?.code).toBe('X_BUDGET_UNMEASURED');
  });

  test('a page with no JS budget declares nothing to weigh, and a file nobody can name is left out', async () => {
    const post = await page('apps/web/app/posts/[id]/page.tsx', { js: '60kb' });
    const bare: RouteFact = { url: '/posts/:id', render: 'ssr' };
    expect(unweighedBudgetWarnings(post.unmeasured, [bare], fileOf)).toEqual([]);
    const [warning] = unweighedBudgetWarnings(post.unmeasured, [post.fact], () => undefined);
    expect(warning).toStartWith('X_BUDGET_PARAMS_UNDECLARED /posts/:id declares');
    expect(warning).not.toContain('undefined');
  });
});
