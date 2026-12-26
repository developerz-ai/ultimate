// The scaffolded app icon is the one source `@ultimat3/pwa` derives every install icon from. It
// has to be bytes `@ultimat3/core`'s image pipeline can actually decode — the pipeline reads PNG
// and JPEG only — so these tests pin the shape a silent regression would otherwise break quietly:
// an app that scaffolds with an icon nothing can ever turn into `/icons/icon-192.png`.

import { describe, expect, test } from 'bun:test';
// why: `node:fs`/`node:os` — Bun has no temp-directory API; `node:path` — no Bun path joiner.
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { decodeImage, probeImage, stripComments } from '@ultimat3/core';
import type { NestedCatalog } from '@ultimat3/i18n';
import { catalogKeys, defineCatalogs, loadCatalog } from '@ultimat3/i18n';
import { BuiltinImagePipeline } from '@ultimat3/pwa';
import { REQUIRED_BUN } from './app-root';
import { renderHelp } from './cmd-help';
import { appNamePath, newCommand, planNewApp, writeNewApp } from './cmd-new';
import type { CommandContext } from './command';
import { AppNameIsPathError, MissingPositionalError } from './errors';
import { exec } from './exec';
import { MIGRATIONS_DIR } from './migrations';
import { NAMED_BROWSER } from './named-browser-fixture';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import { icon } from './templates/scaffold-icon';
import { belongsToType } from './test-select';
import { parseVerifyFloor, VERIFY_FLOOR_FILE } from './verify-floor';

/** The scaffolded bytes, proven to be bytes — `contents` is `string | Uint8Array`. */
function iconBytes(): Uint8Array {
  const file = planNewApp({ name: 'demo-app', example: false }).find(
    (candidate) => candidate.path === 'apps/web/site/icon.png',
  );
  expect(file).toBeDefined();
  const contents = file?.contents;
  expect(contents).toBeInstanceOf(Uint8Array);
  return contents instanceof Uint8Array ? contents : new Uint8Array();
}

describe('unit · x new · scaffolded icon', () => {
  test('emits apps/web/site/icon.png, never the old icon.svg', () => {
    const paths = planNewApp({ name: 'demo-app', example: false }).map((file) => file.path);
    expect(paths).toContain('apps/web/site/icon.png');
    expect(paths).not.toContain('apps/web/site/icon.svg');
  });

  // The load-bearing assertion: this is what proves the source icon is decodable by the pipeline
  // that @ultimat3/pwa feeds it through — a byte-for-byte guarantee `.svg` could never make.
  test('the icon is a real, pipeline-decodable 1024x1024 PNG', () => {
    const info = probeImage(iconBytes());
    expect(info.format).toBe('png');
    expect(info.width).toBe(1024);
    expect(info.height).toBe(1024);
  });

  // The end of the chain: scaffolded source -> pwa's pipeline -> the exact PNG the generated web
  // manifest names. A source the pipeline cannot decode fails here, not on an install nobody watches.
  test('the icon bytes survive a BuiltinImagePipeline resize to 192x192', async () => {
    const png = await new BuiltinImagePipeline().resize(iconBytes(), { size: 192, padding: 0.1 });
    expect(probeImage(png)).toMatchObject({ format: 'png', width: 192, height: 192 });
  });

  test('icon() is deterministic: the same bytes on every call', () => {
    expect(icon()).toEqual(icon());
  });

  // Enforced rather than commented (axiom 3). The CLI cannot reach `@ultimat3/ui`'s colour roles —
  // both are tier 5 — so the one honest placeholder is no colour at all: a grey level on all three
  // channels. A palette value pasted in here fails this test instead of surviving to a review.
  test('the mark is greyscale on a transparent canvas — no palette value to drift from', () => {
    const raster = decodeImage(iconBytes());
    const at = (x: number, y: number): readonly number[] => {
      const i = (y * raster.width + x) * 4;
      return [...raster.pixels.slice(i, i + 4)];
    };

    const [r, g, b, a] = at(raster.width / 2, raster.height / 2);
    expect([g, b]).toEqual([r, r]);
    expect(a).toBe(255);
    // The maskable safe zone stops short of the edge, so the corner is canvas, not mark.
    expect(at(0, 0)[3]).toBe(0);
  });
});

