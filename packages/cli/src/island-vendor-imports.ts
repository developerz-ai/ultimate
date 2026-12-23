// The Solid vendor's first pass (#1773): the `solid-js` / `@solidjs/web` names island outputs
// import, and the vendor entry re-exporting exactly those. Groups build Solid as an external
// placeholder (no vendor hash in cached bytes; `island-vendor-link.ts` swaps it in), carrying a
// per-build nonce so no island's own text can spell one and be rewritten.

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
 * The specifier an island output imports `pkg` through until it is linked: a scheme no resolver
 * answers, holding `nonce` — drawn at random by the build that wrote it and stored beside its
 * output — so no program text can spell it, and swapping its quoted literal is exact.
 */
export const vendorPlaceholder = (pkg: string, nonce: string): string =>
  `x-vendor-solid-${nonce}:${pkg}`;

/** A fresh nonce: one per `buildIslands` call, never derived from anything an island can read. */
export const newVendorNonce = (): string => crypto.randomUUID().replaceAll('-', '');

/** What the islands of one build need of one package: named bindings, or all of it. */
export interface PackageNeeds {
  readonly names: Set<string>;
  /** A namespace, dynamic or default import, or a star re-export: every export is reachable. */
  whole: boolean;
  /** Imported at all — a bare `import'solid-js'` names nothing and still needs the package run. */
  imported: boolean;
}

export type VendorNeeds = Readonly<Record<VendorPackage, PackageNeeds>>;

export function emptyVendorNeeds(): VendorNeeds {
  return {
    'solid-js': { names: new Set(), whole: false, imported: false },
    '@solidjs/web': { names: new Set(), whole: false, imported: false },
  };
}

/**
 * The group-side half: every vendored specifier, from any file of the island's graph, is left
 * external as its placeholder. Installed FIRST, ahead of the Solid dedupe, so no Solid file is
 * ever read into an island chunk.
 */
