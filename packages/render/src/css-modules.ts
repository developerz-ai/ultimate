/**
 * SCSS → CSS, plus the scoped class-name map every `import styles from './x.module.scss'` already
 * assumes exists. Scoping is content-addressed, so the same source compiles to the same class names
 * on every machine and the output diffs across deploys the way the HTML does.
 */

// why: Sass's `FileImporter` is synchronous and `Bun.file().exists()` is async (and files-only);
// Bun ships no path API.
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
// why: `node:url` and not `Bun.fileURLToPath` ON PURPOSE — its browser polyfill exports neither
// name, so `bun build --target=browser` cannot link this file: `scripts/browser-barrel.test.ts`
// relies on that to prove the client barrel never reaches the build-time half.
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderThrowable, stringField } from '@ultimat3/core';
import type * as Sass from 'sass';
import { type AssetPath, asset } from './asset';
import { scopeClasses } from './css-scope';
import { AssetMissingError, type CompilePlace, PrerenderFailedError } from './errors';
import { contentHash } from './render-static';
import { cachedSassCompile, type Resolution } from './sass-cache';

export { scopeClasses } from './css-scope';

export interface CompiledStylesheet {
  readonly css: string;
  /** `hero` → `hero_1f2e3d4c`. Empty for a plain (non-module) stylesheet. */
  readonly classes: Readonly<Record<string, string>>;
  /**
   * Every OTHER file the compilation read — the partials it `@use`s, `@forward`s or `@import`s,
   * transitively, as absolute paths. What `x dev` watches to recompile a sheet whose own bytes
   * did not change.
   */
  readonly dependencies: readonly string[];
}

/** A file is a CSS module when its name says so — one spelling, per the `.module.scss` convention. */
export function isCssModule(file: string): boolean {
  return file.endsWith('.module.scss') || file.endsWith('.module.css');
}

/**
 * The complement, named rather than spelled `!isCssModule(…)` at the call site, because the
 * registry ORDERS on it: a plain stylesheet is the global layer — the `:root` custom properties
 * every module rule reads through `var(--…)`, and the element reset — and it has to reach the
 * document before the modules do. A cascade rule that only exists as a negation at one call site
 * is a cascade rule the next reader inverts by accident.
 */
export function isGlobalStylesheet(file: string): boolean {
  return !isCssModule(file);
}

/**
 * Sass resolves relative `@use` itself; a bare specifier is Bun's job, because `@ultimat3/ui/tokens`
 * is an `exports` entry and only the module resolver knows where that lands.
 */
const resolveLoad = (url: string, base: string): string | null => {
  const local = partialCandidates(resolve(base, url)).find((candidate) => existsSync(candidate));
  if (local !== undefined) return local;
  try {
    return Bun.resolveSync(url, base);
  } catch {
    return null;
  }
};

/** `resolveLoad` as Sass asks it, each answer kept in `asked` for the cache to check again. */
const packageImporter = (from: string, asked: Resolution[]): Sass.FileImporter<'sync'> => ({
  findFileUrl(url: string, context: { readonly containingUrl?: URL | null }): URL | null {
    // Sass routes every load inside a file THIS importer supplied back to this importer, including
    // `_index.scss`'s own relative `@forward`s — so the filesystem lookup has to live here too, or
    // a package entry point resolves and every partial it forwards does not.
    const base =
      context.containingUrl === undefined || context.containingUrl === null
        ? from
        : dirname(fileURLToPath(context.containingUrl));
    const path = resolveLoad(url, base);
    asked.push([url, base, path]);
    return path === null ? null : pathToFileURL(path);
  },
});

/** Sass's own load order for a bare name: the file, its partial, then the directory's index. */
const partialCandidates = (target: string): readonly string[] => {
  const dir = dirname(target);
  const name = basename(target);
  return [
    `${dir}/${name}.scss`,
    `${dir}/_${name}.scss`,
    `${target}/_index.scss`,
    `${target}/index.scss`,
    `${dir}/${name}.css`,
  ];
};

/** The fix line for a stylesheet that names tokens `@ultimat3/ui/tokens` does not export. */
const TOKEN_FIX =
  "space(4), radius(md), role('surface-raised'), text(sm) — @ultimat3/ui/tokens exports functions " +
  'and mixins and no $variables';

/**
 * A leading byte-order mark or `@charset` rule: the encoding claim Sass writes at the head of any
 * output holding a non-ASCII character. Anchored to the START — a `@charset` anywhere else is
 * already invalid CSS and not this function's to repair.
 */
const CHARSET_HEAD = /^\uFEFF?(?:@charset\s+"[^"]*"\s*;\s*)?/u;