describe('unit · x new · x db gen is the only writer of packages/db/migrations', () => {
  // Two errors used to refuse each other on a pristine scaffold: `x db migrate` answered `X_DB_DRIFT`
  // naming `x db gen`, and `x db gen` answered `X_MIGRATION_SNAPSHOT_MISSING` for a sidecar nothing
  // had ever written. The condition cannot arise once the scaffold writes no migration at all —
  // `.sql`, `.snapshot.json` and `.hash` are written together, by one command, or not at all.
  test('it writes no migration and no hash sidecar', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-new-'));
    try {
      const written = await writeNewApp(dir, { name: 'demo-app', example: true });
      expect(written.files.filter((file) => file.startsWith(MIGRATIONS_DIR))).toEqual([]);
      // On disk as well as in the file list: the `.hash` was written past `planNewApp`, so it
      // appeared in no plan, no `--dry-run` and no test — which is how it outlived its own `.sql`.
      const migrations = join(dir, MIGRATIONS_DIR);
      expect(existsSync(migrations) ? readdirSync(migrations) : []).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // With no `.hash` on disk, `checkSourceDrift` is red until the author generates the first
  // migration — correct, and only useful if the scaffold's own next-steps line names the command
  // that clears it. Read off the rendered summary, not the catalog, so a message key that stops
  // being interpolated fails here too.
  // The finding was hand-built here — the right code, and a cause (`x new needs a name`) written
  // by hand beside the class that writes one. `MissingPositionalError` is the one declaration of
  // what a missing positional says, so the refusal is the class and never a copy of its output.
  test('no name is MissingPositionalError, not a hand-assembled finding', async () => {
    const ctx: CommandContext = {
      args: parseArgs(['new'], SPECS),
      cwd: tmpdir(),
      runner: exec,
      env: NAMED_BROWSER,
      bunVersion: REQUIRED_BUN,
    };
    const thrown: unknown = await newCommand.run(ctx).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(MissingPositionalError);
    const error = thrown as MissingPositionalError;
    expect(error.code).toBe('X_CLI_BAD_FLAG');
    expect(error.cause).toBe('"x new" needs a <name> positional and got none');
    expect(error.fix).toBe('x new myapp');
  });

  test('a PATH where the name goes is refused, with the invocation that was meant', async () => {
    // It used to be slugified: `x new /tmp/probe/vision` wrote `tmp-probe-vision` into the CWD and
    // git-init'd it there. Nothing failed, and the app the caller asked for did not exist.
    const ctx: CommandContext = {
      args: parseArgs(['new', '/srv/apps/shop'], SPECS),
      cwd: tmpdir(),
      runner: exec,
      env: NAMED_BROWSER,
      bunVersion: REQUIRED_BUN,
    };
    const thrown: unknown = await newCommand.run(ctx).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(AppNameIsPathError);
    const error = thrown as AppNameIsPathError;
    expect(error.code).toBe('X_CLI_BAD_FLAG');
    expect(error.cause).toContain('/srv/apps/shop');
    // Runnable, built from what the caller typed — never `x new <name> --dir <path>`.
    expect(error.fix).toBe('x new shop --dir /srv/apps');
  });

  test('the split it reports is the one --dir takes', () => {
    expect(appNamePath('/srv/apps/shop')).toEqual({ parent: '/srv/apps', base: 'shop' });
    // A trailing separator, a relative lead and a bare root each name a directory that exists.
    expect(appNamePath('./shop')).toEqual({ parent: '.', base: 'shop' });
    expect(appNamePath('shop/')).toEqual({ parent: '.', base: 'shop' });
    expect(appNamePath('/shop')).toEqual({ parent: '/', base: 'shop' });
    // A Windows path pasted into a shell is the same mistake, and `\\` is no more a name than `/`.
    expect(appNamePath('C:\\apps\\shop')).toEqual({ parent: 'C:\\apps', base: 'shop' });
    // A NAME is not a path, and must stay one: this is the case every other `x new` test runs.
    expect(appNamePath('demo-app')).toBeUndefined();
  });

  test('a path of many separators splits in linear time', () => {
    // Count slices and reject the legacy regex separately: the regex engine's internal retries
    // do not call JavaScript's slice, even when a reverse walk follows the regex.
    const nativeSlice = String.prototype.slice;
    const nativeReplace = String.prototype.replace;
    let slices = 0;
    const replacements: string[] = [];
    String.prototype.slice = function (this: string, ...args: Parameters<string['slice']>) {
      slices += 1;
      return nativeSlice.apply(this, args);
    };
    String.prototype.replace = function (this: string, search, replacement) {
      if (search instanceof RegExp) replacements.push(search.source);
      return Reflect.apply(nativeReplace, this, [search, replacement]);
    };
    try {
      expect(appNamePath(`${'/'.repeat(50_000)}a`)).toEqual({ parent: '/', base: 'a' });
      expect(appNamePath(`a${'/\\'.repeat(25_000)}b//`)).toEqual({ parent: 'a', base: 'b' });
      // A constant number of slices per call, independent of the separator-run length.
      expect(slices).toBe(6);
      expect(replacements).not.toContain(/[\\/]+$/.source);
    } finally {
      String.prototype.slice = nativeSlice;
      String.prototype.replace = nativeReplace;
    }
  }, 30_000);

  test('its next-steps summary is the ONE first run the scaffold documents', async () => {
    const ctx: CommandContext = {
      args: parseArgs(['new', 'demo-app', '--dry-run'], SPECS),
      cwd: tmpdir(),
      runner: exec,
      env: NAMED_BROWSER,
      bunVersion: REQUIRED_BUN,
    };
    const result = await newCommand.run(ctx);
    expect(result.ok).toBe(true);
    // `bun run setup`, the script the scaffold writes and its README names — never a second
    // spelling of the same steps. The four-command line this replaced ran `x dev` on a tree where
    // nothing had installed the CLI (`X_BUILD_FAILED`) and never seeded. And never a `bin/` path:
    // a bash file there was the first thing PowerShell and cmd could not run.
    expect(result.summary).toContain('&& bun run setup && bun run dev');
    expect(result.summary).not.toContain('bin/');
    expect(result.summary).not.toContain('bun install');
  });
});

/** The scaffolded catalog for one variant, as a string — `contents` is `string | Uint8Array`. */
function catalogSource(example: boolean): string {
  const file = planNewApp({ name: 'demo-app', example }).find(
    (candidate) => candidate.path === 'packages/i18n/catalogs/en.json',
  );
  const contents = file?.contents;
  expect(typeof contents).toBe('string');
  return typeof contents === 'string' ? contents : '';
}

describe('unit · x new · scaffolded catalog', () => {
  // The catalog `x new` writes is the one `defineCatalogs` loads at the app's first boot. When it
  // was authored flat (`"site.home.title"`), that boot threw X_CATALOG_INVALID — a dot is not a
  // key segment — and nothing here noticed, because every assertion read the JSON directly rather
  // than through the loader. These go through the loader.
  for (const example of [false, true]) {
    test(`--${example ? 'example' : 'no-example'} scaffolds a catalog defineCatalogs accepts`, () => {
      const en = JSON.parse(catalogSource(example)) as unknown;
      const catalogs = defineCatalogs({ default: 'en', locales: { en: en as NestedCatalog } });
      expect(catalogKeys(catalogs.catalogs.en ?? {})).toContain('site.home.title');
    });
  }

  test('the example slice and the scaffold both land in it, under the same top-level key', () => {
    const keys = catalogKeys(loadCatalog(JSON.parse(catalogSource(true))));
    expect(keys).toContain('app.dashboard.title');
    expect(keys).toContain('app.post.empty');
  });
});

/** One emitted file's text, whichever variant wrote it — `contents` is `string | Uint8Array`. */
function emitted(path: string, example: boolean): string {
  const file = planNewApp({ name: 'demo-app', example }).find(
    (candidate) => candidate.path === path,
  );
  const contents = file?.contents;
  expect(typeof contents).toBe('string');
  return typeof contents === 'string' ? contents : '';
}

describe('unit · x new · one way to read a string, in every file it writes', () => {
  const files = planNewApp({ name: 'demo-app', example: true }).filter(
    (file) => typeof file.contents === 'string' && /^apps\/.*\.tsx?$/.test(file.path),
  );

  test('the example page reads its strings through the app catalog module, as x g resource does', () => {
    const page = files.find((file) => file.path === 'apps/web/app/posts/page.tsx');
    expect(String(page?.contents)).toContain("import { useT } from '@demo-app/i18n';");
  });

  test('the example /posts page sits in the app frame the scaffold writes, as x g resource puts it', () => {
    expect(files.some((file) => file.path === 'apps/web/shared/shell.tsx')).toBe(true);
    const page = String(
      files.find((file) => file.path === 'apps/web/app/posts/page.tsx')?.contents,
    );
    expect(page).toContain("import { Shell } from '../../shared/shell';");
    expect(page).not.toContain('<main');
  });

  test('no component the scaffold writes imports `t` from the framework', () => {
    // `t` from @ultimat3/i18n renders a string while depending on nothing that registers the
    // catalogs — issue #249's idiom. `x new` wrote it for the example slice while `x g resource`
    // wrote `useT()` into the same app: two idioms in one scaffold.
    const offenders = files
      .filter((file) =>
        /import \{[^}]*\bt\b[^}]*\} from '@ultimat3\/i18n'/.test(String(file.contents)),
      )
      .map((file) => file.path);
    expect(offenders).toEqual([]);
    expect(files.length).toBeGreaterThan(20);
  });
});