export function vendorPlaceholderPlugin(nonce: string): BunPlugin {
  return {
    name: 'ultimate-vendor-solid-external',
    setup(build) {
      build.onResolve({ filter: VENDOR_SPECIFIER }, (args) => ({
        path: vendorPlaceholder(args.path, nonce),
        external: true,
      }));
    },
  };
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** The quoted placeholder of `pkg`, as the source of a pattern. */
export const vendorSpecifierSource = (pkg: string, nonce: string): string =>
  escaped(JSON.stringify(vendorPlaceholder(pkg, nonce)));

/** The quoted placeholder where a module specifier stands: after `from`, `import` or `import(`. */
const specifierAt = (pkg: string, nonce: string): RegExp =>
  new RegExp(`(\\bfrom\\s*|\\bimport\\s*(?:\\(\\s*)?)${vendorSpecifierSource(pkg, nonce)}`, 'g');

/** Whether `code` still imports Solid through a placeholder of `nonce`. */
export function holdsVendorSpecifier(code: string, nonce: string): boolean {
  return VENDOR_PACKAGES.some((pkg) => specifierAt(pkg, nonce).test(code));
}

/** `code` with every placeholder specifier swapped for the vendor file of its package. */
export function swapVendorSpecifiers(
  code: string,
  nonce: string,
  specifierOf: (pkg: VendorPackage) => string,
): string {
  let out = code;
  for (const pkg of VENDOR_PACKAGES) {
    out = out.replace(
      specifierAt(pkg, nonce),
      (_, lead: string) => `${lead}${JSON.stringify(specifierOf(pkg))}`,
    );
  }
  return out;
}

/** `a as b, c` → `[['a','b'], ['c','c']]`: each binding of an import or export list, both names. */
export const clauseBindings = (clause: string): readonly (readonly [string, string])[] =>
  clause.split(',').flatMap((binding) => {
    const [from = '', to = from] = binding.trim().split(/\s+as\s+/);
    return from === '' ? [] : [[from, to] as const];
  });

/** `{a as b, "c" as d}` → `a`, `c`: the name the package must export. */
const importedNames = (clause: string): readonly string[] =>
  clauseBindings(clause).map(([name]) =>
    name.startsWith('"') ? (JSON.parse(name) as string) : name,
  );

/**
 * Adds what `code` imports through each placeholder to `needs`. A named import or re-export and a
 * bare `import"…"` are read; every other specifier naming the placeholder — a namespace, a
 * default, `import()`, `export*` — marks the package whole, so an unread form costs bytes, never a
 * missing binding.
 */
export function readVendorImports(code: string, needs: VendorNeeds, nonce: string): void {
  for (const pkg of VENDOR_PACKAGES) {
    const occurrences = [...code.matchAll(specifierAt(pkg, nonce))].length;
    if (occurrences === 0) continue;
    needs[pkg].imported = true;
    const spec = vendorSpecifierSource(pkg, nonce);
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

/**
 * The union of what every output imports, each read under the nonce its group was built with, or
 * `undefined` when none imports Solid at all.
 */
export function vendorNeedsOf(
  outputs: readonly { readonly code: string; readonly nonce: string }[],
): VendorNeeds | undefined {
  const needs = emptyVendorNeeds();
  for (const one of outputs) readVendorImports(one.code, needs, one.nonce);
  return VENDOR_PACKAGES.some((pkg) => needs[pkg].imported) ? needs : undefined;
}

/** What several groups need between them, each needing names only: one vendor's exports. */
export function unionNeeds(all: readonly VendorNeeds[]): VendorNeeds {
  const needs = emptyVendorNeeds();
  for (const one of all) {
    for (const pkg of VENDOR_PACKAGES) {
      for (const name of one[pkg].names) needs[pkg].names.add(name);
      if (one[pkg].imported) needs[pkg].imported = true;
    }
  }
  return needs;
}

const sorted = (names: Iterable<string>): readonly string[] =>
  [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** One file of the vendor: the packages whose placeholders it answers, and its entry source. */
export interface VendorEntry {
  /** `vendor-solid` or `vendor-solid-web`: the served name before its `.<identity>.js`. */
  readonly name: string;
  readonly packages: readonly VendorPackage[];
  readonly source: string;
}

/** One package's own entry: the star, or its names, or only its side effects. */
function packageSource(pkg: VendorPackage, needs: PackageNeeds): string {
  if (needs.whole) return `export * from '${pkg}';\n`;
  if (needs.names.size === 0) return `import '${pkg}';\n`;
  return `export { ${sorted(needs.names).join(', ')} } from '${pkg}';\n`;
}

/**
 * The vendor's entries. Named imports only: ONE entry, each binding re-exported once, from
 * `solid-js` where both packages are asked for it — `@solidjs/web`'s `For`, `Show`, `heldRead`
 * and the rest are re-exports of `solid-js`'s own, so one binding, and a named import sees no
 * namespace. A package needed whole: one entry PER package, built as one split build so they share
 * the implementation, and each namespace holds exactly its package's exports — one star per entry,
 * none made ambiguous by the other's.
 */
export function vendorEntries(needs: VendorNeeds): readonly VendorEntry[] {
  const imported = VENDOR_PACKAGES.filter((pkg) => needs[pkg].imported);
  if (imported.some((pkg) => needs[pkg].whole)) {
    return imported.map((pkg) => ({
      name: pkg === 'solid-js' ? 'vendor-solid' : 'vendor-solid-web',
      packages: [pkg],
      source: packageSource(pkg, needs[pkg]),
    }));
  }
  const solid = needs['solid-js'].names;
  const web = sorted(needs['@solidjs/web'].names).filter((name) => !solid.has(name));
  const lines: string[] = [];
  if (solid.size > 0) lines.push(`export { ${sorted(solid).join(', ')} } from 'solid-js';`);
  else if (needs['solid-js'].imported) lines.push(`import 'solid-js';`);
  if (web.length > 0) lines.push(`export { ${web.join(', ')} } from '@solidjs/web';`);
  // Its names all taken from `solid-js`, the package still runs: what it does on load is kept.
  else if (needs['@solidjs/web'].imported) lines.push(`import '@solidjs/web';`);
  return [{ name: 'vendor-solid', packages: imported, source: [...lines, ''].join('\n') }];
}
