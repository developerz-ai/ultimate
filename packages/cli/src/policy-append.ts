// A second permission set into a slice's existing `policy.ts`: the generated module's body
// appended, its imports folded into the ones already there. A pure merge edit over two sources —
// `x g policy <name> --feature <slice>` used to overwrite the author's rules or refuse outright.

import { bindingImports, withImportLine } from './source-imports';

/** `import { a, b } from 'm';` on one line: the shape every policy template emits. */
const NAMED_IMPORT = /^import \{ (?<names>[^}]+) \} from '(?<from>[^']+)';$/;

/** Every top-level binding a module exports by declaration. */
const exportedNames = (source: string): ReadonlySet<string> =>
  new Set(
    [...source.matchAll(/^export (?:const|let|function|class|interface|type|enum) (\w+)/gm)].map(
      (match) => match[1] ?? '',
    ),
  );

/** Biome's order for named specifiers, case-folded and by code unit: never `Intl`, whose order
 * moves with the machine's ICU. */
const sortNames = (names: readonly string[]): readonly string[] =>
  [...names].sort((a, b) => {
    const [x, y] = [a.toLowerCase(), b.toLowerCase()];
    return x < y ? -1 : x > y ? 1 : 0;
  });

const namesIn = (list: string): readonly string[] =>
  list
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');

/** `existing` with each named import of `wanted` present, merged into one from the same module. */
function foldImports(existing: string, wanted: readonly string[]): string {
  let source = existing;
  for (const line of wanted) {
    const groups = NAMED_IMPORT.exec(line)?.groups;
    if (groups === undefined) continue;
    const from = groups['from'] ?? '';
    const names = namesIn(groups['names'] ?? '');
    const statements = bindingImports(source);
    const held = statements.find(
      (one) =>
        one.specifier === from &&
        !one.typeOnly &&
        one.named !== undefined &&
        one.defaultName === undefined,
    );
    if (held === undefined) {
      // Before the first package that sorts after it; a relative import is a later group.
      const isLater = (specifier: string) => !specifier.startsWith('.') && specifier > from;
      source = withImportLine(source, line, statements, isLater);
      continue;
    }
    const own = (held.named ?? []).map((name) => name.text);
    const merged = sortNames([...new Set([...own, ...names])]);
    source = `${source.slice(0, held.start)}import { ${merged.join(', ')} } from '${from}';${source.slice(held.end)}`;
  }
  return source;
}

/**
 * `existing` with `generated`'s permission set appended, or `undefined` when the two cannot be
 * merged: `generated` exports a name `existing` already does (the same set, generated again), or
 * an import is in a shape this does not read. Nothing the author wrote is moved or rewritten
 * except an import line gaining a specifier.
 */
export function appendPolicy(existing: string, generated: string): string | undefined {
  const held = exportedNames(existing);
  const adding = exportedNames(generated);
  if (adding.size === 0 || [...adding].some((name) => held.has(name))) return undefined;
  const lines = generated.split('\n');
  const lastImport = lines.findLastIndex((line) => line.startsWith('import '));
  if (lastImport === -1) return undefined;
  const imports = lines.slice(0, lastImport + 1).filter((line) => line.startsWith('import '));
  if (imports.some((line) => !NAMED_IMPORT.test(line))) return undefined;
  const body = lines
    .slice(lastImport + 1)
    .join('\n')
    .trim();
  return `${foldImports(existing, imports).trimEnd()}\n\n${body}\n`;
}
