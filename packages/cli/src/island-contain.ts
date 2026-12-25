// An uncaught error stays in the island it happened in, for the islands of one route group: each
// island root gets a boundary, and so does what an island makes outside its root. An island built
// alone has a Solid of its own and none of this (`island-bundle.ts`).
//
// The group is one build and one Solid, and Solid halts the WHOLE system on an error no boundary
// takes, so one island's bug froze every other island of the page until a reload (measured As of
// 2026-12-23, solid-js 2.0.5).
//
// A boundary, never a Solid per island: module state in a group's shared chunk is one per page
// (docs/architecture/21-client-data-layer.md), and a signal there is reactive in every island only
// while they run on one Solid. What that leaves shared is Solid's own batching: a signal written in
// the same tick as the write that sends another island's read pending waits for that read.

// why: Bun ships no path API; a package's directory is matched with its separator.
import { join } from 'node:path';
import type { BunPlugin } from 'bun';
import { importedNames } from './island-contain-names';
import type { AppSolid } from './island-solid-dedupe';
import { appSolidPath, resolveAppSolid } from './island-solid-dedupe';

const CORE = 'solid-js';
const WEB = '@solidjs/web';
const NAMESPACE = 'ultimate-island-contain';
/** What the two wrappers share: a specifier answered here and on no disk. */
const RAISE = `${NAMESPACE}:raise`;

/**
 * The one way out for an error nothing in the island takes: `reportError`, the channel Solid's own
 * halt uses and `clientErrors` listens on. Once per error: a read that failed is thrown again by
 * everything that reads it.
 */
const RAISED = `
const told = new WeakSet();
export function raise(error) {
  if (Object(error) === error) {
    if (told.has(error)) return;
    told.add(error);
  }
  if (typeof reportError === 'function') reportError(error);
  else setTimeout(() => { throw error; });
}
`;

/**
 * Solid's `render` with a boundary at the root. `untrack`: Solid runs a root's code once, whatever
 * it reads, and a boundary's content is a computation that would run again.
 *
 * An error on the first pass is thrown, as Solid throws it, with the element as it was found: the
 * caller's `mountOver` puts the server's markup back and the runtime marks the island failed. A
 * later one is raised. The boundary answers the nodes already on screen, so the island shows its
 * last good state, and Solid redraws it as soon as what threw reads a value it can draw.
 */
const RENDER = `
import { createErrorBoundary, untrack } from '${CORE}';
import { render as draw } from '${WEB}';
export function render(code, element, init, options) {
  const found = [...element.childNodes];
  let drawn = false;
  let first;
  const dispose = draw(() => createErrorBoundary(() => untrack(code), (read) => {
    const error = read();
    if (drawn) raise(error);
    else first ??= { error };
    return [...element.childNodes].filter((node) => !found.includes(node));
  }), element, init, options);
  drawn = true;
  if (first === undefined) return dispose;
  dispose();
  for (const node of found) element.appendChild(node);
  throw first.error;
}
`;

/**
 * Solid's `createEffect`. Solid logs a compute function's throw and hands it to no boundary, so an
 * effect with no error arm gets one that raises it. An effect made with no owner has nothing above
 * it to take what its body throws, so that is raised too.
 */
const EFFECT = `
import { createEffect as effect, getOwner as owned } from '${CORE}';
const alone = (apply) => (value, before) => {
  try { return apply(value, before); } catch (error) { raise(error); }
};
export function createEffect(compute, apply, ...rest) {
  if (typeof apply !== 'function') return effect(compute, apply, ...rest);
  return effect(compute, { effect: owned() ? apply : alone(apply), error: raise }, ...rest);
}
`;

/**
 * Solid's `createRoot`. One made with no owner (a shared module, or straight in `mount`) has no
 * island root above it, so it hangs under a boundary of its own. `code` runs under that boundary's
 * owner and never as its content, so it runs once and what it throws reaches its caller, as from
 * Solid's own. Only in a group that renders: its island roots brought the boundary already.
 */