describe('unit · x new · the suite floor the app is gated on', () => {
  // `X_VERIFY_SUITE_VANISHED` was unreachable in every generated app: no scaffold wrote a floor,
  // `readVerifyFloor` answers "no file is no floor", and a deleted suite turns its step from green
  // into skipped-and-green. The scaffold has to commit the claim, because it is the only party
  // that knows which steps the app it just wrote can actually run.
  for (const example of [false, true]) {
    test(`--${example ? 'example' : 'no-example'} writes a floor of steps the gate runs`, () => {
      const floor = parseVerifyFloor(emitted(VERIFY_FLOOR_FILE, example));
      expect(floor.problems).toEqual([]);
      expect(floor.steps).toContain('unit');
      expect(floor.steps).toContain('typecheck');
      expect(floor.steps).toContain('manifest');
    });

    // Derived, not restated: a floor naming a suite the scaffold ships no file for pins a step
    // that can never apply, which holds the app's first gate red forever. `eval` is not in the
    // list because it is the one step that applies with no suite of its own — every prompt must
    // have an eval, and an app with neither still has that question answered.
    test(`--${example ? 'example' : 'no-example'} names no typed suite it ships no file for`, () => {
      const files = planNewApp({ name: 'demo-app', example });
      const floor = parseVerifyFloor(emitted(VERIFY_FLOOR_FILE, example));
      for (const type of ['contract', 'live', 'job', 'e2e'] as const) {
        if (!floor.steps.includes(type)) continue;
        expect(files.some((file) => belongsToType(file.path, type))).toBe(true);
      }
    });
  }

  // The other half of the same rule: a suite the scaffold DOES ship a file for must be pinned, or
  // a generator that renames its test back to `<name>.test.ts` silently empties the step and the
  // gate stays green. `contract` is in both variants (the health action's), `live` and `job` come
  // with the example slice.
  test('it pins every typed suite the variant ships a file for', () => {
    for (const example of [false, true]) {
      const floor = parseVerifyFloor(emitted(VERIFY_FLOOR_FILE, example));
      const files = planNewApp({ name: 'demo-app', example });
      for (const type of ['contract', 'live', 'job'] as const) {
        if (!files.some((file) => belongsToType(file.path, type))) continue;
        expect([example, type, floor.steps.includes(type)]).toEqual([example, type, true]);
      }
    }
  });
});

