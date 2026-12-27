// The app `x i18n` is run over in its tests: two catalogs with one gap between them, on disk, and the
// context the real command and the real parser take.

import { expect } from 'bun:test';
// why: `node:` and not Bun: Bun has no API for a temporary directory (`mkdtempSync` + `tmpdir`) and
// none for a recursive delete (`rmSync`). `node:path` comes with them — `Bun.write` takes the
// joined path, but only `node:path` can build one.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import type { Catalog } from '@ultimat3/i18n';
import { loadCatalog, registerCatalog, resetCatalogs } from '@ultimat3/i18n';
import { REQUIRED_BUN } from './app-root';
import { i18nCommand } from './cmd-i18n';
import type { CommandContext } from './command';
import { parseArgs } from './parse';
import type { ThrownShape } from './thrown-by-fixture';

let root = '';

/**
 * A real app root: `app.config.ts` marker, one source file using two keys, and two catalogs — `en`
 * complete (plus one key nothing uses), `es` missing `farewell` and carrying a `greeting` whose
 * value differs from `en`'s, so `sync` has both a gap to close and a value it must not touch.
 * Both catalogs nest a `nav` branch, `es` with only one of its two leaves: a catalog whose leaves
 * were all top-level would pass every assertion below even if the merge went shallow.
 */
export async function seedApp(options: { readonly linked?: boolean } = {}): Promise<string> {
  root = mkdtempSync(join(tmpdir(), 'x-i18n-cmd-'));
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'fixture' };\n");
  // The one dependency the app's i18n module imports, linked to this checkout's own copy (one
  // realpath, so one registry): without it the module cannot load, and `add`/`sync` answer with
  // that load finding — which is a failure, and is the subject of exactly one test below.
  if (options.linked !== false) {
    mkdirSync(join(root, 'node_modules/@ultimat3'), { recursive: true });
    symlinkSync(join(import.meta.dir, '../../i18n'), join(root, 'node_modules/@ultimat3/i18n'));
  }
  await Bun.write(join(root, 'app/page.ts'), "t('greeting'); t('farewell');\n");
  await Bun.write(
    join(root, 'packages/i18n/catalogs/en.json'),
    `${JSON.stringify(
      {
        greeting: 'Hello',
        farewell: 'Bye',
        extra: 'Unused key',
        nav: { home: 'Home', about: 'About' },
      },
      null,
      2,
    )}\n`,
  );
  await Bun.write(
    join(root, 'packages/i18n/catalogs/es.json'),
    `${JSON.stringify({ greeting: 'Hola distinta', nav: { home: 'Inicio' } }, null, 2)}\n`,
  );
  await Bun.write(
    join(root, 'packages/i18n/src/index.ts'),
    [
      "import { defineCatalogs } from '@ultimat3/i18n';",
      // The import lines matter: `i18nIndex` writes them, and they are what says a locale is
      // REGISTERED as opposed to merely present on disk — `X_CATALOG_UNREGISTERED` branches on it
      // to tell "the call is in a module nothing imports" from "this locale is not in the map".
      // A stub without them is a shape no app `x new` produced has ever had.
      "import en from '../catalogs/en.json';",
      "import es from '../catalogs/es.json';",
      "export const catalogs = defineCatalogs({ default: 'en', locales: { en, es } });",
      '',
    ].join('\n'),
  );
  return root;
}

/**
 * The half of a real boot a temp directory cannot perform: `packages/i18n/src/index.ts` there
 * cannot resolve `@ultimat3/i18n`, so nothing registers. Every test whose subject is the FILE
 * audit calls this first — without it the app is the one issue #249 reported, and the registration
 * finding is the correct answer rather than the one those tests are asking about.
 */
export async function registerSeededCatalogs(appRoot: string): Promise<void> {
  for (const locale of ['en', 'es']) {
    registerCatalog(
      locale,
      await readCatalog(join(appRoot, `packages/i18n/catalogs/${locale}.json`)),
    );
  }
}

export function contextFor(appRoot: string, args: readonly string[]): CommandContext {
  return {
    args: parseArgs(['i18n', ...args], [i18nCommand.spec]),
    cwd: appRoot,
    runner: () =>
      Promise.resolve({
        command: ['true'],
        code: 0,
        ok: true,
        stdout: '',
        stderr: '',
        durationMs: 0,
      }),
    env: {},
    bunVersion: REQUIRED_BUN,
  };
}

/**
 * The catalog as the framework reads it: `loadCatalog` validates the nested file and flattens it to
 * dot keys, so a malformed value fails here instead of being laundered by a type assertion — and
 * `nav.about` below is the key an assertion can name.
 */
export async function readCatalog(path: string): Promise<Catalog> {
  const parsed: unknown = await Bun.file(path).json();
  return loadCatalog(parsed);
}

/** `run()` rejects, it never returns an `ok: false` result for a bad flag or a conflict. */
export async function rejectedBy(call: () => Promise<unknown>): Promise<ThrownShape> {
  try {
    await call();
  } catch (error) {
    return error as ThrownShape;
  }
  return expect.unreachable('expected a rejection');
}

/** After each test: the app it seeded, and every catalog it registered. */
export function dropSeededApp(): void {
  if (root !== '') rmSync(root, { recursive: true, force: true });
  root = '';
  resetCatalogs();
}