/**
 * Drop the encoding claim from the head of one compiled sheet. Sass emits it for the FILE it
 * believes it is writing, and it is right about a file: a stylesheet that begins with U+FEFF is
 * decoded as UTF-8 by every browser. It is wrong about a fragment. The registry concatenates
 * modules verbatim, so every module after the first that holds a `content: '·'` began with a BOM
 * glued to its first selector — `\uFEFF.dashboard_256ee8e0{display:grid}` — which the browser reads
 * as an unparseable selector and drops with its whole rule. Measured on one adopter's home
 * stylesheet, 2026-09-06: seven modules, seven first rules gone, the dashboard's grid container
 * painting `display: block` with only the UA rule in Chrome's matched styles. The bundle is served
 * `text/css; charset=utf-8` by the route, so no sheet needs to claim its encoding at all.
 *
 * Applied at BOTH seams: on the compile, where `charset: false` already asks Sass not to write it,
 * and again where the sheets are joined, so a future Sass that ignores the option — or a sheet
 * that reached the registry by another road — still cannot put a BOM mid-file.
 */
export function stripCharset(css: string): string {
  return css.replace(CHARSET_HEAD, '');
}

let loadedSass: typeof Sass | undefined;

/**
 * Dart Sass, loaded on the first compile and never at import: it is ~290ms of module evaluation,
 * measured, and every process importing `@ultimat3/render/server` paid it — `x --help`, `x doctor`,
 * a container role that renders no stylesheet. `require` and not `import()` because this function
 * is synchronous: Bun's loader-plugin `onLoad` path in `module-loader.ts` calls it inline.
 */
const sassCompiler = (): typeof Sass => {
  loadedSass ??= require('sass') as typeof Sass;
  return loadedSass;
};

/** Changes whenever the `compileString` options below do, so a cached entry never outlives them. */
const COMPILE_OPTIONS = 'v1 compressed charset:false loadPaths:dirname importer:package';

let loadedVersion: string | undefined;

/** `sass`'s own version, without evaluating `sass` — the cache key needs it before any compile. */
const sassVersion = (): string => {
  loadedVersion ??= String(
    (require('sass/package.json') as { readonly version?: unknown }).version ?? 'unknown',
  );
  return loadedVersion;
};

/**
 * `asset('assets/fonts/inter.woff2')` in Sass — the same path, the same table and the same refusals
 * as the TypeScript `asset()`, so `src: url(asset('assets/fonts/inter.woff2'))` compiles to the
 * content-hashed URL `/assets/*` serves. Records each call for the disk cache (`SassOutput.assets`)
 * and keeps the typed failure: Sass wraps a thrown function error in its own exception, and an
 * `X_ASSET_MISSING` must reach the author as itself, not as a Sass stack.
 */
function sassAssetFunction(
  sass: typeof Sass,
  calls: [string, string][],
  failed: { error?: AssetMissingError },
): Record<string, Sass.CustomFunction<'sync'>> {
  return {
    'asset($path)': (args: readonly Sass.Value[]): Sass.Value => {
      const path = args[0]?.assertString('path').text ?? '';
      try {
        const url = asset(path as AssetPath);
        calls.push([path, url]);
        return new sass.SassString(url, { quotes: true });
      } catch (error) {
        if (error instanceof AssetMissingError) failed.error = error;
        throw error;
      }
    },
  };
}

/** A cache entry's assets are current when each path still resolves to the URL it baked in. */
const assetsCurrent = (assets: readonly (readonly [string, string])[]): boolean => {
  try {
    return assets.every(([path, url]) => asset(path as AssetPath) === url);
  } catch {
    return false;
  }
};

const GLOBAL_CLASH = /^This (mixin|function|variable) is available from multiple global modules\.$/;

/** The member a use site names: `@include shimmer(1)`, `tone(red)`, `$gap`. */
const USED_MEMBER = /^(?:@include\s+)?\$?([\w-]+)/;

/**
 * Sass's "This mixin is available from multiple global modules." names no member on its first line
 * — the name is only in the span below it, and the first line is all a finding keeps. Rewritten as
 * "This mixin named shimmer is …", so every sheet that met one clash reads as that one clash
 * (`@ultimat3/cli`'s `prerender-sass-clash.ts`). Undefined for any other failure.
 */
function namedGlobalClash(error: unknown): string | undefined {
  const kind = GLOBAL_CLASH.exec(stringField(error, 'sassMessage') ?? '')?.[1];
  if (kind === undefined) return undefined;
  let span: unknown;
  try {
    span = typeof error === 'object' && error !== null ? Reflect.get(error, 'span') : undefined;
  } catch {
    return undefined;
  }
  const name = USED_MEMBER.exec(stringField(span, 'text') ?? '')?.[1];
  return name === undefined
    ? undefined
    : `This ${kind} named ${name} is available from multiple global modules.`;
}

