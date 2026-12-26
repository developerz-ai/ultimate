// `x i18n add`: a new catalog seeded from the default locale and named in the index, and never one
// written over. The other subcommands are in `cmd-i18n.test.ts`.

import { afterEach, describe, expect, test } from 'bun:test';
// why: `node:` and not Bun: Bun has no API for a temporary directory (`mkdtempSync` + `tmpdir`) and
// none for a recursive delete (`rmSync`). `node:path` comes with them — `Bun.write` takes the
// joined path, but only `node:path` can build one.
import { rmSync } from 'node:fs';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { i18nCommand } from './cmd-i18n';
import { contextFor, dropSeededApp, readCatalog, rejectedBy, seedApp } from './cmd-i18n-fixture';
import { msg } from './messages';

afterEach(dropSeededApp);

describe('unit · x i18n add', () => {
  test('seeds a new locale from the resolved default, sorted, every copied value marked', async () => {
    const appRoot = await seedApp();
    const result = await i18nCommand.run(contextFor(appRoot, ['add', 'fr']));

    expect(result.ok).toBe(true);
    expect(result.summary).toBe(msg('cli.i18n.added', { locale: 'fr', keys: 5, from: 'en' }));
    expect(result.data).toEqual({
      locale: 'fr',
      from: 'en',
      keys: 5,
      path: 'packages/i18n/catalogs/fr.json',
      // The second half of adding a locale: the index names it, so the gate asks for no edit that is
      // already made. The copied values below are still missing translations to it.
      registered: true,
    });

    // Written nested, sorted, with the `nav` branch rebuilt from its two dot keys.
    const written = await Bun.file(join(appRoot, 'packages/i18n/catalogs/fr.json')).text();
    expect(written).toBe(
      `${JSON.stringify(
        {
          extra: '⟦Unused key⟧',
          farewell: '⟦Bye⟧',
          greeting: '⟦Hello⟧',
          nav: { about: '⟦About⟧', home: '⟦Home⟧' },
        },
        null,
        2,
      )}\n`,
    );
  });

  test('refuses an existing catalog with X_GENERATE_CONFLICT rather than overwriting it', async () => {
    const appRoot = await seedApp();
    const thrown = await rejectedBy(() => i18nCommand.run(contextFor(appRoot, ['add', 'es'])));
    expect(thrown).toBeUltimateError('X_GENERATE_CONFLICT');
    expect(thrown.fix).toBe('x i18n sync es');

    const untouched = await readCatalog(join(appRoot, 'packages/i18n/catalogs/es.json'));
    expect(untouched['greeting']).toBe('Hola distinta');
  });

  test('an app with no catalogs directory yet gets one — open() creates no parent', async () => {
    const appRoot = await seedApp();
    rmSync(join(appRoot, 'packages/i18n/catalogs'), { recursive: true, force: true });
    // An app with no catalogs has an index importing none: the seeded one names `en.json` and
    // `es.json`, and an index importing files that are not there is a load failure of its own.
    rmSync(join(appRoot, 'packages/i18n/src/index.ts'));
    // And one module for the scan to import, or the app reads as `X_APP_EMPTY`.
    await Bun.write(join(appRoot, 'apps/web/shared/app-name.ts'), "export const NAME = 'i18n';\n");

    const result = await i18nCommand.run(contextFor(appRoot, ['add', 'fr']));

    // Nothing on disk to seed from, so the catalog is empty and `from` degrades to the locale
    // itself — the file still has to exist, directory and all.
    expect(result.ok).toBe(true);
    expect(result.summary).toBe(msg('cli.i18n.added', { locale: 'fr', keys: 0, from: 'fr' }));
    expect(await Bun.file(join(appRoot, 'packages/i18n/catalogs/fr.json')).text()).toBe('{}\n');
  });

  test('an i18n module that will not import fails add and sync, the file written all the same', async () => {
    const appRoot = await seedApp({ linked: false });
    const added = await i18nCommand.run(contextFor(appRoot, ['add', 'fr']));

    // `@ultimat3/i18n` does not resolve here, so the app's own `defineCatalogs({ default: 'en' })`
    // never runs and `from` is the framework's `en` standing in for it. The catalog is on disk,
    // and the run is still red: a green exit over a finding is a gate nobody can read.
    expect(added.ok).toBe(false);
    expect(added.findings?.map((finding) => finding.at)).toContain('packages/i18n/src/index.ts');
    expect(await Bun.file(join(appRoot, 'packages/i18n/catalogs/fr.json')).exists()).toBe(true);

    const synced = await i18nCommand.run(contextFor(appRoot, ['sync', 'es']));
    expect(synced.ok).toBe(false);
    expect(synced.findings?.map((finding) => finding.at)).toContain('packages/i18n/src/index.ts');
  });

  // Same code as a bad flag, so the cause is what separates them: `--locale on "x i18n"` is what
  // a MALFORMED locale reports (the test below), and it is exactly wrong for one that is absent —
  // there is no `--locale` flag to supply.
  test('a locale with no positional is refused before touching disk, naming the positional', async () => {
    const appRoot = await seedApp();
    const thrown = await rejectedBy(() => i18nCommand.run(contextFor(appRoot, ['add'])));
    expect(thrown).toBeUltimateError('X_CLI_BAD_FLAG');
    expect(thrown.cause).toBe('"x i18n add" needs a <locale> positional and got none');
    expect(thrown.fix).toBe('x i18n add es');
  });

  test('a malformed BCP-47 locale is refused, and the fix names this command', async () => {
    const appRoot = await seedApp();
    const thrown = await rejectedBy(() => i18nCommand.run(contextFor(appRoot, ['add', '1234'])));
    expect(thrown).toBeUltimateError('X_CLI_BAD_FLAG');
    expect(thrown.fix).toBe('x i18n add es');
    // The shared validator is `x g --locales`'s; the cause has to name what this caller typed.
    expect(thrown.cause).toContain('--locale on "x i18n"');
  });
});
