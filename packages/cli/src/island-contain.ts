// An uncaught error stays in the island it happened in, for the islands of one route group: each
// island root gets a boundary. An island built alone has a Solid of its own and none of this
// (`island-bundle.ts`).
//
// The group is one build and one Solid, and Solid halts the WHOLE system on an error no boundary
// takes, so one island's bug froze every other island of the page until a reload (measured As of
// 2026-12-23, solid-js 2.0.5).
//
// A boundary, never a Solid per island: module state in a group's shared chunk is one per page
// (docs/architecture/21-client-data-layer.md), and a signal there is reactive in every island only
// while they run on one Solid. What that leaves shared is Solid's own batching: a signal written in
// the same tick as the write that sends another island's read pending waits for that read.

import type { BunPlugin } from 'bun';
import { appSolidPath, resolveAppSolid } from './island-solid-dedupe';

const WEB = '@solidjs/web';
const NAMESPACE = 'ultimate-island-contain';

/**
 * Solid's `render` with a boundary at the root. `untrack`: Solid runs a root's code once, whatever
 * it reads, and a boundary's content is a computation that would run again.
 *
 * An error on the first pass is thrown, as Solid throws it, with the element as it was found: the
 * caller's `mountOver` puts the server's markup back and the runtime marks the island failed. A
 * later one goes to `reportError`, the channel Solid's own halt uses and `clientErrors` listens on.
 * The boundary answers the nodes already on screen, so the island shows its last good state, and
 * Solid redraws it as soon as what threw reads a value it can draw.
 */
const RENDER = `
const raise = (error) =>
  typeof reportError === 'function' ? reportError(error) : setTimeout(() => { throw error; });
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

/** Every name `@solidjs/web` exports, but the one replaced: named, so tree shaking still sees each. */
async function otherExports(root: string, development: boolean): Promise<readonly string[]> {
  const app = await resolveAppSolid(root, WEB);
  const path = app === null ? undefined : appSolidPath(app, WEB, development);
  // No copy in the app: the build says so itself, at the import this module makes of it.
  if (path === undefined) return [];
  const { exports } = new Bun.Transpiler({ loader: 'js' }).scan(await Bun.file(path).text());
  return exports.filter((name) => name !== 'render' && name !== 'default');
}

/**
 * Answers `@solidjs/web` for every module of a group with the wrapper, and leaves the wrapper's own
 * import of it to the plugins after this one: the app's one copy, or a vendor's placeholder.
 */
export function containPlugin(root: string, development: boolean): BunPlugin {
  return {
    name: 'ultimate-island-contain',
    setup(build) {
      build.onResolve({ filter: /^@solidjs\/web$/ }, (args) =>
        args.namespace === NAMESPACE ? undefined : { path: WEB, namespace: NAMESPACE },
      );
      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, async () => ({
        contents:
          `import { createErrorBoundary, untrack } from 'solid-js';\n` +
          `import { render as draw } from '${WEB}';\n` +
          `export { ${(await otherExports(root, development)).join(', ')} } from '${WEB}';\n${RENDER}`,
        loader: 'js',
      }));
    },
  };
}
