// The JSX transform every island chunk is built with: `.tsx` → Solid's COMPILED DOM output, run by
// `@solidjs/babel-plugin` inside the island `Bun.build`'s own plugin. Solid's reactivity is a
// COMPILE-time contract, which is why no runtime factory can stand in for the compiler here.

/// <reference path="../types/babel-modules.d.ts" />
// The reference is load-bearing, not decorative: @ultimat3/cli ships SOURCE, so an APP's
// `tsc` compiles this file inside ITS program, where a `.d.ts` sitting in this directory is
// not included and its `declare module` never applies. `tsc -b` proves it in this repo.
import { contentHash } from '@ultimat3/render/server';
import type { BunPlugin, OnLoadArgs } from 'bun';
import { BABEL_ALONE } from './babel-alone';
import { IslandBuildFailedError } from './errors';

/** The two packages whose code an island's bytes are: the compiler and the Babel that runs it. */
const COMPILER_PACKAGES = ['@solidjs/babel-plugin', '@babel/core'] as const;
let compilerIdentity: Promise<string> | undefined;

/**
 * The compiler every island goes through, by name and INSTALLED version — read off the two
 * manifests, which loads nothing of Babel. Part of the island cache key (`island-group-cache.ts`):
 * the framework's version alone held across an in-repo compiler swap, and the cache served the old
 * compiler's islands, every event handler dead, until it was deleted by hand.
 */
export function islandCompiler(): Promise<string> {
  compilerIdentity ??= Promise.all(
    COMPILER_PACKAGES.map(async (name) => {
      const manifest = Bun.resolveSync(`${name}/package.json`, import.meta.dir);
      const { version } = (await Bun.file(manifest).json()) as { readonly version?: unknown };
      return `${name}@${String(version)}`;
    }),
  ).then((each) => each.join(' '));
  return compilerIdentity;
}

/**
 * Each is the plugin's own default, said here so a default that moves cannot silently change what
 * every island compiles to. `generate: 'dom'` because an island runs in a browser and nowhere else; `hydratable: false`
 * because an island MOUNTS over server markup through its own `mount(el, props)` rather than
 * resuming a Solid hydration tree — there is no `renderToString` pass on the other side of it, so
 * hydration markers would be per-node bytes with no reader.
 */
const SOLID_OPTIONS = { moduleName: '@solidjs/web', generate: 'dom', hydratable: false } as const;

/**
 * The parser plugins, given DIRECTLY rather than through `@babel/plugin-syntax-typescript`. That
 * plugin does nothing but push this same array, and Babel 8 deleted its `isTSX` option — so the
 * documented spelling silently stops parsing JSX and every `<` becomes a type parameter. Given
 * here the option surface is Babel's parser, which has never moved.
 *
 * Order is inert here and is NOT inert via `plugins:` — as plugin entries, the JSX one must precede
 * the TypeScript one or `<button` parses as a type-parameter list. One more reason to say it once,
 * here.
 */
const PARSER_PLUGINS = ['typescript', 'jsx'] as const;

/**
 * Babel and the Solid plugin, loaded on the first island transform and never at import: ~330ms of
 * module evaluation, measured, paid by every process that imported the island bundler — `x dev`'s
 * whole module graph and the CLI registry before it went lazy — whether or not an island was built.
 */
let loadedBabel:
  | Promise<{
      readonly transformAsync: typeof import('@babel/core').transformAsync;
      /** Opaque, as `types/babel-modules.d.ts` declares it: handed to `plugins:`, never called. */
      readonly solidPlugin: unknown;
    }>
  | undefined;

const babel = () => {
  loadedBabel ??= Promise.all([import('@babel/core'), import('@solidjs/babel-plugin')]).then(
    // The plugin is CommonJS: a dynamic import hands back its `module.exports` as `default`,
    // which the static default import it replaced was reading all along.
    ([core, plugin]) => ({
      transformAsync: core.transformAsync,
      solidPlugin: Reflect.get(Object(plugin), 'default') as unknown,
    }),
  );
  return loadedBabel;
};

interface CacheEntry {
  /** `contentHash` of the source the code was compiled from, and the flag it was compiled under. */
  readonly hash: string;
  readonly retainLines: boolean;
  readonly code: string;
}

