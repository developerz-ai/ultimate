// A page in `apps/web/pages/` was missing without a word from the three commands a developer asks
// about pages, and the 404 told them to write a second one. Each names it now, in the words `x dev`
// has: `misplacedRouteFindings()` is the one source, and a warning on `main`, so nothing turns red.

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { routeNotFound } from '@ultimat3/http';
import { clearRoutes } from '@ultimat3/render';
import { tempTrees } from '@ultimat3/testing';
import { misplacedRouteFindings } from './app-boundaries-route-files';
import { resetAppLoad } from './app-load';
import { REQUIRED_BUN } from './app-root';
import { reportDoctor } from './cmd-doctor';
import { probe } from './cmd-doctor-fixture';
import { manifestCommand } from './cmd-manifest';
import { routesCommand } from './cmd-routes';
import type { CliCommand } from './command';
import { exec } from './exec';
import { linkOnce } from './link-fixture';
import type { CommandResult, Finding, JsonValue } from './output';
import { render } from './output';
import { parseArgs } from './parse';

const trees = tempTrees();
afterAll(() => trees.dispose());
afterEach(() => {
  clearRoutes();
  resetAppLoad();
});

const PAGE = `import { defineRoute } from '@ultimat3/render';

export const config = defineRoute({
  render: 'stream',
  offline: 'runtime',
  hydrate: 'never',
  meta: () => ({ title: 'Settings' }),
});
`;

const appWith = async (files: Readonly<Record<string, string>>): Promise<string> => {
  const root = trees.make('misplaced-page-');
  const all = {
    'app.config.ts': "export const config = { name: 'fixture' };\n",
    'package.json': '{ "name": "fixture", "version": "0.1.0" }\n',
    ...files,
  };
  for (const [path, text] of Object.entries(all)) await Bun.write(join(root, path), text);
  return root;
};

const run = (command: CliCommand, root: string, ...argv: string[]): Promise<CommandResult> =>
  command.run({
    args: parseArgs([command.spec.name, ...argv], [command.spec]),
    cwd: root,
    runner: (spawned) => expect.unreachable(`spawned ${spawned.join(' ')}`),
    env: {},
    bunVersion: REQUIRED_BUN,
  });

const only = async (root: string): Promise<Finding> => {
  const [finding] = await misplacedRouteFindings(root);
  return finding ?? expect.unreachable('the fixture holds one misplaced page');
};

describe('unit · a page outside site/ and app/ is named by every command that lists pages', () => {
  const MISPLACED = { 'apps/web/pages/settings.tsx': PAGE };

  test.each([
    ['x routes', routesCommand, []],
    ['x routes --surface app', routesCommand, ['--surface', 'app']],
    ['x manifest', manifestCommand, []],
    ['x manifest --check', manifestCommand, ['--check']],
  ] as const)('%s', async (_name, command, argv) => {
    const root = await appWith(MISPLACED);
    const result = await run(command, root, ...argv);
    const told = (result.findings ?? []).filter((one) => one.code === 'X_ROUTE_FILE_INVALID');
    expect(told).toEqual([await only(root)]);
    // Read by a person too, with the move to paste.
    const shown = render(result, false);
    expect(shown).toContain('mv -n apps/web/pages/settings.tsx apps/web/app/settings/page.tsx');
  });

  // The command each of them prints, run as it is printed: the page is on its URL, and named no more.
  test('the printed move is the whole repair', async () => {
    const root = await appWith(MISPLACED);
    linkOnce(join(import.meta.dir, '../node_modules'), join(root, 'node_modules'));
    const { fix } = await only(root);
    const moved = await exec(['sh', '-c', fix.split('   #')[0] ?? ''], { cwd: root });
    expect(moved).toMatchObject({ ok: true, stderr: '' });
    const result = await run(routesCommand, root);
    expect(result.findings).toEqual([]);
    expect(render(result, false)).toMatch(/\/settings\s+app\s+stream/);
  });

  test('it is a warning: neither command turns red over it', async () => {
    const root = await appWith(MISPLACED);
    expect((await run(routesCommand, root)).ok).toBe(true);
    expect((await run(manifestCommand, root)).ok).toBe(true);
  });

  test('x doctor, beside a clean verdict', async () => {
    const root = await appWith(MISPLACED);
    const result = await reportDoctor(probe({ root }));
    expect(result.ok).toBe(true);
    const { code, cause, fix } = await only(root);
    const { warnings } = result.data as { readonly warnings: JsonValue };
    expect(warnings).toContainEqual(expect.objectContaining({ code, cause, fix }));
    expect(result.lines?.join('\n')).toContain('mv -n apps/web/pages/settings.tsx');
  });

  test('an app whose pages are where a scan reads them is told nothing', async () => {
    const root = await appWith({ 'apps/web/shared/words.ts': 'export const words = 1;\n' });
    expect((await run(routesCommand, root)).findings).toEqual([]);
    expect((await run(manifestCommand, root)).findings ?? []).toEqual([]);
  });

  // The 404 is http's, which has no disk to look at: it sends the reader to the command that does,
  // before it offers a page of the same address.
  test('the 404 asks x routes first, and offers a new page only when none is named', () => {
    const { fix } = routeNotFound('GET', '/settings');
    expect(fix).toStartWith('x routes --json   # ');
    expect(fix.indexOf('wrong folder')).toBeGreaterThan(0);
    expect(fix.indexOf('wrong folder')).toBeLessThan(fix.indexOf('x g route /settings'));
    expect(fix).toContain('if it names none: x g route /settings');
  });
});
