// Which islands each route renders: the ones its page names, plus a shared frame's when the page
// imports the frame (`island-groups.ts` reads who names what). Walked by NAME, never by file: a
// page taking a button from a barrel that also exports the frame renders no frame island, and
// counting one would share Solid on a route that has one copy of it (`island-route-share.ts`).
//
// Loaded by `import()`, only when an app builds two or more Solid groups (`island-bundle.ts`).

// why: Bun ships no path API; modules are read from the app root their graph is relative to.
import { join } from 'node:path';
import type { IslandReferences } from './island-groups';
import { routeFiles } from './island-groups';
import { clauseBindings } from './island-vendor-imports';
import { resolveImport } from './module-imports';
import { hasPathSegment, isPathUnder } from './path-segments';
import { posixRelative } from './posix-path';

/** Everything a module exports, asked for at once: a page, or a namespace import. */
const EVERY = '*';

interface Edge {
  /** The name the target must export, or `EVERY`. */
  readonly name: string;
  readonly specifier: string;
}

interface Module {
  /** What the module's own code imports: reached once any of its own declarations is rendered. */
  readonly imports: readonly Edge[];
  /** `export { a as b } from './x'`, by the name it exports. */
  readonly forwards: ReadonlyMap<string, Edge>;
  /** `export * from './x'`: asked for a name nothing else here exports. */
  readonly stars: readonly string[];
  readonly exports: ReadonlySet<string>;
}

const NOTHING: Module = { imports: [], forwards: new Map(), stars: [], exports: new Set() };

// Read off the transpiler's output, which has one spelling of each form, no comment and no import
// that is unused or only a type — an import nothing uses renders nothing.
const transpiler = new Bun.Transpiler({
  loader: 'tsx',
  deadCodeElimination: false,
  trimUnusedImports: true,
});
const IMPORT =
  /\bimport\s+(?:([\w$]+)\s*,?\s*)?(?:(\*)\s*as\s+[\w$]+\s*|\{([^}]*)\}\s*)?from\s*"([^"]+)"/g;
const FORWARD = /\bexport\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g;
const STAR = /\bexport\s*\*\s*(?:as\s+([\w$]+)\s*)?from\s*"([^"]+)"/g;

function parse(source: string): Module {
  let code: string;
  let exported: readonly string[];
  try {
    code = transpiler.transformSync(source);
    exported = transpiler.scan(source).exports;
  } catch {
    // Its own load reports it (`X_APP_MODULE_LOAD_FAILED`); a byte saving never fails a build.
    return NOTHING;
  }
  const imports: Edge[] = [];
  for (const [, whole, star, named, specifier = ''] of code.matchAll(IMPORT)) {
    if (whole !== undefined) imports.push({ name: 'default', specifier });
    if (star !== undefined) imports.push({ name: EVERY, specifier });
    for (const [name] of clauseBindings(named ?? '')) imports.push({ name, specifier });
  }
  const forwards = new Map<string, Edge>();
  for (const [, clause = '', specifier = ''] of code.matchAll(FORWARD)) {
    for (const [name, as] of clauseBindings(clause)) forwards.set(as, { name, specifier });
  }
  const stars: string[] = [];
  for (const [, as, specifier = ''] of code.matchAll(STAR)) {
    if (as === undefined) stars.push(specifier);
    else forwards.set(as, { name: EVERY, specifier });
  }
  return { imports, forwards, stars, exports: new Set(exported) };
}

/** The edges followed when `name` is asked of `module`, and whether its own code renders for it. */
function ask(module: Module, name: string): { own: boolean; edges: readonly Edge[] } {
  const stars = (wanted: string) => module.stars.map((specifier) => ({ name: wanted, specifier }));
  if (name === EVERY) {
    return { own: true, edges: [...module.imports, ...module.forwards.values(), ...stars(EVERY)] };
  }
  const forward = module.forwards.get(name);
  if (forward !== undefined) return { own: false, edges: [forward] };
  if (module.exports.has(name)) return { own: true, edges: module.imports };
  return { own: false, edges: stars(name) };
}

/**
 * Route file → every island it renders. What a page names counts whether or not a given request
 * renders it, as the grouping has it; so does an island of a frame the page imports by name.
 */
export async function renderedIslands(
  root: string,
  { pages, frames }: IslandReferences,
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  if (frames.size === 0) return pages;
  const parsed = new Map<string, Promise<Module>>();
  const moduleAt = (file: string): Promise<Module> => {
    const known = parsed.get(file);
    if (known !== undefined) return known;
    const read = Bun.file(join(root, file))
      .text()
      .then(parse, () => NOTHING);
    parsed.set(file, read);
    return read;
  };
  const targets = new Map<string, string | undefined>();
  /** The app's own module `specifier` names from `file`, or none: a package declares no frame. */
  const targetOf = (file: string, specifier: string): string | undefined => {
    const from = join(root, file);
    const key = `${file}\n${specifier}`;
    if (targets.has(key)) return targets.get(key);
    const absolute = resolveImport(specifier, from);
    const local =
      absolute !== undefined && /\.[jt]sx?$/.test(absolute) && isPathUnder(root, absolute)
        ? posixRelative(root, absolute)
        : undefined;
    const target = local === undefined || hasPathSegment(local, 'node_modules') ? undefined : local;
    targets.set(key, target);
    return target;
  };
  const rendered = new Map<string, ReadonlySet<string>>();
  for (const page of await routeFiles(root)) {
    const found = new Set(pages.get(page));
    // One entry per module AND name, so a cycle ends and a module asked twice is read once each way.
    const seen = new Set<string>();
    const stack = [{ file: page, name: EVERY }];
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      const key = `${next.file}\n${next.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const { own, edges } = ask(await moduleAt(next.file), next.name);
      if (own) for (const island of frames.get(next.file) ?? []) found.add(island);
      for (const edge of edges) {
        const file = targetOf(next.file, edge.specifier);
        if (file !== undefined) stack.push({ file, name: edge.name });
      }
    }
    if (found.size > 0) rendered.set(page, found);
  }
  return rendered;
}
