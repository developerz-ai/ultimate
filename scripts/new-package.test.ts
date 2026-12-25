// The scaffolder had no test at all, and it shipped two defects a test would have caught on the
// first run: a boundary doc derived from the tier TABLE (which a package being created is not in
// yet), and a `--tier` parsed with no guard.

import { describe, expect, test } from 'bun:test';
// why: a temporary directory to scaffold into; Bun ships no mkdtemp, rm or path API.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PACKAGE_FILES } from '@ultimat3/cli';
import { errorDocsUrl } from '@ultimat3/core';
import { writeGenerated } from '../packages/cli/src/write-generated';
import { checkDocTestPaths } from './doc-test-paths';
import { registerIn } from './lib/error-code-plan';
import { allowedTiersFor, TIERS } from './lib/tiers';
import {
  nameProblem,
  packageTemplates,
  TIER_NUMBERS,
  tierProblem,
  unknownTemplateFinding,
  withPackageReference,
} from './new-package';
import { frontFindingsFor, WIKI_ROOT } from './package-front';

const fileNamed = (name: string, tier: number, path: string): string => {
  const file = packageTemplates(name, tier, 'one line').find((entry) => entry.path === path);
  if (file === undefined) expect.unreachable(`no ${path} in the templates`);
  return file.contents;
};

describe('unit · a scaffolded package opens its npm page the way the gate asks', () => {
  // `scripts/package-front.ts` refuses a publishable package with no keywords or whose README's
  // first screen lacks an install line, an example and its wiki page — so the scaffold writes them.
  test('its README and package.json pass the npm-page rule on the day they are written', () => {
    const manifest = JSON.parse(fileNamed('widgets', 1, 'package.json')) as Record<string, unknown>;
    const pkg = {
      dir: 'widgets',
      name: '@ultimat3/widgets',
      readme: fileNamed('widgets', 1, 'README.md'),
      manifest,
    };
    expect(frontFindingsFor(pkg, {})).toEqual([]);
    expect(manifest['homepage']).toBe(WIKI_ROOT);
  });
});

describe('unit · a scaffolded package hands its reader a test command that runs only its tests', () => {
  // It wrote `bun test` — run from the root, every suite in the repo; a bare `packages/<name>` is
  // a substring filter that also runs `examples/dummy/packages/<name>`. The page rule judges it.
  test('its CLAUDE.md names the package path, anchored with ./', () => {
    const page = fileNamed('widgets', 1, 'CLAUDE.md');
    expect(page).toContain('`bun test ./packages/widgets/`');
    expect(checkDocTestPaths([{ path: 'packages/widgets/CLAUDE.md', text: page }])).toEqual([]);
  });
});

