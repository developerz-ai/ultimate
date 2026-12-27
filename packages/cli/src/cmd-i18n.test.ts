// End-to-end coverage for `x i18n` through the real command and the real parser: a missing key
// fails `check`, `sync` closes the gap without touching an existing translated value, `add`
// refuses to clobber a catalog and seeds a new one from the resolved default locale, and a
// malformed locale or a missing positional is refused before any file is touched.
// The command is imported directly rather than dispatched through `registry.ts`, so a failure here
// names this command and not the router — `ParsedArgs` still comes from the real `parseArgs`.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { clearAdminMounts, defineAdmin } from '@ultimat3/admin';
import { database, entity, memoryDriver, text, uuid } from '@ultimat3/entity';
import { clearRoutes } from '@ultimat3/render';
import { I18N_SUBCOMMANDS, i18nCommand } from './cmd-i18n';
import {
  contextFor,
  dropSeededApp,
  readCatalog,
  registerSeededCatalogs,
  rejectedBy,
  seedApp,
} from './cmd-i18n-fixture';
import { msg } from './messages';

afterEach(dropSeededApp);

describe('unit · x i18n spec', () => {
  test('names all four subcommands, check first, and requires an app', () => {
    expect(I18N_SUBCOMMANDS).toEqual(['check', 'add', 'sync', 'split']);
    expect(i18nCommand.spec.subcommands).toBe(I18N_SUBCOMMANDS);
    expect(i18nCommand.spec.name).toBe('i18n');
    expect(i18nCommand.spec.requiresApp).toBe(true);
    expect(i18nCommand.spec.summary).toContain('check for gaps, split into namespace files');
    expect(i18nCommand.spec.usage).toContain('sync <locale>|split [<locale>]] [--json]');
  });
});

/** Every key `seedApp`'s `en` defines, translated: `en` is the reference, so anything less is a gap. */
const COMPLETE_ES = {
  greeting: 'Hola',
  farewell: 'Adios',
  extra: 'Extra',
  nav: { home: 'Inicio', about: 'Acerca de' },
};

