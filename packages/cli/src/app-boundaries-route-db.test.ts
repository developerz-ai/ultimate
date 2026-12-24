// `X_BOUNDARY_ROUTE_TO_DB`, followed as printed until the page is clean, on a real disk. Beside a
// slice, a package import answered `x g resource <plural>`: refused, then a conflict naming 35
// files, then another command that conflicts (33.2.0). A fix is parsed out and RUN, never matched.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no directory listing.
import { readdir } from 'node:fs/promises';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { checkImportRules, readAppSources } from './app-boundaries';
import { REQUIRED_BUN } from './app-root';
import { generateCommand } from './cmd-generate';
import type { CommandContext } from './command';
import { exec } from './exec';
import type { Finding } from './output';
import { parseArgs } from './parse';
import { SPECS } from './registry';

const trees = tempTrees();
afterAll(() => trees.dispose());

const READS_DB = "import { db } from '@acme/db';\nexport const Page = () => String(db);\n";

async function appOf(page: string, slices: readonly string[]): Promise<string> {
  const root = trees.make('route-db-');
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'route-db' };\n");
  for (const slice of slices) await x(root, ['g', 'entity', slice]);
  await Bun.write(join(root, page), READS_DB);
  return root;
}

/** One `x g …`. A refusal fails the test: a fix that is refused is the defect this file is about. */
async function x(root: string, argv: readonly string[]): Promise<void> {
  const ctx: CommandContext = {
    args: parseArgs(argv, SPECS),
    cwd: root,
    runner: exec,
    env: {},
    bunVersion: REQUIRED_BUN,
  };
  const { data } = await generateCommand.run(ctx);
  expect((data as { files: readonly string[] }).files.length).toBeGreaterThan(0);
}

const finding = async (root: string): Promise<Finding | undefined> =>
  checkImportRules(await readAppSources(root)).find((one) => one.code === 'X_BOUNDARY_ROUTE_TO_DB');

/** The words of each command in a fix: before its `#`, split at `&&`. */
const commandsOf = (fix: string): readonly (readonly string[])[] =>
  (fix.split('   #')[0] ?? '').split(' && ').map((one) => one.split(' ').slice(1));

async function followToGreen(root: string): Promise<readonly string[]> {
  const seen: string[] = [];
  for (;;) {
    const fix = (await finding(root))?.fix;
    if (fix === undefined) return seen;
    if (seen.includes(fix)) return expect.unreachable(`the same fix twice: ${fix}`);
    seen.push(fix);
    const edit = /^edit (\S+) — call the query (\S+) exports and delete the import of (\S+);/.exec(
      fix,
    );
    if (edit === null) {
      for (const argv of commandsOf(fix)) await x(root, argv);
      continue;
    }
    const [, page = '', query = '', specifier = ''] = edit;
    expect(await Bun.file(join(root, query)).exists()).toBe(true);
    const text = await Bun.file(join(root, page)).text();
    expect(text).toContain(specifier);
    await Bun.write(join(root, page), text.replace(/^import .*\n/, ''));
  }
}

const slicesOf = async (root: string): Promise<readonly string[]> =>
  (await readdir(join(root, 'apps/web/app'))).sort();

describe('unit · X_BOUNDARY_ROUTE_TO_DB ends', () => {
  test.each([
    ['apps/web/app/bookings/page.tsx', 'booking-read'],
    ['apps/web/app/bookings/[id]/page.tsx', 'booking-read'],
    ['apps/web/app/booking/page.tsx', 'booking-read'],
    ['apps/web/app/bookings/archive/page.tsx', 'archive'],
    ['apps/web/app/bookings/new/page.tsx', 'booking-read'],
  ])('%s beside its own slice: one query in it, then the call', async (page, query) => {
    const root = await appOf(page, ['booking', 'post']);
    const steps = await followToGreen(root);
    expect(steps).toHaveLength(2);
    const file = `apps/web/app/booking/queries/${query}.ts`;
    expect(await Bun.file(join(root, file)).exists()).toBe(true);
    // No second slice and no page: only the ones this app already had, and the directory of its page.
    const own = page.split('/')[3] ?? '';
    expect(await slicesOf(root)).toEqual([...new Set(['booking', 'post', own])].sort());
  });

  test('no table yet: the table first, then its query, and the page is never written over', async () => {
    const page = 'apps/web/app/orders/page.tsx';
    const root = await appOf(page, []);
    expect(await followToGreen(root)).toHaveLength(3);
    expect(await slicesOf(root)).toEqual(['order', 'orders']);
    expect(await Bun.file(join(root, page)).text()).toBe('export const Page = () => String(db);\n');
  });

  // Which table a dashboard reads is the one fact the import does not hold: it is asked, by name.
  test('a page named for no slice: the slices to choose from, and each choice runs', async () => {
    const root = await appOf('apps/web/app/dashboard/page.tsx', ['booking', 'post']);
    const fix = (await finding(root))?.fix ?? '';
    const [, listed = ''] = /reads: (.+)$/.exec(fix) ?? [];
    expect(listed.split(', ').sort()).toEqual(['booking', 'post']);
    const [argv = []] = commandsOf(fix);
    expect(argv).toContain('<slice>');
    await x(
      root,
      argv.map((word) => (word === '<slice>' ? 'post' : word)),
    );
    expect(await Bun.file(join(root, 'apps/web/app/post/queries/dashboard.ts')).exists()).toBe(
      true,
    );
  });
});
