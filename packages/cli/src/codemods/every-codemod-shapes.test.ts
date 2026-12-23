// The whole list over each app of `every-codemod-fixture.ts`, written every way `APP_SHAPES` names:
// in a function, behind a condition, with tabs, double quotes or CRLF. What a codemod writes parses,
// and the app's own Biome finds nothing in it that it did not find before: an edit that lands a
// declaration behind an `if` or a line at the wrong indentation is red here, whoever wrote it.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp and no recursive remove.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { exec } from '../exec';
import { names } from '../templates/naming';
import { repoFiles } from '../templates/scaffold-repo';
import { type Codemod, memoryCodemodApp } from './codemod';
import { runCodemods } from './engine';
import { APP_SHAPES, appFor, MOVED, offline, shaped } from './every-codemod-fixture';
import { CODEMODS } from './index';

interface Gap {
  readonly shapes: readonly string[];
  readonly why: string;
}

/** What stays wrong, by codemod and shape, with why. A row whose shape came right is red too. */
const GAPS: Readonly<Record<string, Gap>> = {
  'theme-toggle-mount-over': {
    shapes: ['behind a condition', 'with tabs', 'with double quotes'],
    why: 'by its rule: a toggle that is not x new’s text is the app’s, and works as it stands',
  },
  'solid-2-budgets': {
    shapes: ['in a function', 'with tabs', 'with double quotes'],
    why: 'by its rule: it knows a shipped budget block by its hash, any other is the author’s',
  },
};

type Files = Readonly<Record<string, string>>;

interface Case {
  readonly id: string;
  readonly shape: string;
  /** Where its files stand under `before/` and `after/`: `<shape>/<codemod>/<variant>`. */
  readonly dir: string;
  readonly edited: readonly string[];
  files: Files;
}

/** One finding of Biome's JSON report, as far as this reads it. */
interface Finding {
  readonly category: string;
  readonly message: string;
  readonly location: { readonly path: string; readonly start: { readonly line: number } };
}

const BIOME_BIN = join(import.meta.dir, '../../../../node_modules/.bin/biome');
/** The files `x new`'s lint lays out; YAML, Markdown and dotenv have no formatter there. */
const LAID_OUT = /\.(?:tsx?|json)$/;
const SHAPES = Object.entries(APP_SHAPES);
/** A nested `biome.json` would be read as a config of the tree rather than checked as a file. */
const onDisk = (path: string): string => path.replace(/^biome\.json$/, 'biome.app.json');

const scaffoldBiome = (): Record<string, unknown> => {
  const file = repoFiles(names('shop'), '33.1.0', true).find((one) => one.path === 'biome.json');
  const config = JSON.parse(String(file?.contents)) as Record<string, unknown>;
  // The one key that needs a git checkout to resolve, and a temp directory is none.
  delete config['vcs'];
  return config;
};

/** The scaffold's config with one shape's settings over it: what that app's own file holds. */
function configOf(shape: string): Record<string, unknown> {
  const config = structuredClone(scaffoldBiome());
  const merge = (into: Record<string, unknown>, from: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(from)) {
      const held = into[key];
      if (typeof held === 'object' && held !== null && typeof value === 'object') {
        merge(held as Record<string, unknown>, value as Record<string, unknown>);
      } else into[key] = value;
    }
  };
  merge(config, { ...APP_SHAPES[shape]?.biome });
  return config;
}

async function hop(codemod: Codemod, files: Files) {
  const app = memoryCodemodApp({ ...files });
  const codemods = [offline(codemod)];
  const input = { app, codemods, from: '0.0.0', to: '999.0.0', dryRun: false };
  const { applied } = await runCodemods(input);
  return {
    after: app.files,
    changed: applied.flatMap((one) => one.changed),
    skipped: applied.flatMap((one) => one.skipped),
  };
}

/** Every codemod's app in every shape that applies to the files it edits. */
async function casesOf(codemod: Codemod): Promise<readonly Case[]> {
  const { id } = codemod;
  const files = appFor(id) ?? {};
  const { changed } = await hop(codemod, files);
  const edited = changed.filter((path) => path in files && LAID_OUT.test(path));
  const cases: Case[] = [];
  for (const [index, [name, shape]] of SHAPES.entries()) {
    const apps: Files[] = shape.rewrite === undefined && edited.length > 0 ? [files] : [];
    if (shape.rewrite !== undefined) {
      for (const path of edited) {
        const texts = await shaped(shape, path, files[path] ?? '');
        apps.push(...texts.map((text) => ({ ...files, [path]: text })));
      }
    }
    apps.forEach((app, variant) => {
      const dir = `shape-${index}/${id}/${variant}`;
      cases.push({ id, shape: name, dir, edited, files: app });
    });
  }
  return cases;
}

let root = '';
let cases: readonly Case[] = [];
/** What each case came to, by its directory. */
const wrong = new Map<string, readonly string[]>();