/**
 * One file, however spelt: Windows hands a temp dir out as an 8.3 short name and a sheet's path may
 * mix separators, while Sass reports the long, normalised one. A path not on disk is compared
 * resolved.
 */
function samePath(a: string, b: string): boolean {
  const canonical = (path: string): string => {
    try {
      return realpathSync.native(path);
    } catch {
      return resolve(path);
    }
  };
  return canonical(a) === canonical(b);
}

/** A property of a value this process did not build: `undefined` for whatever will not be read. */
const fieldOf = (value: unknown, key: string): unknown => {
  try {
    return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  } catch {
    return undefined;
  }
};

/** Where Sass located the failure. Its own line and column count from 0. */
function sassPlace(error: unknown): CompilePlace | undefined {
  const span = fieldOf(error, 'span');
  const url = fieldOf(span, 'url');
  const start = fieldOf(span, 'start');
  const line = fieldOf(start, 'line');
  const column = fieldOf(start, 'column');
  if (!(url instanceof URL) || url.protocol !== 'file:') return undefined;
  if (typeof line !== 'number' || typeof column !== 'number') return undefined;
  const [text = ''] = (stringField(span, 'context') ?? '').split('\n');
  return { file: fileURLToPath(url), line: line + 1, column: column + 1, text };
}

/**
 * ` (in <partial>:<line>)` when Sass located the failure in a file other than `file`: a clash two
 * `@forward`s make in a barrel is reported at the barrel's second forward, and a finding keeps
 * only the first line — without this the CLI cannot name the partial to edit (#1786). Empty for a
 * failure in the sheet itself, or with no file span.
 */
const partialAt = (place: CompilePlace | undefined, file: string): string =>
  place === undefined || samePath(place.file, file)
    ? ''
    : ` (in ${place.file}:${String(place.line)})`;

export function compileStylesheet(file: string, source: string): CompiledStylesheet {
  let css: string;
  let dependencies: readonly string[];
  const failed: { error?: AssetMissingError } = {};
  try {
    // Everything that is not a loaded file goes in the key: the compiler, the options below (named
    // by `COMPILE_OPTIONS`), the path the relative `@use`s resolve from, and the source itself. The
    // version is read from Sass's package.json, so a run whose every sheet hits never loads Sass.
    const key = `${sassVersion()}\0${COMPILE_OPTIONS}\0${file}\0${source}`;
    const output = cachedSassCompile(
      key,
      () => {
        const sass = sassCompiler();
        const assets: [string, string][] = [];
        const resolved: Resolution[] = [];
        const result = sass.compileString(source, {
          url: pathToFileURL(file),
          functions: sassAssetFunction(sass, assets, failed),
          loadPaths: [dirname(file)],
          importers: [packageImporter(dirname(file), resolved)],
          style: 'compressed',
          // No `@charset`, no BOM — see `stripCharset`. Dart Sass writes one for any compressed
          // output holding a non-ASCII character, and re-emits an escaped `\\00b7` as the literal
          // character, so escaping in the app cannot avoid it.
          charset: false,
        });
        return {
          css: result.css,
          loaded: result.loadedUrls.map((loaded) =>
            loaded.protocol === 'file:' ? fileURLToPath(loaded) : undefined,
          ),
          assets,
          resolved,
        };
      },
      assetsCurrent,
      resolveLoad,
    );
    css = stripCharset(output.css);
    dependencies = output.loaded.filter(
      (loaded): loaded is string => loaded !== undefined && loaded !== file,
    );
  } catch (error) {
    if (failed.error !== undefined) throw failed.error;
    // `renderThrowable`, never `.message`/`String()`: an importer, a plugin or a future Sass
    // release can throw a value whose own read raises, and this frame is what turns a failed
    // compile into `X_PRERENDER_FAILED` naming the file — a laundered read leaves it a bare one.
    const first = namedGlobalClash(error) ?? renderThrowable(error).split('\n')[0];
    const place = sassPlace(error);
    throw new PrerenderFailedError(
      `${file} did not compile: ${first}${partialAt(place, file)}`,
      `space(4)   // in ${file}: ${TOKEN_FIX}`,
      place,
    );
  }
  if (!isCssModule(file)) return { css, classes: {}, dependencies };
  // Content-addressed, not path-addressed: a checkout at a different absolute path must produce
  // byte-identical CSS, which a hash over the absolute filename would not. The COMPILED CSS, not
  // the source: two `page.module.scss` with one source and different `@use`d partials hashed
  // alike, emitted one class name with two bodies, and the later sheet won on both pages. Split on
  // both separators: on Windows Bun hands the path over as `D:\…`, and `/` alone kept all of it.
  const scoped = scopeClasses(css, contentHash(`${file.split(/[\\/]/).pop() ?? file} ${css}`));
  return { css: scoped.css, classes: scoped.classes, dependencies };
}
