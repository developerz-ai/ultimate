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
  "import { defineRoute } from '@ultimat3/render';\nexport const route = defineRoute({});\n";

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
