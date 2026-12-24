// `X_CATALOG_MISSING_KEYS`, followed as printed until it is green. One fix for three conditions was
// an endless loop (33.2.0): the sync it named wrote a placeholder, and the next run named the sync
// again. Every fix below is parsed out of the finding and RUN, never matched by its text.

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import type { Catalog } from '@ultimat3/i18n';
import { loadCatalog, registerCatalog, resetCatalogs } from '@ultimat3/i18n';
import { tempTrees } from '@ultimat3/testing';
import { REQUIRED_BUN } from './app-root';
import { i18nCommand } from './cmd-i18n';
import type { CommandContext } from './command';
import { exec } from './exec';
import type { CommandResult, Finding } from './output';
import { parseArgs } from './parse';

const trees = tempTrees();
afterAll(() => trees.dispose());
afterEach(() => resetCatalogs());

const EN = { app: { booking: { feedTitle: 'Bookings', empty: 'None yet' } } };

/** An app whose page calls `calls`, with the catalogs `x new` lays down. */
async function appOf(calls: string, catalogs: Record<string, unknown> = { en: EN }) {
  const root = trees.make('i18n-loop-');
  await Bun.write(join(root, 'app.config.ts'), 'export const config = {};\n');
  await Bun.write(join(root, 'app/strings.ts'), calls);
  const locales = Object.keys(catalogs);
  for (const locale of locales) {
    await Bun.write(join(root, `packages/i18n/catalogs/${locale}.json`), json(catalogs[locale]));
  }
  await Bun.write(
    join(root, 'packages/i18n/src/index.ts'),
    [
      ...locales.map((locale) => `import ${locale} from '../catalogs/${locale}.json';`),
      `export const locales = { ${locales.join(', ')} };`,
    ].join('\n'),
  );
  return root;
}
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

const catalogText = (root: string, locale = 'en'): Promise<string> =>
  Bun.file(join(root, `packages/i18n/catalogs/${locale}.json`)).text();

/** One `x i18n …` as the shell runs it, over a registry that holds what is on disk. */
async function x(root: string, argv: readonly string[]): Promise<CommandResult> {
  resetCatalogs();
  for await (const file of new Bun.Glob('*.json').scan(join(root, 'packages/i18n/catalogs'))) {
    const locale = file.slice(0, -'.json'.length);
    registerCatalog(locale, loadCatalog(JSON.parse(await catalogText(root, locale))) as Catalog);
  }
  const ctx: CommandContext = {
    args: parseArgs(argv, [i18nCommand.spec]),
    cwd: root,
    runner: exec,
    env: {},
    bunVersion: REQUIRED_BUN,
  };
  return i18nCommand.run(ctx);
}

const missing = async (root: string): Promise<readonly Finding[]> =>
  ((await x(root, ['i18n', 'check'])).findings ?? []).filter(
    (finding) => finding.code === 'X_CATALOG_MISSING_KEYS',
  );

/** Do what a fix says: its `x i18n …` commands, or its one `edit <file>[:<line>] — replace`. */
async function follow(root: string, fix: string): Promise<void> {
  const edit = /^edit ([^\s:]+)(?::(\d+))? — replace "([^"]+)" with (?:"([^"]+)"|the string)/.exec(
    fix,
  );
  if (edit !== null) {
    const [, file = '', line, from = '', to = 'A real string'] = edit;
    const path = join(root, file);
    const text = await Bun.file(path).text();
    const at = line === undefined ? text : (text.split('\n')[Number(line) - 1] ?? '');
    expect(at).toContain(from);
    await Bun.write(path, text.replace(from, to));
    return;
  }
  const commands = (fix.split('   #')[0] ?? '').split(' && ');
  for (const command of commands) {
    expect(command).toStartWith('x i18n ');
    await x(root, command.split(' ').slice(1));
  }
}

/** Follow the first finding's fix until none is left; a finding seen twice is the loop. */
async function followToGreen(root: string): Promise<readonly string[]> {
  const seen: string[] = [];
  for (;;) {
    const [finding] = await missing(root);
    if (finding === undefined) return seen;
    const said = `${finding.cause}\n${finding.fix}`;
    if (seen.includes(said)) return expect.unreachable(`the same finding twice: ${said}`);
    seen.push(said);
    await follow(root, finding.fix);
  }
}

describe('unit · X_CATALOG_MISSING_KEYS ends', () => {
  test('a new key: the sync, then the edit of the marker it wrote, then green', async () => {
    const root = await appOf("t('app.booking.reminder');\n");
    expect(await followToGreen(root)).toHaveLength(2);
    expect(await catalogText(root)).toContain('"reminder": "A real string"');
  });

  test('a new key with a second locale: every step says something new', async () => {
    const root = await appOf("t('app.booking.reminder');\n", { en: EN, es: EN });
    await followToGreen(root);
    expect(await catalogText(root, 'es')).toContain('"reminder": "A real string"');
  });

  test('the second locale first: its fix fills the default locale before copying from it', async () => {
    const root = await appOf("t('app.booking.reminder');\n", { en: EN, es: EN });
    const second = (await missing(root)).find((finding) => finding.at?.endsWith('es.json'));
    await follow(root, second?.fix ?? '');
    expect(await catalogText(root, 'es')).toContain('⟦app.booking.reminder⟧');
  });

  test.each([
    ['two letters swapped', 'app.booking.feedTitel', 'app.booking.feedTitle'],
    ['a letter dropped', 'app.booking.fedTitle', 'app.booking.feedTitle'],
    ['a letter added', 'app.booking.emptty', 'app.booking.empty'],
  ])('%s: the fix is the call, at its line, and one step', async (_name, typed, meant) => {
    const root = await appOf(`// a page\nconst title = t('${typed}');\n`);
    const [finding] = await missing(root);
    expect(finding?.at).toBe('app/strings.ts:2');
    expect(await followToGreen(root)).toHaveLength(1);
    expect(await Bun.file(join(root, 'app/strings.ts')).text()).toContain(`t('${meant}')`);
  });

  // The catalog is what the key type is derived from: a misspelling written there type-checks.
  test('sync never writes a misspelling: it writes the rest, says so and fails', async () => {
    const root = await appOf("t('app.booking.feedTitel'); t('app.booking.reminder');\n");
    const result = await x(root, ['i18n', 'sync', 'en']);
    expect(result.ok).toBe(false);
    expect(result.findings?.map((finding) => finding.at)).toEqual(['app/strings.ts:1']);
    const text = await catalogText(root);
    expect(text).not.toContain('feedTitel');
    expect(text).toContain('⟦app.booking.reminder⟧');
  });

  test('two real keys two edits apart are no misspelling', async () => {
    const root = await appOf("t('nav.signUp');\n", { en: { nav: { signIn: 'Sign in' } } });
    expect((await x(root, ['i18n', 'sync', 'en'])).ok).toBe(true);
    expect(await catalogText(root)).toContain('⟦nav.signUp⟧');
  });
});
