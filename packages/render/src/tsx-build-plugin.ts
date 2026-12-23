/**
 * The server `.tsx` transform as a `Bun.build` plugin: what a bundle that carries server code —
 * the compiled `x` executable, a module-graph measurement — hands the bundler so a `.tsx` it
 * reaches compiles to the server factory, the same output the runtime loader gives that file.
 */

import type { BunPlugin, OnLoadArgs } from 'bun';
import { RENDER_ENTRY, RENDER_PACKAGE, serverTsxSource } from './module-loader';

/**
 * The PATH the loader resolved. A `Bun.build` never runs the runtime loader's `onResolve`, so the
 * bundle's prelude names the file itself. The bare name, inside a compiled binary (`RENDER_ENTRY`
 * is `undefined` there), resolves from the file as it always did.
 */
const BUILD_FACTORY_SPECIFIER = RENDER_ENTRY ?? RENDER_PACKAGE;

/**
 * Without it a bundle compiles each `.tsx` with Bun's own transform, which no Bun gets right
 * (`module-loader.ts`): 1.4.3 refuses the build outright with `No matching export in
 * "solid-js/dist/solid.js" for import "jsxDEV"` (issue #883), and earlier Bun shipped a
 * `React.createElement` nobody defines. Islands do not use this: their graph is a browser's, and
 * `@ultimat3/cli`'s `solidJsxPlugin` compiles it with Solid.
 */
export const serverTsxBuildPlugin: BunPlugin = {
  name: 'ultimate-render-tsx',
  setup(build): void {
    build.onLoad({ filter: /\.tsx$/ }, async ({ path }: OnLoadArgs) => ({
      contents: serverTsxSource(await Bun.file(path).text(), BUILD_FACTORY_SPECIFIER),
      loader: 'tsx',
    }));
  },
};