describe('unit · x i18n check', () => {
  test('a missing key fails the command with an X_CATALOG_MISSING_KEYS finding on the right file', async () => {
    const appRoot = await seedApp();
    await registerSeededCatalogs(appRoot);
    const result = await i18nCommand.run(contextFor(appRoot, ['check']));

    expect(result.ok).toBe(false);
    expect(result.command).toBe('i18n');
    expect(result.findings).toHaveLength(1);
    const [finding] = result.findings ?? [];
    expect(finding?.code).toBe('X_CATALOG_MISSING_KEYS');
    expect(finding?.at).toBe('packages/i18n/catalogs/es.json');
    // `farewell` is what source names; `extra` and `nav.about` are what `en` holds alone.
    expect(finding?.cause).toContain('farewell');
    expect(finding?.cause).toContain('extra');
    expect(finding?.cause).toContain('nav.about');
    // True for every locale: `es` here is not the default, and its sync writes ⟦<the en string>⟧,
    // never the ⟦key⟧ the comment promised for all of them.
    expect(finding?.fix).toBe(
      'x i18n sync es   # writes each key above as a placeholder to replace with the real string: ⟦key⟧ in the default locale, ⟦the default locale’s string⟧ in any other',
    );
    expect(result.summary).toBe(msg('cli.i18n.gaps', { missing: 3, locales: 1 }));
  });

  test('with no subcommand, defaults to check', async () => {
    const appRoot = await seedApp();
    await registerSeededCatalogs(appRoot);
    const result = await i18nCommand.run(contextFor(appRoot, []));
    expect(result.ok).toBe(false);
    expect(result.command).toBe('i18n');
  });

  test('reports unused keys and a clean summary once the gap is closed', async () => {
    const appRoot = await seedApp();
    await Bun.write(
      join(appRoot, 'packages/i18n/catalogs/es.json'),
      `${JSON.stringify(COMPLETE_ES, null, 2)}\n`,
    );
    await registerSeededCatalogs(appRoot);
    const result = await i18nCommand.run(contextFor(appRoot, ['check']));

    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.summary).toBe(msg('cli.i18n.ok', { locales: 2, keys: 2 }));
    expect(result.lines?.some((line) => line.includes('extra'))).toBe(true);
    // The column that says the catalogs reached the RUNNING app, not just the disk.
    expect(result.lines?.some((line) => line.includes('registered'))).toBe(true);
  });

  // "never used" reads as "safe to delete", and a deleted one is a ⟦key⟧ in the admin's own header.
  test('a key the admin or a framework component draws is not listed as never used', async () => {
    const appRoot = await seedApp();
    const memos = entity('cmd_i18n_memos', {
      columns: { id: uuid().primaryKey(), body: text({ max: 80 }) },
    });
    defineAdmin({
      basePath: '/i18n-admin',
      entities: [memos],
      db: database({ memos }, { driver: memoryDriver() }),
    });
    try {
      for (const [locale, words] of [
        ['en', { ...COMPLETE_ES, greeting: 'Hello' }],
        ['es', COMPLETE_ES],
      ] as const) {
        const admin = { cmd_i18n_memos: { title: 'Memos', field: { body: 'Body' } } };
        await Bun.write(
          join(appRoot, `packages/i18n/catalogs/${locale}.json`),
          JSON.stringify({ ...words, admin, ui: { copy: 'Copy it' } }),
        );
      }
      await registerSeededCatalogs(appRoot);
      const result = await i18nCommand.run(contextFor(appRoot, ['check']));
      const data = result.data as {
        readonly locales: readonly {
          readonly locale: string;
          readonly unused: readonly string[];
        }[];
      };
      // `extra` and the nav, which nothing reads, are still named; the framework's three are not.
      expect(data.locales.map((one) => one.unused)).toEqual([
        ['extra', 'nav.about', 'nav.home'],
        ['extra', 'nav.about', 'nav.home'],
      ]);
      expect(result.lines?.join('\n')).not.toMatch(/admin\.cmd_i18n_memos|ui\.copy/);
    } finally {
      clearAdminMounts();
      clearRoutes();
    }
  });

  // English has two plural forms and Romanian three: its own `_few` is one no `en` catalog holds.
  test('an app’s own words for a framework plural are not listed as never used', async () => {
    const appRoot = await seedApp();
    const words = { pagination: { result_few: '{count} rânduri', gone_few: 'Nimic' } };
    await Bun.write(
      join(appRoot, 'packages/i18n/catalogs/es.json'),
      JSON.stringify({ ...COMPLETE_ES, ...words }),
    );
    const result = await i18nCommand.run(contextFor(appRoot, ['check']));
    const lines = result.lines?.join('\n') ?? '';
    expect(lines).toContain('pagination.gone_few');
    expect(lines).not.toContain('pagination.result_few');
  });

  test('a complete catalog that no module registered fails, where both guards were green', async () => {
    const appRoot = await seedApp({ linked: false });
    await Bun.write(
      join(appRoot, 'packages/i18n/catalogs/es.json'),
      `${JSON.stringify(COMPLETE_ES, null, 2)}\n`,
    );
    // Deliberately no `registerSeededCatalogs`: this IS the app issue #249 reported — every key
    // on disk, every key used in source, and `defineCatalogs()` in a module nothing imports.
    const result = await i18nCommand.run(contextFor(appRoot, ['check']));

    expect(result.ok).toBe(false);
    const codes = (result.findings ?? []).map((finding) => finding.code);
    expect(codes).toContain('X_CATALOG_UNREGISTERED');
    const finding = (result.findings ?? []).find(
      (candidate) => candidate.code === 'X_CATALOG_UNREGISTERED',
    );
    expect(finding?.at).toBe('packages/i18n/catalogs/en.json');
    expect(finding?.cause).toContain('greeting');
    // `en` IS named by the index this fixture writes, so the cause is the package's own — a call
    // in a module nothing imports — and the fix stays the package's own "move the call" line.
    expect(finding?.fix).toContain('defineCatalogs');
    // en (5 keys) + es (5 keys), across two locales — every one a `⟦key⟧` on a rendered page.
    expect(result.summary).toBe(msg('cli.i18n.gaps', { missing: 10, locales: 2 }));
  });
});

