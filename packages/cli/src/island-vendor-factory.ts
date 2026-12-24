// The vendor as a FUNCTION: one downloaded Solid, called once per island group for a Solid of its
// own (`island-vendor-link.ts`). Sharing the bytes shares no reactive system.
//
// Islands built apart have always had separate systems, and one shared instance is not the same
// page: an uncaught error in an effect halts the whole system it happened in, and a pending read
// holds back every write of its tick, so a page's bug froze the frame's islands (measured As of
// 2026-12-23, solid-js 2.0.5).

// why: Bun ships no path API; the vendor's URL is its directory joined to its new name.
import { posix } from 'node:path';
import { contentHash } from '@ultimat3/render/server';
import { IslandBuildFailedError } from './errors';
import { stableChunk } from './island-identity';
import type { VendorChunk } from './island-vendor';
import { clauseBindings, VENDOR_PACKAGES, vendorSpecifierSource } from './island-vendor-imports';

/** The one export statement Bun ends a bundled entry with. */
const EXPORTS = /export\s*\{([^{}]*)\}\s*;?\s*$/;

/**
 * `vendor`, its one file wrapped so that evaluating it runs nothing: `default(key)` runs Solid the
 * first time a key asks and answers that key the same one after. Its names come off the answer
 * rather than as live bindings, which is the same thing for Solid: it reassigns no export
 * (`island-vendor-factory.test.ts` holds it to that).
 */
export function factoryVendor(vendor: VendorChunk): VendorChunk {
  const [file, ...more] = vendor.files;
  const clause = EXPORTS.exec(file?.code ?? '');
  const names = clauseBindings(clause?.[1] ?? '');
  const scanned = new Bun.Transpiler({ loader: 'js' }).scan(file?.code ?? '');
  const whole = scanned.imports.length === 0 && scanned.exports.length === names.length;
  if (file === undefined || more.length > 0 || clause === null || !whole) {
    throw new IslandBuildFailedError({
      file: 'solid-js',
      logs: "the bundled Solid is not one file ending in one export list, so it cannot be shared between a route's islands; islands: { vendorSolid: false } in app.config.ts builds each island with its own copy",
    });
  }
  const answer = names.map(([local, name]) => (local === name ? name : `${name}:${local}`));
  const code =
    `const made={};export default(key)=>made[key]??=(()=>{${file.code.slice(0, clause.index)}\n` +
    `return{${answer.join(',')}}})();\n`;
  const identity = contentHash(code);
  const url = `${posix.dirname(file.url)}/vendor-solid.${identity}.js`;
  return {
    specifierOf: () => `./${posix.basename(url)}`,
    files: [{ url, loads: [url], ...stableChunk(url, identity, code) }],
  };
}

/**
 * `code` with its placeholder imports taken off the vendor's function instead, called with `key`:
 * the files of one group pass one key and so hold one Solid, as one build of them would. A form
 * this does not read (`export … from`) is left as its placeholder, and the caller does not share.
 */
export function ownSolid(code: string, nonce: string, specifier: string, key: string): string {
  const taken: string[] = [];
  let rest = code;
  for (const pkg of VENDOR_PACKAGES) {
    const imported = new RegExp(
      `\\bimport\\s*(?:\\{([^}]*)\\}\\s*from\\s*)?${vendorSpecifierSource(pkg, nonce)}\\s*;?`,
      'g',
    );
    rest = rest.replace(imported, (_, clause: string | undefined) => {
      for (const [name, local] of clauseBindings(clause ?? '')) {
        taken.push(name === local ? name : `${name}:${local}`);
      }
      return '';
    });
  }
  if (rest === code) return code;
  // A name the island's own minified code does not hold, found the same way on every build.
  let solidOf = 'solidOf';
  while (code.includes(solidOf)) solidOf += '_';
  return `import ${solidOf} from${JSON.stringify(specifier)};const{${taken.join(',')}}=${solidOf}(${JSON.stringify(key)});${rest}`;
}
