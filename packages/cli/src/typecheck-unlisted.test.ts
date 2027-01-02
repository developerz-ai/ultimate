// TS2883's fix: every package one workspace does not list, at the range the app already has, and no
// command where the compiler named no package. The error itself, out of a real `tsc`, is in
// `typecheck-install.test.ts`.

import { afterAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { tempTrees } from '@ultimat3/testing';
import { typeErrorsIn } from './typecheck-errors';
import { unlistedPackageFix } from './typecheck-unlisted';

const trees = tempTrees();
afterAll(() => trees.dispose());

const said = (file: string, from: string): string =>
  `${file}(2,14): error TS2883: The inferred type of 'post' cannot be named without a reference to 'Shape' from '${from}'. This is likely not portable. A type annotation is necessary.`;
const inStore = (name: string, version: string): string =>
  `.bun/${name.replace('/', '+')}@${version}/node_modules/${name}`;

async function fixOf(
  lines: readonly string[],
  manifests: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
): Promise<string | undefined> {
  const root = trees.make('typecheck-unlisted-');
  for (const [dir, dependencies] of Object.entries({ '': {}, 'packages/db': {}, ...manifests })) {
    await Bun.write(join(root, dir, 'package.json'), JSON.stringify({ dependencies }));
  }
  const errors = typeErrorsIn(lines.join('\n'));
  const [first] = errors;
  return first === undefined ? undefined : unlistedPackageFix(root, first, errors);
}

const DB = 'packages/db/src/post/index.ts';

describe('unit · the fix of a type from a package nobody listed', () => {
  test('one command lists every package its workspace lacks, and no other workspace`s', async () => {
    const fix = await fixOf([
      said(DB, inStore('@fw/schema', '1.2.0')),
      said(DB, `${inStore('@fw/time', '1.2.0+9f2c')}/dist/zone`),
      said(DB, inStore('@fw/schema', '1.2.0')),
      said('scripts/seed.ts', inStore('@fw/money', '1.2.0')),
    ]);
    expect(fix).toBe(
      'bun add @fw/schema@1.2.0 @fw/time@1.2.0 --cwd packages/db   # packages/db/package.json lists no @fw/schema, @fw/time, and a type it exports comes from there; then: x verify --only typecheck',
    );
  });

  test.each([
    [
      'the range the app`s root pins',
      inStore('zod', '4.0.1'),
      { '': { zod: '~4.0.0' } },
      "'zod@~4.0.0'",
    ],
    [
      'a source linked from a checkout',
      '../../../../fw/entity/node_modules/@fw/schema/src',
      {},
      '@fw/schema',
    ],
  ])('%s', async (_name, from, manifests, spec) => {
    expect(await fixOf([said(DB, from)], manifests)).toStartWith(
      `bun add ${spec} --cwd packages/db   #`,
    );
  });

  test('outside every workspace it is the root`s to list', async () => {
    expect(await fixOf([said('scripts/seed.ts', inStore('@fw/money', '1.2.0'))])).toBe(
      'bun add @fw/money@1.2.0   # package.json lists no @fw/money, and a type it exports comes from there; then: x verify --only typecheck',
    );
  });

  test('one that is listed already is an install to run', async () => {
    const listed = { 'packages/db': { '@fw/schema': '1.2.0' } };
    expect(await fixOf([said(DB, inStore('@fw/schema', '1.2.0'))], listed)).toBe(
      'bun install   # packages/db/package.json lists @fw/schema, which is not installed there; then: x verify --only typecheck',
    );
  });

  test('a type of the app`s own, and any other error, stay an edit', async () => {
    expect(await fixOf([said(DB, '../../../domain/src/shape')])).toBeUndefined();
    expect(await fixOf([`${DB}(1,1): error TS2322: Type 'A' is not 'B'.`])).toBeUndefined();
  });
});