const ROOT = `
import { createErrorBoundary, createRoot as root, getOwner, runWithOwner } from '${CORE}';
export function createRoot(code, options) {
  if (getOwner()) return root(code, options);
  let owner;
  root(() => createErrorBoundary(() => { owner = getOwner(); }, (read) => raise(read())));
  return runWithOwner(owner, () => root(code, options));
}
`;

/** What each package's wrapper answers itself, by the name it stands for. */
const CONTAINED = {
  [CORE]: { createEffect: EFFECT, createRoot: ROOT },
  [WEB]: { render: RENDER },
} as const;
type SolidPackage = keyof typeof CONTAINED;

/**
 * The module in front of `pkg` for the modules that import it: Solid's own names passed through and
 * the contained ones replaced, those its `importers` ask for and no other.
 */
async function wrapper(
  pkg: SolidPackage,
  app: AppSolid | null,
  development: boolean,
  importers: Readonly<Record<SolidPackage, ReadonlySet<string>>>,
): Promise<string> {
  const path = app === null ? undefined : appSolidPath(app, pkg, development);
  // No copy in the app: the build says so itself, at the import this module makes of it.
  if (path === undefined) return `export * from '${pkg}';`;
  const { exports } = new Bun.Transpiler({ loader: 'js' }).scan(await Bun.file(path).text());
  const asks = async (of: SolidPackage): Promise<(name: string) => boolean> => {
    const names = await importedNames(importers[of], of);
    return (name) => names === 'all' || names.has(name);
  };
  const asked = exports.filter((name) => name !== 'default').filter(await asks(pkg));
  const contained = new Map<string, string>(Object.entries(CONTAINED[pkg]));
  // A boundary is 6.7 kB to a group that draws nothing through Solid, which has none to share.
  if (pkg === CORE && !(await asks(WEB))('render')) contained.delete('createRoot');
  const passed = asked.filter((name) => !contained.has(name));
  return [
    `import { raise } from '${RAISE}';`,
    passed.length === 0 ? '' : `export { ${passed.join(', ')} } from '${pkg}';`,
    ...asked.flatMap((name) => contained.get(name) ?? []),
  ].join('\n');
}

/**
 * Answers `solid-js` and `@solidjs/web` for every module of a group with the wrappers, and leaves
 * the wrappers' own imports of them to the plugins after this one: the app's one copy, or a
 * vendor's placeholder. Solid's own files are left to them too, and so is a module the framework
 * generates, which makes no effect.
 */
export function containPlugin(root: string, development: boolean): BunPlugin {
  return {
    name: NAMESPACE,
    setup(build) {
      const importers = { [CORE]: new Set<string>(), [WEB]: new Set<string>() };
      const apps = { [CORE]: resolveAppSolid(root, CORE), [WEB]: resolveAppSolid(root, WEB) };
      const isSolid = async (file: string): Promise<boolean> =>
        (await Promise.all([apps[CORE], apps[WEB]])).some(
          (app) => app !== null && file.startsWith(join(app.dir, '/')),
        );
      build.onResolve({ filter: /^(?:solid-js|@solidjs\/web)$/ }, async (args) => {
        if (args.namespace !== 'file' || (await isSolid(args.importer))) return undefined;
        importers[args.path === WEB ? WEB : CORE].add(args.importer);
        return { path: args.path, namespace: NAMESPACE };
      });
      build.onResolve({ filter: /^ultimate-island-contain:raise$/ }, ({ path }) => ({
        path,
        namespace: NAMESPACE,
      }));
      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, async ({ path, defer }) => {
        if (path === RAISE) return { contents: RAISED, loader: 'js' };
        const pkg = path === WEB ? WEB : CORE;
        // Until every other module is loaded, and so every importer known.
        await defer();
        return {
          contents: await wrapper(pkg, await apps[pkg], development, importers),
          loader: 'js',
        };
      });
    },
  };
}
