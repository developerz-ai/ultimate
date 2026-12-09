// major 32: Solid 2 moved its DOM renderer into `@solidjs/web`. In an app's own `.ts`/`.tsx`, every
// `solid-js/web` import and the `JSX` type move there — the two renames that are the same edit in
// every file. A `JSX` riding in a value import is reported; the rest of Solid's 2.0 migration
// (`onMount`, two-function `createEffect`, `Suspense`) changes behaviour and stays the author's.

import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const WEB = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])solid-js\/web\2/g;
/** `import type { … } from 'solid-js'` — the one shape a `JSX` can be lifted out of whole. */
const TYPE_IMPORT = /^import type \{([^}]*)\} from (['"])solid-js\2;?$/gm;
/** `JSX` inside a value import's braces: `import { type JSX, For } from 'solid-js'`. */
const VALUE_JSX = /^import \{[^}]*\btype\s+JSX\b[^}]*\} from (['"])solid-js\1/m;

/** The type import with `JSX` moved to `@solidjs/web`; the rest stay on `solid-js`. */
function liftJsx(names: string, quote: string): string | undefined {
  const list = names
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  if (!list.includes('JSX')) return undefined;
  const web = `import type { JSX } from ${quote}@solidjs/web${quote};`;
  const rest = list.filter((name) => name !== 'JSX');
  if (rest.length === 0) return web;
  return `import type { ${rest.join(', ')} } from ${quote}solid-js${quote};\n${web}`;
}

async function migrate(app: CodemodApp, path: string): Promise<CodemodResult> {
  const source = await app.read(path);
  if (source === undefined) return NOTHING;
  const next = source
    .replace(WEB, (_, head: string, quote: string) => `${head}${quote}@solidjs/web${quote}`)
    .replace(TYPE_IMPORT, (whole, names: string, quote: string) => liftJsx(names, quote) ?? whole);
  const skipped = VALUE_JSX.test(next)
    ? [
        {
          path,
          reason:
            "`type JSX` is imported from solid-js beside values; Solid 2 exports JSX from @solidjs/web — move it to its own `import type { JSX } from '@solidjs/web'`",
        },
      ]
    : [];
  if (next === source) return { changed: [], skipped };
  await app.write(path, next);
  return { changed: [path], skipped };
}

export const codemod: Codemod = {
  id: 'solid-2-imports',
  since: '32.0.0',
  summary: "solid-js/web imports and the JSX type move to @solidjs/web, Solid 2's DOM renderer",
  async run(app) {
    const results: CodemodResult[] = [];
    for (const path of await app.glob('{apps,packages}/**/*.{ts,tsx}')) {
      if (!path.includes('/node_modules/')) results.push(await migrate(app, path));
    }
    return mergeResults(results);
  },
};
