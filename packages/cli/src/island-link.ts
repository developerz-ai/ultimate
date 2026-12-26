// One split `Bun.build` of every island, turned into the files a browser fetches: an entry per
// island and a chunk per module two or more islands share, each named by a hash of its FINAL
// bytes and importing the others by that name. `island-bundle.ts` runs the build; this only links.
//
// Why the names are rewritten rather than taken from Bun's `chunk-[hash]`: every import of another
// output is rewritten here, so Bun's hash is of bytes no browser receives. And why the hash is of
// the OUTPUT, never the sources (#1075): the minifier names a shared chunk's exports by how often
// the WHOLE build uses them, so an edit to one entry swapped `var g=q(…),y=Fe(…)` for
// `var y=q(…),g=Fe(…)` in a chunk whose sources had not moved. Named by its sources, it kept its
// URL, and a CDN holding the old copy under `immutable` handed the new islands the wrong export.

import { posix } from 'node:path'; // why: Bun ships no path API; `basename` of a specifier.
import { contentHash } from '@ultimat3/render/server';
import { IslandBuildFailedError } from './errors';

/** One code output of the build, as `island-bundle.ts` hands it over. */
export interface BuiltOutput {
  /** Bun's own output path, `./` stripped: `apps/web/app/x.island.js`, `chunk-ab12cd34.js`. */
  readonly path: string;
  /** The island file it is the entry for; `undefined` for a shared chunk. */
  readonly file?: string;
  /** Emitted code, the debug-id comment already removed. */
  readonly code: string;
  /** Its external source map, kept only by a coverage build (`mountIsland` records it). */
  readonly map?: string;
}

export interface LinkedFile {
  /** The output this came from, so the caller can pair it with its island. */
  readonly path: string;
  readonly file?: string;
  /** `contentHash(code)`: `chunk-<identity>` shared, `<moduleId>-<identity>` an entry. */
  readonly identity: string;
  /** The code with every mention of another output rewritten to that output's final name. */
  readonly code: string;
  /** Final basenames of the outputs this one imports, statically or by `import()`, direct only. */
  readonly imports: readonly string[];
  /** Those of `imports` it only `import()`s: fetched when it asks, not when it loads. */
  readonly lazy: readonly string[];
  /** The output's map, unchanged: a renamed specifier stays on its line, so the lines still hold. */
  readonly map?: string;
}

/** The final basename a shared chunk is served under — beside every entry, under one base path. */
export const sharedChunkName = (identity: string): string => `chunk-${identity}.js`;

/** How an output names another: imported as it loads, by `import()`, or in its preload table only. */
type Named = 'load' | 'import()' | 'preload';

/** Static imports and `import()` both: a browser fetches either before the island is whole. */
const LOADS = new Map<string, Named>([
  ['import-statement', 'load'],
  ['dynamic-import', 'import()'],
]);

/** The code of the output a specifier names, in the build it is read with. */
export type CodeOf = (spec: string) => string | undefined;

/**
 * Bun's own `__chunks`, by its body, since a minified build keeps no name: it files the rows of a
 * preload table under their ids. `h=(base,ids,rows,own)=>{for(var g={},i=0;i<ids.length;i++)g[ids[i]]=rows[i];`
 * A name is tried from its first letter alone (`(?<!…)`): from each of its letters, 100 KB of embedded
 * base64 took 42 s.
 */
const TABLE_HELPER =
  /(?<![\w$])([\w$]+)\s*=\s*\([\w$]+,\s*([\w$]+),\s*([\w$]+),\s*[\w$]+\)\s*=>\s*\{\s*for\s*\(var ([\w$]+)\s*=\s*\{\},\s*([\w$]+)\s*=\s*0;\s*\5\s*<\s*\2\.length;\s*\5\+\+\)\s*\4\[\2\[\5\]\]\s*=\s*\3\[\5\]/;
const IMPORTED = /import\s*\{([^}]*)\}\s*from\s*"(\.[^"]+)"/g;
const EXPORTED = /export\s*\{([^}]*)\}/g;

/** `{a as b,c}` as `[a, b]` and `[c, c]`. */
const bindings = (list: string): readonly (readonly [string, string])[] =>
  list.split(',').map((one) => {
    const [name = '', as = name] = one.trim().split(/\s+as\s+/);
    return [name, as];
  });

/** What `code` calls Bun's helper: its own name for it, or the one it imports it under. */
function tableHelperIn(code: string, codeOf: CodeOf): string | undefined {
  const here = TABLE_HELPER.exec(code)?.[1];
  if (here !== undefined) return here;
  for (const [, names = '', spec = ''] of code.matchAll(IMPORTED)) {
    const from = codeOf(spec) ?? '';
    const helper = TABLE_HELPER.exec(from)?.[1];
    if (helper === undefined) continue;
    const exported = [...from.matchAll(EXPORTED)].flatMap(([, list = '']) => bindings(list));
    const outside = exported.find(([local]) => local === helper)?.[1];
    const local = bindings(names).find(([name]) => name === outside)?.[1];
    if (local !== undefined) return local;
  }
  return undefined;
}

