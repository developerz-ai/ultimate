// One named import dropped from an `import { … } from '…'` declaration, the rest reprinted as Biome
// prints it: on one line when it fits the formatter's width, one specifier per line when not, and
// the whole declaration gone when it named nothing else.

import { type AstNode, child, children, type TextEdit } from './filtered-write-chain-ast';
import { type AppFormat, fitsWidth } from './solid-2-format';

/**
 * Whether `statement` is named imports alone with no comment before its module name: only then
 * do its braces delimit its specifiers, so a `/* } *\/` never passes for the closing one.
 */
export function plainImport(source: string, statement: AstNode): boolean {
  const from = child(statement, 'source');
  const specifiers = children(statement, 'specifiers');
  return (
    from !== undefined &&
    specifiers.every((specifier) => specifier.type === 'ImportSpecifier') &&
    !/\/[*/]/.test(source.slice(statement.start, from.start))
  );
}

/** The edit removing `local` from `statement`; none when it is no `plainImport`. */
export function importWithout(
  source: string,
  statement: AstNode,
  local: string,
  format: AppFormat,
): readonly TextEdit[] {
  if (!plainImport(source, statement)) return [];
  const specifiers = children(statement, 'specifiers');
  const kept = specifiers
    .map((specifier) => source.slice(specifier.start, specifier.end))
    .filter((text) => text !== local && !text.endsWith(` as ${local}`));
  if (kept.length === specifiers.length) return [];
  if (kept.length === 0) {
    const end = source[statement.end] === '\n' ? statement.end + 1 : statement.end;
    return [{ start: statement.start, end, text: '' }];
  }
  const head = source.slice(statement.start, source.indexOf('{', statement.start));
  const tail = source.slice(source.lastIndexOf('}', statement.end) + 1, statement.end);
  const flat = `${head}{ ${kept.join(', ')} }${tail}`;
  const text = fitsWidth(flat, format)
    ? flat
    : `${head}{\n${kept.map((one) => `${format.unit}${one},`).join('\n')}\n}${tail}`;
  return [{ start: statement.start, end: statement.end, text }];
}
