// The compose-dev-name codemod: the dev compose file 32.0.0 wrote (frozen, never re-rendered) comes
// back as x new writes it today, named after the app's package.json; a valid name stays, and a file
// it cannot place a name in is reported, never guessed at.

import { describe, expect, test } from 'bun:test';
import { names } from '../templates/naming';
import { docsFiles } from '../templates/scaffold-docs';
import { memoryCodemodApp } from './codemod';
import { codemod, DEV_COMPOSE_PATH } from './compose-dev-name';
import { FROZEN_DEV_COMPOSE_SHOP } from './compose-dev-name-frozen-fixture';

const todayFor = (name: string): string =>
  String(docsFiles(names(name)).find((file) => file.path === DEV_COMPOSE_PATH)?.contents);
const manifest = (name: string): string => JSON.stringify({ name, version: '0.1.0' });
const upgrade = (compose: string, name = 'shop') =>
  memoryCodemodApp({ [DEV_COMPOSE_PATH]: compose, 'package.json': manifest(name) });

describe('unit · codemod compose-dev-name', () => {
  test('the file 32.0.0 wrote comes back as x new writes it today, and stays', async () => {
    expect(FROZEN_DEV_COMPOSE_SHOP).not.toMatch(/^name:/m);
    const app = upgrade(FROZEN_DEV_COMPOSE_SHOP);
    expect(await codemod.run(app)).toEqual({ changed: [DEV_COMPOSE_PATH], skipped: [] });
    expect(app.files[DEV_COMPOSE_PATH]).toBe(todayFor('shop'));
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test("the name is the app's own, never its database's: two apps on POSTGRES_DB postgres differ", async () => {
    const shared = FROZEN_DEV_COMPOSE_SHOP.replaceAll('POSTGRES_DB: shop', 'POSTGRES_DB: postgres');
    const first = upgrade(shared, 'billing');
    const second = upgrade(shared, 'billing-admin');
    await codemod.run(first);
    await codemod.run(second);
    expect(first.files[DEV_COMPOSE_PATH]).toMatch(/^name: billing-dev$/m);
    expect(second.files[DEV_COMPOSE_PATH]).toMatch(/^name: billing-admin-dev$/m);
  });

  test('a services: line with a trailing comment still takes the name', async () => {
    const app = upgrade(FROZEN_DEV_COMPOSE_SHOP.replace('\nservices:\n', '\nservices: # local\n'));
    expect((await codemod.run(app)).changed).toEqual([DEV_COMPOSE_PATH]);
    expect(app.files[DEV_COMPOSE_PATH]).toMatch(/^name: shop-dev\n\nservices: # local$/m);
  });

  test('a valid name of its own is left alone', async () => {
    const own = FROZEN_DEV_COMPOSE_SHOP.replace('\nservices:', '\nname: mine_1\nservices:');
    const app = upgrade(own);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files[DEV_COMPOSE_PATH]).toBe(own);
  });

  test('no dev compose file, no change', async () => {
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });

  test('each file it cannot name is reported with its own reason, and left alone', async () => {
    const cases: readonly [string, Record<string, string>, RegExp][] = [
      [
        'empty name',
        upgrade(FROZEN_DEV_COMPOSE_SHOP.replace('\nservices:', "\nname: ''\nservices:")).files,
        /not a Compose project name/,
      ],
      [
        'invalid name',
        upgrade(FROZEN_DEV_COMPOSE_SHOP.replace('\nservices:', "\nname: '!!!'\nservices:")).files,
        /not a Compose project name/,
      ],
      [
        'no package name',
        { [DEV_COMPOSE_PATH]: FROZEN_DEV_COMPOSE_SHOP },
        /package\.json declares no usable name/,
      ],
      [
        'flow-style services',
        upgrade('{ services: { db: { image: postgres } } }\n').files,
        /no top-level services: line/,
      ],
      ['not a mapping', upgrade('- a\n- b\n').files, /does not parse as a YAML mapping/],
    ];
    for (const [label, files, reason] of cases) {
      const before = files[DEV_COMPOSE_PATH];
      const app = memoryCodemodApp(files);
      const result = await codemod.run(app);
      expect(result.changed, label).toEqual([]);
      expect(result.skipped.map((one) => one.reason).join(), label).toMatch(reason);
      expect(app.files[DEV_COMPOSE_PATH], label).toBe(before);
    }
  });
});