// `registerActions` and `registerQueries` run on the framework's own module scan; NOTHING registers
// a job that way. A job module no `defineApi` hands over keeps the positional name `job()` gave it
// — measured in a scaffolded app: `x manifest --json` reported `counts.jobs: 2` and named one of
// them `anonymous-job-2`, in `x.manifest.json`, on the queue row and in every dead-letter trace.
describe('unit · x new · the API surface registers the app own primitives by name', () => {
  const apiIndex = (example: boolean): string => emitted('apps/web/api/index.ts', example);

  /** Every relative specifier the file imports, as the repo path it resolves to. */
  const importedPaths = (source: string): readonly string[] =>
    [...source.matchAll(/from '(\.[^']+)'/g)].map(
      (match) => `${join('apps/web/api', match[1] ?? '')}.ts`,
    );

  for (const example of [false, true]) {
    test(`--${example ? 'example' : 'no-example'} declares its surface through defineApi`, () => {
      expect(apiIndex(example)).toContain("import { defineApi } from '@ultimat3/action';");
      expect(apiIndex(example)).toContain('export const api = defineApi({');
    });

    // A specifier that resolves to nothing is TS2307 in an app whose `bun install` succeeded.
    test(`--${example ? 'example' : 'no-example'} imports only modules the scaffold writes`, () => {
      const paths = planNewApp({ name: 'demo-app', example }).map((file) => file.path);
      const imported = importedPaths(apiIndex(example));
      expect(imported.length).toBeGreaterThan(0);
      for (const path of imported) expect([path, paths.includes(path)]).toEqual([path, true]);
    });
  }

  test('every job module the example slice writes is handed to defineApi', () => {
    const paths = planNewApp({ name: 'demo-app', example: true }).map((file) => file.path);
    const jobs = paths.filter(
      (path) => path.includes('/jobs/') && path.endsWith('.ts') && !path.includes('.test.'),
    );
    expect(jobs.length).toBeGreaterThan(0);
    const imported = importedPaths(apiIndex(true));
    for (const job of jobs) expect([job, imported.includes(job)]).toEqual([job, true]);
    // Handed over as JOBS: `actions: [reindexPost]` would register nothing and read as correct.
    const list = /jobs: \[(?<names>[^\]]*)\]/.exec(apiIndex(true))?.groups?.['names'] ?? '';
    const entries = stripComments(list).split(',');
    expect(entries.map((entry) => entry.trim())).toContain('reindexPost');
  });
});

