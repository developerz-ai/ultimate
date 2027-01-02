// A relative import that resolves to nothing is told what it likely meant: the name at another
// depth, or a typo away. Never a guess past that.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { nearestModule } from './app-load-nearest-file';
import { unresolvedImportFinding } from './app-load-unresolved';

const trees = tempTrees();
afterAll(() => trees.dispose());

const FILES = [
  'app/invoice/entity.ts',
  'app/invoice/policy.ts',
  'app/invoice/policy.test.ts',
  'app/invoice/ui.module.scss',
  'app/invoice/actions/archive.ts',
  'app/invoice/actions/void.ts',
  'app/invoice/rates/index.ts',
  'app/invoice/actions/widgets.js/index.ts',
  'app/invoice/rates/daily.ts',
  'app/invoice/notes/plan.md',
  'app/ledger/actions/ledger.ts',
  'app/ledger/ledger.ts',
  'app/ledger/actions/post.ts',
  'app/ledger/actions/.generated/rates.ts',
  'app/shared.ts',
  'shared/roles.ts',
];
const slice = async (): Promise<string> => {
  const root = trees.make('nearest-');
  for (const path of FILES) await Bun.write(join(root, path), '');
  return root;
};

describe('unit · what an import that resolves to no file likely meant', () => {
  test.each([
    ['a typo', '../polcy', '../policy'],
    ['a depth too few', './entity', '../entity'],
    ['a depth too many', '../void', './void'],
    ['two levels off', '../roles', undefined],
    ['a folder of its own, a depth too few', './rates/daily', '../rates/daily'],
    ['a name that is only in another folder', './billing/policy', undefined],
    ['the same, from above', '../../billing/policy', undefined],
    ['a directory with an index', '../rate', '../rates'],
    ['a stylesheet', '../ui.modul.scss', '../ui.module.scss'],
    ['an extension', '../entitty.ts', '../entity'],
    ['a name like no other', '../ledger', undefined],
    ['a directory named like a module', './widgets', undefined],
    ['a directory that holds no module', '../note', undefined],
    ['a path that is no directory at all', './x/y/zebra', undefined],
    ['a package', 'polcy', undefined],
    ['an alias', '@/polcy', undefined],
  ])('%s: %s', async (_name, specifier, meant) => {
    const referrer = join(await slice(), 'app/invoice/actions/archive.ts');
    expect(nearestModule(specifier, referrer)).toBe(meant);
  });

  test.each([
    // `./ledger` is nearer to the importer, and a step further from what was written.
    ['the nearest to the depth that was asked for', '../../ledger', '../ledger'],
    ['two levels up is another file of that name', './shared', undefined],
    [
      'a folder that starts with a dot is still relative',
      '../.generated/rates',
      './.generated/rates',
    ],
  ])('%s: %s', async (_name, specifier, meant) => {
    const referrer = join(await slice(), 'app/ledger/actions/post.ts');
    expect(nearestModule(specifier, referrer)).toBe(meant);
  });

  test('a file is never told to import itself', async () => {
    const referrer = join(await slice(), 'app/invoice/actions/archive.ts');
    expect(nearestModule('./archiv', referrer)).toBeUndefined();
    const index = join(await slice(), 'app/invoice/rates/index.ts');
    expect(nearestModule('../rate', index)).toBeUndefined();
    expect(nearestModule('./rates', index)).toBeUndefined();
    expect(nearestModule('./dayly', index)).toBe('./daily');
  });

  test('the finding`s fix is still the line that shows the import, and says what to write', async () => {
    const root = await slice();
    const error = Object.assign(new RangeError('unresolved'), {
      code: 'ERR_MODULE_NOT_FOUND',
      specifier: '../polcy',
      referrer: join(root, 'app/invoice/actions/archive.ts'),
    });
    expect(unresolvedImportFinding(error, root)?.fix).toBe(
      'grep -nF -- ../polcy app/invoice/actions/archive.ts   # the import no file resolves: edit it to ../policy, the nearest file there is',
    );
  });
});
