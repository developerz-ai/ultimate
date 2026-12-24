// Where each key of a route's declaration was written. A page built by the app's own function over
// `defineRoute` reads alone only if the table can name the file behind every value it does not
// state — above all its guard.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove, and these fixtures are written synchronously.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { dirname, join } from 'node:path';
import { routeKeyOrigins } from './route-source';

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const PAGE = 'apps/web/app/members/page.tsx';

/** The origins of `page`'s `config`, in an app holding `files` beside it. */
const originsOf = async (page: string, files: Readonly<Record<string, string>> = {}) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'x-route-source-')));
  roots.push(root);
  for (const [file, source] of Object.entries({ ...files, [PAGE]: page })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source);
  }
  const origins = await routeKeyOrigins(root, [PAGE]);
  return origins.get(PAGE);
};

const WRAPPER = 'apps/web/app/member-route.ts';
const wrapper = `import { defineRoute } from '@ultimat3/render';

const defaults = {
  offline: 'runtime',
  hydrate: 'idle',
} as const;

export const memberRoute = <T>(route: Input<T>) =>
  defineRoute<T>({
    ...defaults,
    ...route,
    render: 'ssr',
    policy: { permission: 'org:read' },
  });
`;
const memberPage = (body: string): string =>
  `import { memberRoute } from '../member-route';\nexport const config = memberRoute({\n${body}\n});\nexport const Page = () => <p>hi</p>;\n`;