describe('unit · a scaffolded package documents its OWN boundary', () => {
  // `allowedTiersFor(name)` resolved through `tierOf('widgets')` -> UNLISTED_TIER (6), so every
  // scaffolded package's CLAUDE.md said "May import tiers 0-5" whatever `--tier` asked for — and
  // an agent following it would import @ultimat3/render from a tier-1 package.
  test('the allowed range comes from the tier given, not from the package name', () => {
    expect(fileNamed('widgets', 1, 'CLAUDE.md')).toContain('Tier 1. May import tiers 0-0.');
    expect(fileNamed('widgets', 3, 'CLAUDE.md')).toContain('Tier 3. May import tiers 0-2.');
    expect(fileNamed('widgets', 1, 'README.md')).toContain('Tier 1. May import tiers 0-0 only');
    expect(fileNamed('widgets', 0, 'CLAUDE.md')).toContain('May import tiers 0-0');
  });

  test('the range agrees with the table every other check reads', () => {
    for (const tier of TIER_NUMBERS) {
      expect(fileNamed('widgets', tier, 'CLAUDE.md')).toContain(
        `Tier ${tier}. May import tiers ${allowedTiersFor(tier)}.`,
      );
    }
  });

  test('every contract file the package-shape step demands is emitted', () => {
    const paths = packageTemplates('widgets', 1, 'one line').map((file) => file.path);
    for (const required of PACKAGE_FILES) expect(paths).toContain(required);
    expect(paths).toContain('LICENSE');
  });

  test('its AGENTS.md is a link to the CLAUDE.md written just before it', () => {
    const files = packageTemplates('widgets', 1, 'one line');
    const at = files.findIndex((file) => file.path === 'AGENTS.md');
    expect(files[at]?.link).toBe('CLAUDE.md');
    expect(files[at - 1]?.path).toBe('CLAUDE.md');
  });

  test('where Windows refuses a link, its AGENTS.md names the CLAUDE.md, never repeats it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'new-package-link-'));
    try {
      const refused = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      for (const file of packageTemplates('widgets', 1, 'one line')) {
        if (!file.path.endsWith('.md')) continue;
        await writeGenerated(dir, file, {
          platform: 'win32',
          link: () => Promise.reject(refused),
        });
      }
      // What git writes for a link without `core.symlinks`, and what the link's check accepts there.
      expect(await Bun.file(join(dir, 'AGENTS.md')).text()).toBe('CLAUDE.md');
      expect(await Bun.file(join(dir, 'CLAUDE.md')).text()).toContain('@ultimat3/widgets');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * The `docs:` line is the assertion that CHANGED, and it changed because it was wrong: this
   * template wrote `https://ultimate.dev/errors/<code>` into every package it ever scaffolded and
   * that host answers 404. `UltimateError`'s constructor resolves the registered descriptor, whose
   * default is `errorDocsUrl` — so the correct template emits no `docs:` at all, and a test
   * pinning the old one was pinning the defect.
   */
  test('the scaffolded error class carries a namespaced code and NO docs url', () => {
    const errors = fileNamed('widget-set', 1, 'src/errors.ts');
    expect(errors).toContain("'X_WIDGET_SET_INVALID'");
    expect(errors).toContain('extends UltimateError');
    expect(errors).not.toMatch(/ultimate\.dev(?![\w-])/);
    // The CONSTRUCTOR call, not the word: the file's own header explains why the line is absent,
    // and asserting the word never appears would forbid it saying so.
    expect(errors).not.toContain("docs: '");
  });

  /**
   * Run, not read: the emitted registration is what gives the class its docs page. Without
   * `owner: 'framework'` a registered code links nothing, so the class carrying no `docs:` would
   * carry no link at all. A child process, so the code never lands in this one's registry.
   */
  test('the emitted registration links the scaffolded error to its framework docs page', () => {
    const errors = fileNamed('widget-set', 1, 'src/errors.ts');
    expect(errors).toContain("\n  { owner: 'framework' },\n);\n");
    const probe = `${errors}\nconsole.log(JSON.stringify(new WidgetSetInvalidError({ cause: 'c', fix: 'x help' }).docs));\n`;
    const run = Bun.spawnSync([process.execPath, '-e', probe], {
      cwd: import.meta.dir,
      timeout: 30_000,
    });
    expect(run.stderr.toString()).toBe('');
    expect(JSON.parse(run.stdout.toString())).toBe(errorDocsUrl('X_WIDGET_SET_INVALID'));
  });
});

/**
 * A scaffolded package got a `tsconfig.json` and no line in the root solution, so `tsc -b` — the
 * `typecheck` step's whole implementation — compiled every project the root REFERENCES and walked
 * past the new one. The same hole `scripts/` itself sat in: a workspace outside the build graph
 * typechecks nowhere, and nothing said so.
 */
describe('unit · a scaffolded package joins the root build graph', () => {
  const root = (...paths: readonly string[]): string =>
    `${JSON.stringify({ files: [], references: paths.map((path) => ({ path })) }, null, 2)}\n`;

  test('the new package is added to the root references, in sorted order', () => {
    const next = withPackageReference(root('./packages/core', './scripts'), 'jobs') ?? '';
    expect(JSON.parse(next)).toEqual({
      files: [],
      references: [{ path: './packages/core' }, { path: './packages/jobs' }, { path: './scripts' }],
    });
    // Two spaces and a trailing newline, so re-scaffolding never shows up as a whitespace diff.
    expect(next).toBe(root('./packages/core', './packages/jobs', './scripts'));
  });

  test('an entry that is already there is left exactly as it was', () => {
    const source = root('./packages/core');
    expect(withPackageReference(source, 'core')).toBe(source);
  });

  // `checkRootReferences` reads all three spellings as one project, so a `===` on the canonical
  // one appended a second entry for a package the gate already reports as referenced — two rows
  // for one project, and a scaffolder that "fixed" a finding nobody had.
  test('an entry spelled another legal way is still the same project', () => {
    for (const spelling of ['packages/core', './packages/core/', 'packages/core/']) {
      const source = root(spelling);
      expect(withPackageReference(source, 'core')).toBe(source);
    }
  });

  test('a root config this cannot parse is returned untouched, never half-rewritten', () => {
    expect(withPackageReference('{ "references": [ // a comment\n]}', 'jobs')).toBeUndefined();
    expect(withPackageReference(JSON.stringify({ files: [] }), 'jobs')).toBeUndefined();
  });
});

describe('unit · --tier is a tier or a refusal', () => {
  // `--tier abc` was `Number.parseInt`'d to NaN and written into the docs as "Tier NaN".
  test('a non-numeric or out-of-table tier is refused', () => {
    expect(tierProblem('abc', 'seo')).toContain('not one of');
    expect(tierProblem('9', 'seo')).toContain('not one of');
    expect(tierProblem('1.5', 'seo')).toContain('not one of');
    expect(tierProblem('', 'seo')).toContain('not one of');
  });

  test('every tier in the table passes, and an absent flag is not a problem for a listed name', () => {
    for (const tier of Object.keys(TIERS)) expect(tierProblem(tier, 'brand-new')).toBeUndefined();
    expect(tierProblem(undefined, 'seo')).toBeUndefined();
    expect(tierProblem(undefined, 'create-ultimate')).toBeUndefined();
  });

  // No `--tier` for a package in no table resolved to `UNLISTED_TIER` (6): a scaffold whose own
  // CLAUDE.md said "may import tiers 0-5", which is every package in the framework.
  test('a name in no tier table must state its tier', () => {
    expect(tierProblem(undefined, 'brand-new')).toContain('--tier is required');
  });
});

describe('unit · the name is a package directory, nothing else', () => {
  // `../../x` was joined under `packages/` and written wherever it resolved.
  test('a path, an upper-case or a non-kebab name is refused', () => {
    for (const name of [
      '../../x',
      'a/b',
      'Seo',
      'seo_two',
      '-seo',
      'seo-',
      'seo--two',
      '1seo',
      '',
    ]) {
      expect(nameProblem(name)).toContain('kebab-case');
    }
  });

  test('every package in the table is a legal name, and so is a new kebab-case one', () => {
    for (const name of [...Object.values(TIERS).flat(), 'create-ultimate', 'i18n', 'brand-new']) {
      expect(nameProblem(name)).toBeUndefined();
    }
  });
});

describe('unit · the emitted package.json is the manifest every other package has', () => {
  const manifest = (): Record<string, unknown> =>
    JSON.parse(fileNamed('widgets', 1, 'package.json')) as Record<string, unknown>;
  const withDescription = (description: string): Record<string, unknown> => {
    const file = packageTemplates('widgets', 1, description).find(
      (entry) => entry.path === 'package.json',
    );
    return JSON.parse(file?.contents ?? '') as Record<string, unknown>;
  };

  // It wrote `>=1.3.0` while every other manifest said `>=1.4.2`, and `bun-pin.test.ts` needs one
  // series — a scaffolded package was a red gate the moment it existed.
  test('engines.bun is the floor the root manifest declares', async () => {
    const root = (await Bun.file(`${import.meta.dir}/../package.json`).json()) as {
      engines: { bun: string };
    };
    expect((manifest()['engines'] as { bun: string }).bun).toBe(root.engines.bun);
  });

  // `--description 'the "fast" one'` was interpolated raw: invalid JSON, so the next install died.
  test('a description with quotes, backslashes or a newline is still valid JSON, verbatim', () => {
    for (const description of ['the "fast" one', 'a \\ path', 'two\nlines', "it's 'quoted'"]) {
      expect(withDescription(description)['description']).toBe(description);
    }
  });
});

describe('unit · the scaffolded errors.ts is a shape new-error-code can add to', () => {
  // The template had no TITLES object and no registerErrorCodes, so the generator refused a package
  // the scaffolder had just written: "register it by hand" as the first thing to do with a new package.
  test('registerIn adds a code to the array and the titles, and the result transpiles', () => {
    const source = fileNamed('widget-set', 1, 'src/errors.ts');
    const out = registerIn(source, 'packages/widget-set/src/errors.ts', {
      code: 'X_WIDGET_SET_EMPTY',
      pkg: 'widget-set',
      title: 'a widget set with no widgets',
      cause: 'c',
      fix: 'f',
    });
    expect(out).toContain("  'X_WIDGET_SET_EMPTY',\n] as const;");
    expect(out).toContain("  X_WIDGET_SET_EMPTY: 'a widget set with no widgets',\n};");
    expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(out)).not.toThrow();
  });

  test('it registers the title it declares', () => {
    const source = fileNamed('widget-set', 1, 'src/errors.ts');
    expect(source).toContain('registerErrorCodes(');
    expect(source).toContain('WIDGET_SET_ERROR_TITLES');
  });
});

describe('unit · an --only naming no template', () => {
  // The fix joined every template with `|`, so `--only README.md|CLAUDE.md|…` pasted as a PIPELINE:
  // `CLAUDE.md` and every later path ran as a command.
  test('its fix names one template to fill, and its cause lists the rest', () => {
    const all = packageTemplates('widgets', 1, 'one line');
    const finding = unknownTemplateFinding('widgets', 'READ.md', all);
    expect(finding.code).toBe('X_CLI_BAD_FLAG');
    expect(finding.fix).toBe(`bun run scripts/new-package.ts widgets --only ${all[0]?.path}`);
    expect(finding.fix).not.toMatch(/[|;&]/);
    for (const file of all) expect(finding.cause).toContain(file.path);
    expect(finding.cause).toContain('--only READ.md');
  });
});