/**
 * The preload table Bun writes into an island that has an `import()` anywhere behind it, as the
 * arguments of one call of that helper: `(import.meta.url,["id",…],[["./x.js",2],["./chunk-ab.js"]],0)`.
 * A row is a file and the rows it needs, the last argument is the island's own row. Before an
 * `import()` the browser is told to fetch that file's row, and all it needs, at once.
 */
const TABLE =
  /(?<![\w$.#])([\w$]+)\(import\.meta\.url,\[[^\]]*\],(\[(?:\["[^"\\]*"(?:,\d+)*\],?)+\]),(\d+)\)/g;

/**
 * Every file of the preload table in `code`, but for the island's own row: nobody asks for that. Bun
 * writes its one call right behind the imports, so it is the helper's first. Any other is the app's,
 * whatever its arguments look like: a method, another function, an inner scope using the name again.
 */
function preloaded(code: string, codeOf: CodeOf): readonly string[] {
  const calls = [...code.matchAll(TABLE)];
  const helper = calls.length === 0 ? undefined : tableHelperIn(code, codeOf);
  const [, , rows = '', own] = calls.find(([, called]) => called === helper) ?? [];
  return [...rows.matchAll(/\["([^"]*)"/g)].flatMap(([, file = ''], at) =>
    at === Number(own) ? [] : [file],
  );
}

/**
 * Every relative file `code` names, exactly as it is written there. The one reader of them: what
 * `linkOutputs` renames and what `refuseUnserved` looks for afterwards are the same names, so a file
 * is never renamed in one place and left under its old name in another.
 */
export function filesNamedIn(code: string, codeOf: CodeOf): ReadonlyMap<string, Named> {
  const named = new Map<string, Named>(preloaded(code, codeOf).map((file) => [file, 'preload']));
  for (const { kind, path } of new Bun.Transpiler({ loader: 'js' }).scan(code).imports) {
    const how = LOADS.get(kind);
    if (how === undefined || !path.startsWith('.') || named.get(path) === 'load') continue;
    named.set(path, how);
  }
  return named;
}

/**
 * Every output linked, leaves first: an output's bytes NAME the chunks it imports, so its final
 * code — and so its name — exists only once theirs do. The identity is `contentHash` of exactly the
 * code returned, so one name is one byte string across every build that ever emits it.
 */
export function linkOutputs(outputs: readonly BuiltOutput[]): readonly LinkedFile[] {
  const byName = new Map(outputs.map((one) => [posix.basename(one.path), one]));
  const linked = new Map<string, LinkedFile>();
  const visiting = new Set<string>();
  const codeOf: CodeOf = (spec) => byName.get(posix.basename(spec))?.code;

  const link = (output: BuiltOutput): LinkedFile => {
    const known = linked.get(output.path);
    if (known !== undefined) return known;
    if (visiting.has(output.path)) throw cycle(output);
    visiting.add(output.path);
    let code = output.code;
    const imports: string[] = [];
    const atLoad = new Set<string>();
    for (const [spec, how] of filesNamedIn(output.code, codeOf)) {
      const dep = byName.get(posix.basename(spec));
      if (dep === undefined) continue;
      const name = sharedChunkName(link(dep).identity);
      // The table names what its parts import too: those are theirs, found through them.
      if (how !== 'preload') imports.push(name);
      if (how === 'load') atLoad.add(name);
      // The quoted literal, whole: Bun writes every specifier double-quoted, and a chunk name is a
      // hash no program text contains by accident. Relative, so it resolves beside the importer
      // under any base path — `/islands/` served, a temp directory in `mountIsland`.
      code = code.split(JSON.stringify(spec)).join(JSON.stringify(`./${name}`));
    }
    const done: LinkedFile = {
      path: output.path,
      ...(output.file === undefined ? {} : { file: output.file }),
      identity: contentHash(code),
      code,
      imports: [...new Set(imports)].sort(),
      lazy: [...new Set(imports)].filter((name) => !atLoad.has(name)).sort(),
      ...(output.map === undefined ? {} : { map: output.map }),
    };
    visiting.delete(output.path);
    linked.set(output.path, done);
    return done;
  };

  return outputs.map(link);
}

/**
 * Two outputs importing each other: esbuild-family splitting does not emit one between chunks, and
 * a name that is a hash of bytes containing the other's name has no answer for it. Refused by
 * name rather than answered with a name that ignores an edge.
 */
function cycle(output: BuiltOutput): IslandBuildFailedError {
  return new IslandBuildFailedError({
    file: output.file ?? output.path,
    logs: `the island build emitted a chunk import cycle through ${output.path}, so its outputs cannot each be named by their own bytes`,
  });
}
