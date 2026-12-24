// A route file no scan reads was a silent 404 under a green gate (33.2.0). Told where the developer
// looks: `x dev` names it at boot and on the save that wrote it. The move is RUN, not matched.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { misplacedRouteFindings } from './app-boundaries-route-files';

const trees = tempTrees();
afterAll(() => trees.dispose());

const PAGE =
  "import { defineRoute } from '@ultimat3/render';\nexport const config = defineRoute({});\n";

async function appOf(files: Readonly<Record<string, string>>): Promise<string> {
  const root = trees.make('route-files-');
  for (const [path, text] of Object.entries(files)) await Bun.write(join(root, path), text);
  return root;
}

describe('unit · a route file outside site/ and app/', () => {
  test.each([
    ['apps/web/bookings/[id]/page.tsx', 'apps/web/app/bookings/[id]/page.tsx'],
    ['apps/web/pages/bookings.tsx', 'apps/web/app/bookings/page.tsx'],
    ['apps/web/shared/bookings/page.tsx', 'apps/web/app/bookings/page.tsx'],
  ])('%s: the printed command moves it to %s', async (from, to) => {
    const root = await appOf({ [from]: PAGE });
    const [finding, ...rest] = await misplacedRouteFindings(root);
    expect(rest).toEqual([]);
    expect(finding?.at).toBe(from);
    const command = finding?.fix.split('   #')[0] ?? '';
    expect(
      await Bun.$`sh -c ${command}`
        .cwd(root)
        .quiet()
        .then((ran) => ran.exitCode),
    ).toBe(0);
    expect(await Bun.file(join(root, to)).text()).toBe(PAGE);
    expect(await misplacedRouteFindings(root)).toEqual([]);
  });

  test('a target that exists is never a silent no-op: the fix is the merge', async () => {
    const root = await appOf({
      'apps/web/bookings/page.tsx': PAGE,
      'apps/web/app/bookings/page.tsx': PAGE,
    });
    const [finding] = await misplacedRouteFindings(root);
    expect(finding?.fix).toStartWith('edit apps/web/app/bookings/page.tsx');
  });

  test('a Next-style handler is named, whichever surface it sits in', async () => {
    const root = await appOf({
      'apps/web/api/export/route.ts': 'export async function GET() { return new Response(); }\n',
      'apps/web/app/hooks/route.ts': 'export const POST = async () => new Response();\n',
    });
    const found = await misplacedRouteFindings(root);
    expect(found.map((one) => [one.at, one.fix.split(' ').slice(0, 3).join(' ')])).toEqual([
      ['apps/web/api/export/route.ts', 'x g query'],
      ['apps/web/app/hooks/route.ts', 'x g action'],
    ]);
  });

  // 33.x told an app that followed this page to move its helper, and the move broke the typecheck.
  test('the wiki’s own function over defineRoute is no page, whatever it is exported as', async () => {
    const wiki = await Bun.file(
      join(import.meta.dir, '../../../wiki/Routes-And-Render-Modes.md'),
    ).text();
    const section = wiki.slice(wiki.indexOf('### Keys a group of pages repeats'));
    const [, example = ''] = /```ts\n([\s\S]*?)```/.exec(section) ?? [];
    const [helper = '', page = ''] = example.split('// apps/web/app/members/page.tsx\n');
    expect(helper).toContain('defineRoute<TData>({');
    expect(page).toContain('export const config = memberRoute(');
    const root = await appOf({
      'apps/web/shared/member-route.ts': helper,
      'apps/web/app/members/page.tsx': page,
      'apps/web/shared/titled.ts':
        "import { defineRoute } from '@ultimat3/render';\nexport function route(title: string) {\n  return defineRoute({ meta: () => ({ title }) });\n}\n",
      'apps/web/shared/configs.ts':
        "import { defineRoute } from '@ultimat3/render';\nexport const config = (js: string) => defineRoute({ budget: { js } });\n",
      'apps/web/shared/quoted.ts':
        "import { defineRoute } from '@ultimat3/render';\n/*\nexport const config = defineRoute({});\n*/\nexport const sample = `\nexport const config = defineRoute({});\n`;\nexport const make = defineRoute;\n",
    });
    expect(await misplacedRouteFindings(root)).toEqual([]);
  });

  test.each([
    ['a type argument', 'export const config = defineRoute<Data>({});'],
    ['a type annotation', 'export const config: RouteConfig<Data> = defineRoute<Data>({});'],
    ['a break after the equals sign', 'export const config =\n  defineRoute({});'],
  ])('a page with %s is still a page', async (_name, line) => {
    const root = await appOf({
      'apps/web/bookings/page.tsx': `import { defineRoute } from '@ultimat3/render';\n${line}\n`,
    });
    expect((await misplacedRouteFindings(root)).map((one) => one.at)).toEqual([
      'apps/web/bookings/page.tsx',
    ]);
  });

  test('a constant named for a method is no handler', async () => {
    const root = await appOf({
      'apps/web/api/methods.ts': "export const GET = 'GET';\nexport const POST = label('POST');\n",
      'apps/web/api/hooks/route.ts': 'export const PUT = async () => new Response();\n',
    });
    expect((await misplacedRouteFindings(root)).map((one) => one.at)).toEqual([
      'apps/web/api/hooks/route.ts',
    ]);
  });

  test('what belongs where it is stays silent', async () => {
    const root = await appOf({
      'apps/web/app/bookings/page.tsx': PAGE,
      'apps/web/site/page.tsx': PAGE,
      'apps/web/api/index.ts':
        "import { defineApi } from '@ultimat3/action';\nexport const api = {};\n",
      'apps/web/shared/fixture.test.tsx': PAGE,
      'apps/web/runtime.ts': 'export const runtime = {};\n',
      'apps/web/node_modules/pkg/pages/page.tsx': PAGE,
    });
    expect(await misplacedRouteFindings(root)).toEqual([]);
  });
});