const biome = (cwd: string, ...flags: readonly string[]) =>
  exec([BIOME_BIN, 'check', '--config-path', join(root, 'config'), ...flags, '.'], { cwd });

/** `Map.groupBy` is ES2024, past the lib this repo compiles against. */
function grouped(
  list: readonly Finding[],
  keyOf: (one: Finding) => string,
): ReadonlyMap<string, readonly Finding[]> {
  const out = new Map<string, Finding[]>();
  for (const one of list) out.set(keyOf(one), [...(out.get(keyOf(one)) ?? []), one]);
  return out;
}

/** Biome's findings over one tree, by case directory. */
async function findings(tree: string): Promise<ReadonlyMap<string, readonly Finding[]>> {
  const report = await biome(join(root, tree), '--reporter=json', '--max-diagnostics=none');
  const { diagnostics, summary } = JSON.parse(report.stdout) as {
    readonly diagnostics: readonly Finding[];
    readonly summary: { readonly unchanged: number };
  };
  // A tree Biome declined to walk has no findings either.
  expect(summary.unchanged).toBeGreaterThanOrEqual(cases.length);
  // Every severity: a hint over text the app never wrote is noise in each of its lint runs.
  return grouped(diagnostics, (one) => one.location.path.split('/').slice(0, 3).join('/'));
}

/** What `after` holds that `before` did not, one entry per finding too many of a category. */
function added(before: readonly Finding[], after: readonly Finding[]): readonly string[] {
  const known = grouped(before, (one) => one.category);
  return [...grouped(after, (one) => one.category)].flatMap(([category, found]) =>
    found
      .slice(known.get(category)?.length ?? 0)
      .map(
        (one) => `${category}: ${one.location.path}:${one.location.start.line} — ${one.message}`,
      ),
  );
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'x-codemod-shapes-'));
  const overrides = SHAPES.flatMap(([, shape], index) =>
    shape.biome === undefined ? [] : [{ includes: [`**/shape-${index}/**`], ...shape.biome }],
  );
  const config = scaffoldBiome();
  config['overrides'] = [...(config['overrides'] as readonly unknown[]), ...overrides];
  await Bun.write(join(root, 'config/biome.json'), JSON.stringify(config));

  cases = (await Promise.all(CODEMODS.map(casesOf))).flat();
  for (const { dir, edited, files } of cases) {
    for (const path of edited) {
      await Bun.write(join(root, 'before', dir, onDisk(path)), files[path] ?? '');
    }
  }
  // Laid out and its imports sorted, as an app whose lint is green holds it. Its lint rules are
  // compared, not fixed: a fixture is a fragment, and leaves names unused.
  await biome(join(root, 'before'), '--write', '--linter-enabled=false');

  const silent: Record<string, string[]> = {};
  for (const one of cases) {
    const files: Record<string, string> = { ...one.files };
    for (const path of one.edited) {
      files[path] = await Bun.file(join(root, 'before', one.dir, onDisk(path))).text();
    }
    if (!one.edited.includes('biome.json')) {
      files['biome.json'] = JSON.stringify(configOf(one.shape));
    }
    const codemod = CODEMODS.find((each) => each.id === one.id) as Codemod;
    const { after, changed, skipped } = await hop(codemod, files);
    if (changed.length + skipped.length === 0)
      silent[one.dir] = ['silent: nothing changed, nothing listed'];
    // A file it created is the template's own text, laid out as the template spells it.
    for (const path of new Set([...one.edited, ...(MOVED[one.id] ?? [])])) {
      const text = LAID_OUT.test(path) ? after[path] : undefined;
      if (text !== undefined) await Bun.write(join(root, 'after', one.dir, onDisk(path)), text);
    }
  }
  const [before, after] = [await findings('before'), await findings('after')];
  for (const { dir } of cases) {
    const held = before.get(dir) ?? [];
    // An app is a file its own tools read: over anything else a clean result proves nothing.
    const broken = held.filter((one) => one.category === 'parse');
    wrong.set(dir, [
      ...broken.map((one) => `the fixture does not parse: ${one.message}`),
      ...(silent[dir] ?? []),
      ...added(held, after.get(dir) ?? []),
    ]);
  }
}, 120_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('unit · every codemod, over an app written another way', () => {
  test.each(CODEMODS.map((codemod) => [codemod.id]))(
    '%s: it parses, Biome finds nothing new, and a file it leaves is listed',
    (id) => {
      const mine = cases.filter((one) => one.id === id);
      const problems = mine.flatMap((one) =>
        (wrong.get(one.dir) ?? ['never judged']).map((what) => `${one.shape} — ${what}`),
      );
      const gap = GAPS[id]?.shapes ?? [];
      expect(problems.filter((what) => !gap.some((name) => what.startsWith(name)))).toEqual([]);
      expect(gap.filter((name) => !problems.some((what) => what.startsWith(name)))).toEqual([]);
    },
  );
});