/**
 * Keyed by PATH, not by content hash: `x dev` re-runs `buildIslands` on every change, and a map
 * keyed by content would grow one entry per keystroke for the life of the process. One entry per
 * island file is bounded by the island count, which is the only quantity that should bound it.
 *
 * It never hits inside a single `x build` — `discoverIslands` yields unique paths and `buildOne`
 * runs once each. The dev loop is the whole reason it exists: Babel is ~8.7ms a file against
 * `Bun.Transpiler`'s 0.07ms, so an app with twenty islands re-compiles nineteen unchanged files on
 * every rebuild without this.
 */
const cache = new Map<string, CacheEntry>();

/** Test seam: the cache is process-global because the dev server it serves is too. */
export function clearIslandTransformCache(): void {
  cache.clear();
}

/**
 * `.tsx` source → Solid's compiled DOM expressions. Exported so the transform is testable as a
 * function of its two inputs: the plugin below is the four lines of glue that hand it a file.
 *
 * The output is still TypeScript — Babel PARSES the annotations here and does not strip them,
 * which is why the plugin declares `loader: 'ts'` and lets Bun remove them.
 *
 * `retainLines` is a coverage build's alone (`solidJsxPluginFor`): Babel then keeps each source
 * line at its own line number, so the island chunk's map names lines the file really holds there
 * (`coverage-remap.ts`). Never on a shipped build — it is a layout, and a layout is bytes.
 */
export async function transformIslandTsx(
  source: string,
  path: string,
  options: { readonly retainLines?: boolean } = {},
): Promise<string> {
  const retainLines = options.retainLines === true;
  const hash = contentHash(source);
  const hit = cache.get(path);
  if (hit !== undefined && hit.hash === hash && hit.retainLines === retainLines) return hit.code;

  // `transformAsync` and never `transformFileAsync`: the latter is gated behind `@babel/core`'s
  // `browser` export condition and throws "Transforming files is not supported in browsers"
  // under `bun --conditions=browser`, which is the condition Solid work runs in.
  const { transformAsync, solidPlugin } = await babel();
  const result = await transformAsync(source, {
    filename: path,
    // The app's own Babel config is not this transform's business, and an app that happens to
    // have one must not change what its islands compile to.
    ...BABEL_ALONE,
    retainLines,
    parserOpts: { plugins: [...PARSER_PLUGINS] },
    plugins: [[solidPlugin, SOLID_OPTIONS]],
  });
  const code = result?.code;
  // A parse error is NOT caught here: Babel's own message already names the file, the line and the
  // column ("a.island.tsx: Unexpected token (2:23)"), and `buildOne` wraps whatever escapes in
  // `X_BUILD_FAILED` naming the island. Re-wrapping it here would only bury that.
  if (code == null) {
    throw new IslandBuildFailedError({
      file: path,
      logs: 'the Solid JSX transform emitted no code',
    });
  }
  cache.set(path, { hash, retainLines, code });
  return code;
}

/**
 * The plugin `island-bundle.ts` hands `Bun.build`. It carries no state of its own, so one
 * descriptor per `retainLines` serves every concurrent island build — `Bun.build` calls `setup`
 * once per build with that build's own builder.
 *
 * `.tsx`, NOT `.island.tsx`. The narrow filter looks like axiom 6 and is the opposite of it: an
 * island that imports a plain `.tsx` component — the most ordinary thing an author does, and what
 * `x g resource` generates — would have that component compiled by nobody, and the app's
 * `jsx: "preserve"` tsconfig turns it straight back into `React.createElement("span", …)` and
 * `React is not defined`. Axiom 6 is already satisfied by GRAPH SEPARATION: this plugin runs
 * inside the island build, whose graph only ever holds islands and what they import, and a page
 * names its island by SPECIFIER and never imports one. So `.tsx` here already means exactly the
 * set that ships to a browser — the filter never had to do that work.
 */
export const solidJsxPluginFor = (retainLines: boolean): BunPlugin => ({
  name: 'ultimate-island-solid',
  setup(build): void {
    build.onLoad({ filter: /\.tsx$/ }, async ({ path }: OnLoadArgs) => ({
      contents: await transformIslandTsx(await Bun.file(path).text(), path, { retainLines }),
      loader: 'ts',
    }));
  },
});

/** The shipped build's transform. */
export const solidJsxPlugin: BunPlugin = solidJsxPluginFor(false);

/** A coverage build's (`buildIslands({ coverage: true })`): the same compile, lines kept. */
export const solidJsxCoveragePlugin: BunPlugin = solidJsxPluginFor(true);
