// The first pass of the Solid vendor (#1773): which `solid-js` and `@solidjs/web` names the island
// outputs import, read off their code, and the vendor entry that re-exports exactly those. A group
// builds Solid as an external PLACEHOLDER, so its cached bytes name no vendor hash; the hash only
// exists once every group has said what it imports (`island-vendor-link.ts` swaps it in).

import type { BunPlugin } from 'bun';

/** The packages the vendor answers, in the order a name both export is taken from. */
export const VENDOR_PACKAGES = ['solid-js', '@solidjs/web'] as const;

/**
 * The specifiers the vendor answers. A subpath (`solid-js/internal`, `@solidjs/web/storage`) stays
 * bundled into the island that asks: rare, and each imports the package root, which then resolves
 * here. Solid 2 has no `solid-js/store` or `solid-js/web`: the store is in `solid-js` itself.
 */
export const VENDOR_SPECIFIER = /^(?:solid-js|@solidjs\/web)$/;

export type VendorPackage = (typeof VENDOR_PACKAGES)[number];

/**
 * The specifier an island output imports `pkg` through until it is linked. A scheme no resolver
 * answers and no program text spells, so swapping its quoted literal is exact.
 */
export const vendorPlaceholder = (pkg: string): string => `x-vendor-solid:${pkg}`;

/** What the islands of one build need of one package: named bindings, or all of it. */
export interface PackageNeeds {
  readonly names: Set<string>;
  /** A namespace, dynamic or default import, or a star re-export: every export is reachable. */
  whole: boolean;
}

export type VendorNeeds = Readonly<Record<VendorPackage, PackageNeeds>>;

export function emptyVendorNeeds(): VendorNeeds {
  return {
    'solid-js': { names: new Set(), whole: false },
    '@solidjs/web': { names: new Set(), whole: false },
  };
}

/**
 * The group-side half: every vendored specifier, from any file of the island's graph, is left
 * external as its placeholder. Installed FIRST, ahead of the Solid dedupe, so no Solid file is
 * ever read into an island chunk.
 */
export function vendorPlaceholderPlugin(): BunPlugin {
  return {
    name: 'ultimate-vendor-solid-external',
    setup(build) {
      build.onResolve({ filter: VENDOR_SPECIFIER }, (args) => ({
        path: vendorPlaceholder(args.path),
        external: true,
      }));
    },
  };
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** `{a as b, "c" as d}` → `a`, `c`: the name the package must export. */
const importedNames = (clause: string): readonly string[] =>
  clause
    .split(',')
    .map((binding) => binding.trim().split(/\s+as\s+/)[0] ?? '')
    .filter((name) => name !== '')
    .map((name) => (name.startsWith('"') ? (JSON.parse(name) as string) : name));

/**
 * Adds what `code` imports through each placeholder to `needs`. A named import or re-export and a
 * bare `import"…"` are read; every other occurrence of the quoted placeholder — a namespace, a
 * default, `import()`, `export*` — marks the package whole, so an unread form costs bytes, never a
 * missing binding.
 */
export function readVendorImports(code: string, needs: VendorNeeds): void {
  for (const pkg of VENDOR_PACKAGES) {
    const literal = JSON.stringify(vendorPlaceholder(pkg));
    const occurrences = code.split(literal).length - 1;
    if (occurrences === 0) continue;
    const spec = escaped(literal);
    let read = 0;
    for (const match of code.matchAll(
      new RegExp(`\\b(?:import|export)\\s*\\{([^}]*)\\}\\s*from\\s*${spec}`, 'g'),
    )) {
      read += 1;
      for (const name of importedNames(match[1] ?? '')) needs[pkg].names.add(name);
    }
    read += [...code.matchAll(new RegExp(`\\bimport\\s*${spec}`, 'g'))].length;
    if (read < occurrences) needs[pkg].whole = true;
  }
}

/** The union of what every output imports, or `undefined` when none imports Solid at all. */
export function vendorNeedsOf(
  outputs: readonly { readonly code: string }[],
): VendorNeeds | undefined {
  const needs = emptyVendorNeeds();
  for (const one of outputs) readVendorImports(one.code, needs);
  const any = VENDOR_PACKAGES.some((pkg) => needs[pkg].whole || needs[pkg].names.size > 0);
  return any ? needs : undefined;
}

const sorted = (names: Iterable<string>): readonly string[] =>
  [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * The vendor entry: each named binding re-exported once, from `solid-js` where both packages are
 * asked for it — `@solidjs/web`'s `For`, `Show`, `heldRead` and the rest are re-exports of
 * `solid-js`'s own, so one binding. A package needed whole is a star; two stars drop every name
 * both export as ambiguous, so the named ones (and `DEV`, `solid-js`'s alone) stay explicit.
 */
export function vendorSource(needs: VendorNeeds): string {
  const lines: string[] = [];
  for (const pkg of VENDOR_PACKAGES) {
    if (needs[pkg].whole) lines.push(`export * from '${pkg}';`);
  }
  const solid = new Set(needs['solid-js'].names);
  if (needs['solid-js'].whole && needs['@solidjs/web'].whole) solid.add('DEV');
  const web = sorted(needs['@solidjs/web'].names).filter((name) => !solid.has(name));
  if (solid.size > 0) lines.push(`export { ${sorted(solid).join(', ')} } from 'solid-js';`);
  if (web.length > 0) lines.push(`export { ${web.join(', ')} } from '@solidjs/web';`);
  return [...lines, ''].join('\n');
}
