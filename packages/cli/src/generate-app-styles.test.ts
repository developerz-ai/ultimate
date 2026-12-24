// An app formats its source its own way, and `x g` reads that source back: which columns a slice
// has, which org rule its policy holds, which import is already there. So every generator is run
// over ONE app written in several styles, and what it leaves must be the same program each time.
// Read as "4 spaces and single quotes", the other styles got `title` for an entity with no title,
// a second import of a name already imported, or grants nobody was told were missing.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, mkdir, symlink or recursive remove: a throwaway app root is node:fs's.
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path API: nothing native joins a path.
import { join } from 'node:path';
import { REQUIRED_BUN } from './app-root';
import { generateCommand } from './cmd-generate';
import { writeNewApp } from './cmd-new';
import type { CommandContext } from './command';
import { exec } from './exec';
import { parseArgs } from './parse';
import { SPECS } from './registry';

const REPO = join(import.meta.dir, '../../..');
const BIOME = join(REPO, 'node_modules/.bin/biome');
const FRAMEWORK = join(import.meta.dir, '../node_modules/@ultimat3');

/** Each style as the app's own `biome.json` states it, over the one `x new` writes. */
const STYLES: Readonly<Record<string, { formatter: object; javascript: object }>> = {
  'Biome’s own defaults: tabs, double quotes, 80 columns': {
    formatter: { indentStyle: 'tab', lineWidth: 80 },
    javascript: { quoteStyle: 'double', semicolons: 'always', trailingCommas: 'all' },
  },
  'no semicolons, no trailing commas, bare arrow parameters': {
    formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
    javascript: {
      quoteStyle: 'single',
      semicolons: 'asNeeded',
      trailingCommas: 'none',
      arrowParentheses: 'asNeeded',
    },
  },
  '4 spaces, double quotes and lines wrapped at 60': {
    formatter: { indentStyle: 'space', indentWidth: 4, lineWidth: 60 },
    javascript: { quoteStyle: 'double', semicolons: 'always', trailingCommas: 'all' },
  },
};

/** One run per generator that reads what an earlier one, or the author, wrote. */
const RUNS: readonly string[] = [
  'resource invoice number:text amount:money --admin',
  'resource widget',
  'action close --feature invoice',
  'mutator rename --feature invoice',
  'query recent --feature invoice',
  'job sweep --feature invoice',
  'task nightly --feature invoice',
  'cron-job digest --feature invoice',
  'policy refund --feature invoice',
  'entity payment memo:text --feature invoice',
  'backfill tidy --feature widget',
  'export-rows out --feature widget',
  'invite',
  'sign-in --oidc corp-sso',
];

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const format = async (root: string, style: { formatter: object; javascript: object }) => {
  const held: Record<string, unknown> = JSON.parse(await Bun.file(join(root, 'biome.json')).text());
  const config = {
    ...held,
    formatter: style.formatter,
    javascript: { formatter: style.javascript },
  };
  await Bun.write(join(root, 'biome.json'), JSON.stringify(config));
  const run = await exec([BIOME, 'format', '--write', '--config-path=.', '.'], { cwd: root });
  expect(run.ok, run.stderr).toBe(true);
};

const CANONICAL = {
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { quoteStyle: 'single', semicolons: 'always', trailingCommas: 'all' },
};

/**
 * Layout aside: what two spellings of one program share once both are formatted alike. A literal
 * wrapped at a narrow width stays wrapped, and gains the separator its last member had none of.
 */
const programOf = (source: string): string =>
  source.replace(/\s+/g, '').replace(/,(?=[)\]}])|;(?=\})/g, '');

let scaffold: Promise<string> | undefined;
const freshApp = async (): Promise<string> => {
  scaffold ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'x-styles-base-'));
    roots.push(dir);
    await writeNewApp(dir, { name: 'shop', example: true });
    return dir;
  })();
  const base = await scaffold;
  const root = await mkdtemp(join(tmpdir(), 'x-styles-'));
  roots.push(root);
  await cp(base, root, { recursive: true, verbatimSymlinks: true });
  await mkdir(join(root, 'node_modules/.bin'), { recursive: true });
  await symlink(FRAMEWORK, join(root, 'node_modules/@ultimat3'));
  await symlink(BIOME, join(root, 'node_modules/.bin/biome'));
  return root;
};

interface Grown {
  /** `<command>: ok` or its finding codes, in order. */
  readonly verdicts: readonly string[];
  readonly files: ReadonlyMap<string, string>;
}

const grown = async (style: { formatter: object; javascript: object }): Promise<Grown> => {
  const root = await freshApp();
  await format(root, style);
  const verdicts: string[] = [];
  for (const line of RUNS) {
    const ctx: CommandContext = {
      args: parseArgs(['g', ...line.split(' ')], SPECS),
      cwd: root,
      runner: exec,
      env: {},
      bunVersion: REQUIRED_BUN,
    };
    const codes = await generateCommand.run(ctx).then(
      (result) => (result.findings ?? []).map((finding) => finding.code).join(', '),
      (error: unknown) => String(error),
    );
    verdicts.push(`${line}: ${codes === '' ? 'ok' : codes}`);
  }
  await format(root, CANONICAL);
  const files = new Map<string, string>();
  for await (const path of new Bun.Glob('{apps,packages}/**/*.{ts,tsx}').scan({ cwd: root })) {
    files.set(path, programOf(await Bun.file(join(root, path)).text()));
  }
  return { verdicts, files };
};

let expected: Promise<Grown> | undefined;

describe('unit · x g writes the same program into an app of any style', () => {
  for (const [name, style] of Object.entries(STYLES)) {
    test(`${name}`, async () => {
      expected ??= grown(CANONICAL);
      const want = await expected;
      const got = await grown(style);
      expect(got.verdicts).toEqual([...want.verdicts]);
      expect([...got.files.keys()].sort()).toEqual([...want.files.keys()].sort());
      const differing = [...want.files].filter(([path, text]) => got.files.get(path) !== text);
      expect(differing.map(([path]) => path).sort()).toEqual([]);
    }, 240_000);
  }
});
