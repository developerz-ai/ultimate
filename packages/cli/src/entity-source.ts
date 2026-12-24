// What an `entity.ts` on the app's disk declares, read off its syntax and never its layout: any
// indentation, either quote, a call wrapped over lines, a comment beside a column. Generators ask
// it which columns a slice has, and it says when it cannot tell: a guess is a column the app's
// table does not have, in a file that does not compile.

import { literalValue, maskOf, readList, readProperties } from './source-list-edit';

export interface EntityColumn {
  readonly name: string;
  /** The builder the chain starts with: `text` of `text({ max: 200 }).nullable()`. */
  readonly builder: string;
  readonly nullable: boolean;
}

export interface EntityDeclaration {
  /** `export const <binding> = entity(…)`, or `undefined` for a call bound some other way. */
  readonly binding: string | undefined;
  /** The table, or `undefined` when it is not a plain string literal. */
  readonly table: string | undefined;
  /**
   * Every column in order, or `undefined` when the set cannot be read whole: a spread, a shorthand,
   * a `columns` held in a constant, a value that is not a builder call.
   */
  readonly columns: readonly EntityColumn[] | undefined;
}

/** `entity(` as a call of the imported function, never a member (`schema.entity(`). */
const ENTITY_CALL = /(?<![.\w$])entity\s*\(/g;
const BINDING = /\bexport\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*$/;
const BUILDER = /^([A-Za-z_$][\w$]*)\s*\(/;

/** Whether `.nullable()` is a link of the column's OWN chain, not of a call inside its arguments. */
const chainsNullable = (value: string): boolean => {
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? '';
    if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) depth -= 1;
    else if (char === '.' && depth === 0 && /^\.\s*nullable\s*\(/.test(value.slice(index)))
      return true;
  }
  return false;
};

function columnsAt(
  source: string,
  masked: string,
  open: number,
): readonly EntityColumn[] | undefined {
  const list = readList(source, masked, open);
  const properties = readProperties(source, masked, open);
  if (list === undefined || properties.length !== list.entries.length) return undefined;
  const columns: EntityColumn[] = [];
  for (const [index, { key, value }] of properties.entries()) {
    const text = masked.slice(value, list.entries[index]?.end);
    const builder = BUILDER.exec(text)?.[1];
    if (builder === undefined) return undefined;
    columns.push({ name: key, builder, nullable: chainsNullable(text) });
  }
  return columns;
}

/** Every `entity(…)` call in `source`, in order; one in a comment or a string is prose. */
export function entitiesIn(source: string): readonly EntityDeclaration[] {
  const masked = maskOf(source);
  return [...masked.matchAll(ENTITY_CALL)].map((call) => {
    const args = readList(source, masked, call.index + call[0].length - 1)?.entries ?? [];
    const options = args[1] === undefined ? -1 : args[1].start;
    const properties = masked[options] === '{' ? readProperties(source, masked, options) : [];
    const columns = properties.find((property) => property.key === 'columns')?.value;
    return {
      binding: BINDING.exec(masked.slice(0, call.index))?.[1],
      table: literalValue(args[0]?.text ?? ''),
      columns:
        columns !== undefined && masked[columns] === '{'
          ? columnsAt(source, masked, columns)
          : undefined,
    };
  });
}

/** The first table an `entity.ts` names as a literal: the one its slice is about. */
export const tableIn = (source: string): string | undefined =>
  entitiesIn(source).find((one) => one.table !== undefined)?.table;
