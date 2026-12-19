// Where a name a declaration uses is DECLARED: followed through its import, aliases, re-export
// lists and `export *` to `<.d.ts path>#<declared name>`. `public-api-symbols.ts` writes one
// `binds` line per reviewed name (`public-api-supertypes.ts`), so a review is held by identity.

import type { DtsModule } from './public-api-dts';
import { REVIEWED_NAMES } from './public-api-supertypes';

export type ModuleOf = (file: string) => DtsModule | undefined;
export type Resolve = (from: string, spec: string) => string | undefined;

/** `binds <local> <origin>` for each reviewed name `text` uses, resolved from `file`; sorted. */
export function bindsReader(moduleOf: ModuleOf, resolve: Resolve) {
  /** Where `name`, as `file` exports it, is declared. */
  const exported = (file: string, name: string, seen: Set<string>): string | undefined => {
    const key = `export ${file}#${name}`;
    const module = moduleOf(file);
    if (module === undefined || seen.has(key)) return undefined;
    seen.add(key);
    const re = module.reexports.find((spec) => spec.name === name);
    if (re !== undefined) {
      const target = resolve(file, re.from);
      return target === undefined ? `${re.from}#${re.local}` : exported(target, re.local, seen);
    }
    const listed = module.lists.find((spec) => spec.name === name);
    if (listed !== undefined) return local(file, listed.local, seen);
    if (module.declarations.some((one) => one.exported && one.name === name)) {
      return `${file}#${name}`;
    }
    for (const star of module.stars) {
      const target = star.as === undefined ? resolve(file, star.from) : undefined;
      const found = target === undefined ? undefined : exported(target, name, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  /** Where `name`, as `file` itself uses it, is declared: its own declaration, or an import's. */
  const local = (file: string, name: string, seen: Set<string>): string | undefined => {
    const module = moduleOf(file);
    if (module === undefined) return undefined;
    if (module.declarations.some((one) => one.name === name)) return `${file}#${name}`;
    const binding = module.imports.find((one) => one.local === name);
    if (binding === undefined) return undefined;
    const target = resolve(file, binding.from);
    if (target === undefined) return `${binding.from}#${binding.imported}`;
    return exported(target, binding.imported, seen);
  };

  return (file: string, text: string): string[] => {
    const module = moduleOf(file);
    if (module === undefined) return [];
    const words = new Set(text.split(/[^\w$]+/));
    const named = (word: string): boolean =>
      REVIEWED_NAMES.has(word) ||
      module.imports.some((one) => one.local === word && REVIEWED_NAMES.has(one.imported));
    const lines: string[] = [];
    for (const word of [...words].filter(named).sort()) {
      const origin = local(file, word, new Set());
      if (origin !== undefined) lines.push(`binds ${word} ${origin}`);
    }
    return lines;
  };
}