describe('unit · x i18n sync', () => {
  test('adds every key the default locale has that this one lacks, MARKED, and never overwrites a value', async () => {
    const appRoot = await seedApp();
    const before = await readCatalog(join(appRoot, 'packages/i18n/catalogs/es.json'));
    expect(before['greeting']).toBe('Hola distinta');
    expect(before['nav.about']).toBeUndefined();

    const result = await i18nCommand.run(contextFor(appRoot, ['sync', 'es']));

    // `sync` diffs the whole catalog against the default locale, not just source-used keys — `en`
    // also has `extra` (defined, never referenced by any `t()` call), and it is missing from `es`
    // exactly the same as `farewell` is, so both are added. `nav.about` is the third: a leaf under
    // a branch `es` already has, which only a deep merge reaches.
    expect(result.ok).toBe(true);
    expect(result.summary).toBe(
      msg('cli.i18n.synced', { locale: 'es', from: 'en', added: 3, total: 5 }),
    );
    expect(result.data).toEqual({
      locale: 'es',
      from: 'en',
      added: ['extra', 'farewell', 'nav.about'],
      total: 5,
      path: 'packages/i18n/catalogs/es.json',
      // `syncI18nIndex` runs unconditionally on a sync, so a catalog that reached disk some other
      // way — a hand-created file, a merge — is registered by the command its own `fix:` names.
      registered: true,
      // A copied string is not a translation: every key it added waits on a human, by name.
      placeholders: ['extra', 'farewell', 'nav.about'],
      // No admin is mounted here, so the default locale's catalog is untouched.
      defaultAdded: [],
    });

    const after = await readCatalog(join(appRoot, 'packages/i18n/catalogs/es.json'));
    expect(after['greeting']).toBe('Hola distinta');
    // Copied INSIDE the placeholder marker: copied bare, `es` rendered English under a green gate.
    expect(after['farewell']).toBe('⟦Bye⟧');
    expect(after['extra']).toBe('⟦Unused key⟧');
    // The nested pair: the missing leaf arrives, the translated sibling is untouched.
    expect(after['nav.about']).toBe('⟦About⟧');
    expect(after['nav.home']).toBe('Inicio');
  });

  test('a second sync with nothing missing adds nothing', async () => {
    const appRoot = await seedApp();
    await i18nCommand.run(contextFor(appRoot, ['sync', 'es']));
    const result = await i18nCommand.run(contextFor(appRoot, ['sync', 'es']));
    expect((result.data as { added: readonly string[] }).added).toEqual([]);
  });

  // `X_CATALOG_MISSING_KEYS` says `x i18n sync <locale>`, `i18n` is a step of the gate, and for the
  // DEFAULT locale that command merged the catalog into itself: `added` was empty by construction.
  // Measured before the fix, on this fixture: `ok: true`, "0 key(s) added", the file byte-identical
  // and `check` still red — the only escape left was a hand edit nothing named.
  test('the default locale syncs from SOURCE, seeding every key it does not define', async () => {
    const appRoot = await seedApp();
    await Bun.write(join(appRoot, 'app/extra.ts'), "t('app.new.title'); t('app.new.cta');\n");
    const before = await readCatalog(join(appRoot, 'packages/i18n/catalogs/en.json'));
    expect(before['app.new.title']).toBeUndefined();

    const result = await i18nCommand.run(contextFor(appRoot, ['sync', 'en']));

    const data = result.data as { added: readonly string[]; placeholders: readonly string[] };
    expect(data.added).toEqual(['app.new.cta', 'app.new.title']);
    // Named separately from `added`, because `--json` has to tell a copied translation from a
    // placeholder waiting on a human and the two arrive through the same field.
    expect(data.placeholders).toEqual(['app.new.cta', 'app.new.title']);
  });

  // `en` is the reference whichever locale an app defaults to, and `X_CATALOG_MISSING_KEYS` tells the
  // default locale to sync itself over a key `en` holds alone. That sync reads source and the audit,
  // never another catalog, so the audit has to ask the same question the finding did.
  test('a default locale that is not en syncs the keys en holds alone', async () => {
    const appRoot = await seedApp();
    const index = join(appRoot, 'packages/i18n/src/index.ts');
    await Bun.write(
      index,
      (await Bun.file(index).text()).replace("default: 'en'", "default: 'es'"),
    );

    const result = await i18nCommand.run(contextFor(appRoot, ['sync', 'es']));

    expect((result.data as { from: string }).from).toBe('es');
    const after = await readCatalog(join(appRoot, 'packages/i18n/catalogs/es.json'));
    expect(after['extra']).toBe('⟦extra⟧');
    expect(after['nav.about']).toBe('⟦nav.about⟧');
    expect(after['farewell']).toBe('⟦farewell⟧');
  });

  test('a seeded key is the loud miss the framework already renders, and lands where it is edited', async () => {
    const appRoot = await seedApp();
    await Bun.write(join(appRoot, 'app/extra.ts'), "t('app.new.title');\n");
    await i18nCommand.run(contextFor(appRoot, ['sync', 'en']));

    const after = await readCatalog(join(appRoot, 'packages/i18n/catalogs/en.json'));
    expect(after['app.new.title']).toBe('⟦app.new.title⟧');
    // Every key that already had a translation keeps it — seeding is never a rewrite.
    expect(after['greeting']).toBe('Hello');
    expect(after['nav.about']).toBe('About');
    // Written NESTED, like every other catalog this command writes: a flat dot-key file is one
    // `loadCatalog` refuses on the very next read, so `readCatalog` above is the whole assertion.
    const raw: unknown = await Bun.file(join(appRoot, 'packages/i18n/catalogs/en.json')).json();
    expect(raw).toMatchObject({ app: { new: { title: '⟦app.new.title⟧' } } });
  });

  // The half that keeps the seeding honest. Following the fix moves the author from "stuck" to
  // "one obvious edit per key" — it does NOT make the app shippable, and the gate must not say it
  // does. `auditCatalogs` asks `Object.hasOwn` and nothing else, so before
  // `withPlaceholdersMissing` this exact sequence answered `[]` and turned the `i18n` gate step
  // green over strings no human had read: issue #249's ending, reached by running the command the
  // error recommends.
  test('a seeded placeholder is still a missing key — sync does not certify the app', async () => {
    const appRoot = await seedApp();
    await Bun.write(join(appRoot, 'app/extra.ts'), "t('app.new.title');\n");
    await i18nCommand.run(contextFor(appRoot, ['sync', 'en']));
    await registerSeededCatalogs(appRoot);

    const result = await i18nCommand.run(contextFor(appRoot, ['check']));
    // `es` is red too and for the ordinary reason — it was never synced. The claim here is about
    // `en`, the locale `sync` just wrote, whose only remaining gap is the placeholder it wrote.
    const seeded = (result.findings ?? []).find(
      (f) => f.code === 'X_CATALOG_MISSING_KEYS' && f.at === 'packages/i18n/catalogs/en.json',
    );
    expect(seeded?.cause).toContain('app.new.title');
    expect(result.ok).toBe(false);
  });

  // And the edit the placeholder is asking for is what clears it — the instruction terminates.
  test('replacing the placeholder with a real string clears the finding', async () => {
    const appRoot = await seedApp();
    await Bun.write(join(appRoot, 'app/extra.ts'), "t('app.new.title');\n");
    await i18nCommand.run(contextFor(appRoot, ['sync', 'en']));

    const path = join(appRoot, 'packages/i18n/catalogs/en.json');
    const raw = await Bun.file(path).text();
    await Bun.write(path, raw.replace('⟦app.new.title⟧', 'New'));
    await i18nCommand.run(contextFor(appRoot, ['sync', 'es']));
    await registerSeededCatalogs(appRoot);

    const result = await i18nCommand.run(contextFor(appRoot, ['check']));
    // `en` is clear. `es` is not, and rightly: what the sync copied into it is marked until a
    // human translates it — the same instruction, one locale on.
    const missing = result.findings?.filter((f) => f.code === 'X_CATALOG_MISSING_KEYS') ?? [];
    expect(missing.map((f) => f.at)).toEqual(['packages/i18n/catalogs/es.json']);
  });

  // A placeholder propagates: `sync es` copies `en`'s values marked, a marker kept as it is, so a key
  // nobody has translated is red in every locale rather than red in one and silently wrong in the
  // rest. The `en` finding above is the one an author acts on.
  test('a placeholder copied into another locale is missing there too', async () => {
    const appRoot = await seedApp();
    await Bun.write(join(appRoot, 'app/extra.ts'), "t('app.new.title');\n");
    await i18nCommand.run(contextFor(appRoot, ['sync', 'en']));
    await i18nCommand.run(contextFor(appRoot, ['sync', 'es']));
    await registerSeededCatalogs(appRoot);

    const result = await i18nCommand.run(contextFor(appRoot, ['check']));
    const missing = result.findings?.filter((f) => f.code === 'X_CATALOG_MISSING_KEYS') ?? [];
    expect(missing.map((f) => f.at)).toEqual([
      'packages/i18n/catalogs/en.json',
      'packages/i18n/catalogs/es.json',
    ]);
  });

  test('a locale with no catalog on disk is refused, naming x i18n add as the fix', async () => {
    const appRoot = await seedApp();
    const thrown = await rejectedBy(() => i18nCommand.run(contextFor(appRoot, ['sync', 'de'])));
    expect(thrown).toBeUltimateError('X_CLI_BAD_FLAG');
    expect(thrown.fix).toBe('x i18n add de');
  });
});
