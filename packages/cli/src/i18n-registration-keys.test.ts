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

/** `nav.about` written into a nested catalog file, as an author does it. */
async function writeKey(root: string, file: string, key: string, value: string): Promise<void> {
  const path = join(root, file);
  const tree = (await Bun.file(path).json()) as Record<string, unknown>;
  const parts = key.split('.');
  let node = tree;
  for (const part of parts.slice(0, -1)) {
    node[part] ??= {};
    node = node[part] as Record<string, unknown>;
  }
  node[parts.at(-1) ?? key] = value;
  await Bun.write(path, json(tree));
}

const lineAt = async (root: string, file: string, line: string): Promise<string> =>
  (await Bun.file(join(root, file)).text()).split('\n')[Number(line) - 1] ?? '';

/** Do what a fix leads with: its `x i18n …` commands, or its edit, at the line it names. */
async function follow(root: string, fix: string): Promise<void> {
  const replace = /^edit ([^\s:]+):(\d+) — replace "([^"]+)" with the string/.exec(fix);
  if (replace !== null) {
    const [, file = '', line = '', from = ''] = replace;
    expect(await lineAt(root, file, line)).toContain(from);
    const path = join(root, file);
    await Bun.write(path, (await Bun.file(path).text()).replace(from, 'A real string'));
    return;
  }
  const add = /^edit ([^\s:]+):(\d+) — add "([^"]+)" \(nested, as "([^"]+)" on this line is\)/.exec(
    fix,
  );
  if (add !== null) {
    const [, file = '', line = '', key = '', near = ''] = add;
    expect(await lineAt(root, file, line)).toContain(`"${near.split('.').at(-1)}": `);
    await writeKey(root, file, key, 'A real string');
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

  const SLIPS = [
    ['two letters swapped', 'app.booking.feedTitel', 'app.booking.feedTitle'],
    ['a letter dropped', 'app.booking.remider', 'app.booking.reminder'],
    ['a letter added', 'app.boooking.empty', 'app.booking.empty'],
    ['another letter', 'app.booking.remimder', 'app.booking.reminder'],
    ['a capital lost', 'app.booking.feedtitle', 'app.booking.feedTitle'],
  ] as const;
  const DEFINED = { en: { app: { booking: { ...EN.app.booking, reminder: 'See you soon' } } } };

  test.each(SLIPS)(
    '%s: named at its call, beside the key it is close to and its text',
    async (_name, typed, meant) => {
      const root = await appOf(`// a page\nconst title = t('${typed}');\n`, DEFINED);
      const [finding, ...rest] = await missing(root);
      expect(rest).toEqual([]);
      expect(finding?.at).toBe('app/strings.ts:2');
      const text = loadCatalog(DEFINED.en)[meant] ?? expect.unreachable('not defined');
      expect(finding?.cause).toContain(`"${meant}"`);
      expect(finding?.cause).toContain(`"${text}"`);
      // The other reading, for whoever compares the two strings and finds one: also one step.
      expect(finding?.fix).toContain(`write "${meant}" at app/strings.ts:2`);
      await Bun.write(join(root, 'app/strings.ts'), `const title = t('${meant}');\n`);
      expect(await missing(root)).toEqual([]);
    },
  );

  test('close to a key only another locale holds: the fix claims nothing of the file without it', async () => {
    const { empty, feedTitle } = EN.app.booking;
    const root = await appOf("t('app.booking.feedTitel');\n", {
      en: { app: { booking: { empty } } },
      es: { app: { booking: { empty, feedTitle } } },
    });
    const [finding] = await missing(root);
    expect(finding?.cause).toContain(
      `"app.booking.feedTitle" is one slip away: it reads "Bookings"`,
    );
    expect(finding?.fix).toStartWith(
      'edit packages/i18n/catalogs/en.json:1 — add "app.booking.feedTitel" (nested) with the string',
    );
  });

  // Replacing the key put another key's text on the page and removed the finding: nobody was left
  // to tell. What the fix leads with writes the reader's string, whichever the author meant.
  test.each(SLIPS)(
    '%s: the fix as it leads loses no text, and is one step',
    async (_name, typed) => {
      const call = `t('${typed}');\n`;
      const root = await appOf(call, DEFINED);
      expect(await followToGreen(root)).toHaveLength(1);
      expect(await Bun.file(join(root, 'app/strings.ts')).text()).toBe(call);
      const after = loadCatalog(JSON.parse(await catalogText(root)));
      expect(after).toEqual({ ...loadCatalog(DEFINED.en), [typed]: 'A real string' });
    },
  );

  // 33.2.0 wrote every one of these, and so does this: a new key is not a typo of its neighbour.
  test.each([
    ['app.faq.q1', 'app.faq.q2'],
    ['tour.step1', 'tour.step3'],
    ['plan.tier1', 'plan.tier10'],
    ['plan.note', 'plan.note2'],
    ['usage.limit100000', 'usage.limit1000000'],
    ['nav.posts', 'nav.post'],
    ['nav.postTitle', 'nav.postsTitle'],
    ['size.s', 'size.m'],
    ['mail.from', 'mail.form'],
    ['switch.on', 'switch.in'],
    ['app.save', 'app.saved'],
    ['posts.created', 'posts.creates'],
    ['invite.members', 'invite.member'],
    ['shop.place', 'shop.plane'],
    ['shop.price', 'shop.prize'],
    ['row.later', 'row.latter'],
    ['nav.signIn', 'nav.signUp'],
  ])('%s is defined and %s is new: sync writes it, green', async (defined, fresh) => {
    const root = await appOf(`t('${defined}'); t('${fresh}');\n`, { en: {} });
    await writeKey(root, 'packages/i18n/catalogs/en.json', defined, 'Defined');
    const result = await x(root, ['i18n', 'sync', 'en']);
    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
    expect(await catalogText(root)).toContain(`⟦${fresh}⟧`);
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
});