/**
 * `x new --help` used to contradict itself: the usage line offered `--no-example`, the flag table
 * listed `--example`, and neither said which way the scaffold goes when you type neither. The
 * example slice is 136 files against 109, so "which one do I get" is the first question the page has
 * to answer — and `default: true` is a field only `--json` renders.
 */
describe('unit · x new · the sitemap and robots.txt it wires', () => {
  // Decision D2 wired `buildSitemap` / `buildRobots` into the STATIC ENTRY, because a static export
  // is served with no process behind it. A container is served WITH one, and answered 404 for both
  // until 22.2.2: the entry now writes `siteSeo`'s answer, the same one the web role serves.
  test('the static entry writes both, from the answer the web role serves', () => {
    const entry = emitted('apps/web/prerender.ts', true);
    expect(entry).toContain("from '@ultimat3/cli'");
    expect(entry).toContain('siteSeo(');
    // `writeSiteSeo` puts every file of that answer on disk: the sitemap, each part of an index
    // (`/sitemaps/*.xml`), `robots.txt` and `llms.txt` unless `seo.llms` is off — `site-seo-sections.test.ts` holds it to the bytes.
    expect(entry).toContain('writeSiteSeo(out, seo, { llms: settings.llms })');
    expect(emitted('package.json', true)).toContain('"@ultimat3/seo"');
  });
});

describe('unit · x new --help states the default it scaffolds with', () => {
  // The usage line and the flag table are one page and were two answers: usage offered
  // `--no-example`, the table listed `--example`, and neither said which you get by typing
  // neither. Derived rather than restated — every boolean flag defaulting ON must appear in usage
  // in the spelling that turns it off, so a flag added later cannot reopen the gap.
  test('every flag that defaults on appears in usage as --no-<flag>', () => {
    const defaultsOn = (newCommand.spec.flags ?? []).filter(
      (flag) => flag.type === 'boolean' && flag.default === true,
    );
    expect(defaultsOn.map((flag) => flag.name)).toEqual(['example', 'git']);
    for (const flag of defaultsOn) {
      const negation = `--no-${flag.name}`;
      expect(`usage names ${negation}: ${String(newCommand.spec.usage.includes(negation))}`).toBe(
        `usage names ${negation}: true`,
      );
      expect(flag.summary).toContain('default');
    }
  });

  test('the example flag names its default and the spelling that turns it off', () => {
    const flag = newCommand.spec.flags?.find((entry) => entry.name === 'example');
    expect(flag?.default).toBe(true);
    expect(flag?.summary).toContain('--no-example');
    expect(flag?.summary).toContain('default');
    // The rendered page carries both spellings on one line, so a reader never has to reconcile
    // the usage line with the flag table.
    const line = renderHelp(SPECS, 'new').find((entry) => entry.includes('--example'));
    expect(line).toBeDefined();
    expect(line).toContain('--no-example');
  });

  test('and the flag still decides what is written', () => {
    const withExample = planNewApp({ name: 'demo', example: true }).length;
    const without = planNewApp({ name: 'demo', example: false }).length;
    expect(withExample).toBeGreaterThan(without);
  });
});