describe('unit · the file behind each key of a route', () => {
  test('a plain defineRoute: every key is the page, and a key nobody wrote is absent', async () => {
    const origins = await originsOf(
      `import { defineRoute } from '@ultimat3/render';\nexport const config = defineRoute({\n  render: 'ssr',\n  offline: 'runtime',\n  meta: () => ({ title: 'x' }),\n});\n`,
    );
    expect(origins?.keyAt('render')).toBe(`${PAGE}:3`);
    expect(origins?.keyAt('meta')).toBe(`${PAGE}:5`);
    expect(origins?.keyAt('hydrate')).toBeUndefined();
  });

  test('a wrapper: a default from its constant, a fixed key from its call, the rest from the page', async () => {
    const origins = await originsOf(memberPage(`  meta: () => ({ title: 'x' }),`), {
      [WRAPPER]: wrapper,
    });
    expect(origins?.keyAt('meta')).toBe(`${PAGE}:3`);
    expect(origins?.keyAt('offline')).toBe(`${WRAPPER}:4`);
    expect(origins?.keyAt('hydrate')).toBe(`${WRAPPER}:5`);
    expect(origins?.keyAt('render')).toBe(`${WRAPPER}:12`);
    expect(origins?.keyAt('policy')).toBe(`${WRAPPER}:13`);
  });

  test('a page restates a default; a key the wrapper writes AFTER the page stays the wrapper’s', async () => {
    const origins = await originsOf(
      memberPage(
        `  offline: 'network-only',\n  policy: { permission: 'public:read' },\n  meta: () => ({ title: 'x' }),`,
      ),
      { [WRAPPER]: wrapper },
    );
    expect(origins?.keyAt('offline')).toBe(`${PAGE}:3`);
    expect(origins?.keyAt('policy')).toBe(`${WRAPPER}:13`);
  });

  test('a constant spread into defineRoute, exported through a barrel under another name', async () => {
    const origins = await originsOf(
      `import { defineRoute } from '@ultimat3/render';\nimport { secret } from '../../shared';\nexport const config = defineRoute({ ...secret, render: 'ssr' });\n`,
      {
        'apps/web/shared/index.ts': `export { privatePage as secret } from './private-page';\n`,
        'apps/web/shared/private-page.ts': `export const privatePage = {\n  render: 'stream',\n  cache: 'no-store',\n};\n`,
      },
    );
    expect(origins?.keyAt('cache')).toBe('apps/web/shared/private-page.ts:3');
    expect(origins?.keyAt('render')).toBe(`${PAGE}:3`);
  });

  test('a function body, a renamed import and a parameter taken apart', async () => {
    const origins = await originsOf(
      `import { gated as page } from '../gated';\nexport const config = page({\n  permission: 'org:read',\n  offline: 'runtime',\n});\n`,
      {
        'apps/web/app/gated.ts': `import { defineRoute } from '@ultimat3/render';\nexport function gated({ permission, ...route }: Input) {\n  const policy = { permission };\n  return defineRoute({ render: 'ssr', policy, ...route });\n}\n`,
      },
    );
    expect(origins?.keyAt('policy')).toBe('apps/web/app/gated.ts:4');
    expect(origins?.keyAt('offline')).toBe(`${PAGE}:4`);
    expect(origins?.keyAt('permission')).toBeUndefined();
  });

  test('a wrapper over a wrapper names the one that wrote the key', async () => {
    const origins = await originsOf(
      `import { ownerRoute } from '../owner-route';\nexport const config = ownerRoute({ meta: () => ({ title: 'x' }) });\n`,
      {
        [WRAPPER]: wrapper,
        'apps/web/app/owner-route.ts': `import { memberRoute } from './member-route';\nexport const ownerRoute = (route: Input) =>\n  memberRoute({ navigation: 'document', ...route });\n`,
      },
    );
    expect(origins?.keyAt('navigation')).toBe('apps/web/app/owner-route.ts:3');
    expect(origins?.keyAt('policy')).toBe(`${WRAPPER}:13`);
  });

  // What the source cannot answer is attributed to the call that hid it, never to the page.
  test('a package’s function is named for every key the page does not write', async () => {
    const origins = await originsOf(
      `import { claimAdminRoute } from '@ultimat3/admin';\nexport const config = claimAdminRoute(admin, '/admin', {\n  hydrate: 'visible',\n});\n`,
    );
    expect(origins?.keyAt('hydrate')).toBe(`${PAGE}:3`);
    expect(origins?.keyAt('policy')).toBe('claimAdminRoute() from @ultimat3/admin');
  });

  test('a package behind a barrel’s star is named, a constant spread from it included', async () => {
    const page = `import { gate, memberRoute } from '../../shared';\nexport const config = memberRoute({ ...gate, offline: 'runtime' });\n`;
    const barrel = (stars: string) => ({ 'apps/web/shared/index.ts': stars });
    const called = await originsOf(page, barrel(`export * from '@acme/routes';\n`));
    expect(called?.keyAt('policy')).toBe('memberRoute() from @acme/routes');
    expect(called?.keyAt('offline')).toBe(`${PAGE}:2`);

    const spread = `import { defineRoute } from '@ultimat3/render';\nimport { gate } from '../../shared';\nexport const config = defineRoute({ ...gate, render: 'ssr' });\n`;
    const one = await originsOf(spread, barrel(`export * from '@acme/routes';\n`));
    expect(one?.keyAt('policy')).toBe('gate from @acme/routes');
    // Two stars: either may export it, and naming one would be a guess.
    const two = await originsOf(
      spread,
      barrel(`export * from '@acme/routes';\nexport * from '@acme/ui';\n`),
    );
    expect(two?.keyAt('policy')).toBe('gate from @acme/routes or @acme/ui');
    // The app's own file still answers first, wherever its star stands.
    const own = await originsOf(spread, {
      ...barrel(`export * from '@acme/routes';\nexport * from './gate';\n`),
      'apps/web/shared/gate.ts': `export const gate = {\n  policy: { permission: 'org:read' },\n};\n`,
    });
    expect(own?.keyAt('policy')).toBe('apps/web/shared/gate.ts:2');
  });

  test('a call the source cannot follow is named by its own line', async () => {
    const origins = await originsOf(
      `import { groups } from '../groups';\nexport const config = groups.member({ offline: 'runtime' });\n`,
      { 'apps/web/app/groups.ts': `export const groups = build();\n` },
    );
    expect(origins?.keyAt('offline')).toBe(`${PAGE}:2`);
    expect(origins?.keyAt('policy')).toBe(`groups.member() at ${PAGE}:2`);
  });

  // Never `undefined`: that reads as `default`, a value `defineRoute` is said to have derived.
  test('a name the source cannot follow is named by its own line', async () => {
    const spread = (declared: string, name: string): string =>
      `import { defineRoute } from '@ultimat3/render';\n${declared}\nexport const config = defineRoute({ ...${name}, render: 'ssr' });\n`;
    const taken = await originsOf(spread('const { gate } = make();', 'gate'));
    expect(taken?.keyAt('policy')).toBe(`gate at ${PAGE}:3`);
    expect(taken?.keyAt('render')).toBe(`${PAGE}:3`);

    const names = Array.from({ length: 15 }, (_, index) => `g${index}`);
    const chain = names.map((name, index) =>
      index === 0 ? `const ${name} = { policy };` : `const ${name} = g${index - 1};`,
    );
    const deep = await originsOf(spread(chain.join(' '), 'g14'));
    expect(deep?.keyAt('policy')).toMatch(/^g\d+ at /);

    const none = await originsOf(spread('', '(open ? undefined : {})'));
    expect(none?.keyAt('policy')).toBeUndefined();
  });

  test('a page that is missing, does not parse or loops claims nothing', async () => {
    expect(await originsOf('export const config = defineRoute({')).toBeUndefined();
    expect(await originsOf('export const Page = () => null;')).toBeUndefined();
    const loop = await originsOf(
      `import { a } from '../a';\nexport const config = a({ render: 'ssr' });\n`,
      {
        'apps/web/app/a.ts': `import { b } from './b';\nexport const a = (r: I) => b(r);\n`,
        'apps/web/app/b.ts': `import { a } from './a';\nexport const b = (r: I) => a(r);\n`,
      },
    );
    expect(loop?.keyAt('render')).toBe(`${PAGE}:2`);
    expect((await routeKeyOrigins('/nowhere', [PAGE])).size).toBe(0);
  });
});
