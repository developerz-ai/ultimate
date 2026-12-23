// The two text edits a generator makes to a file the app owns: one keyed line added to an object
// literal, and one import added where the formatter's sorted block would have it. Shared by the
// registrars (`handle-registration.ts`, `admin-registration.ts`) so "in key order, expanded" means
// one thing in both.

import { bindingImports, importsFrom, withImportLine } from './source-imports';
import { maskOf, readList } from './source-list-edit';

const IDENTIFIER = '[A-Za-z_$][\\w$]*';

const keyOf = (item: string): string => item.split(':')[0]?.trim() ?? '';

/** Whether the object body already holds `key` — as `key: value` or as a shorthand. */
export const holdsKey = (body: string, key: string): boolean =>
  new RegExp(`(^|[\\s,{])${key}\\s*[:,]`).test(`${body},`);

/**
 * An object literal's body with `line` on its own row, in key order. A body the author keeps on
 * one line is expanded — an expanded literal is the shape a formatter leaves alone at any length.
 * `indent` is what an entry of this literal is indented by.
 */
export function withKeyedLine(body: string, key: string, line: string, indent: string): string {
  if (!body.includes('\n')) {
    const items = body
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '');
    const lines = [...items.map((item) => `${indent}${item},`), line].sort((a, b) =>
      keyOf(a) < keyOf(b) ? -1 : 1,
    );
    return `\n${lines.join('\n')}\n${indent.slice(2)}`;
  }
  const lines = body.split('\n');
  const isEntry = (text: string): boolean =>
    new RegExp(`^\\s*${IDENTIFIER}\\s*(?:[:,]|$)`).test(text);
  const entry = lines.find(isEntry);
  const own = entry === undefined ? line : `${/^\s*/.exec(entry)?.[0] ?? ''}${line.trimStart()}`;
  const after = lines.findIndex((text) => isEntry(text) && keyOf(text).replace(/,$/, '') > key);
  if (after !== -1) {
    lines.splice(after, 0, own);
    return lines.join('\n');
  }
  // Past the last entry when none sorts later: the row before the closing brace's own indent.
  const rows = withComma(body).split('\n');
  rows.splice(rows.length - 1, 0, own);
  return rows.join('\n');
}

/** The whitespace the line holding `at` starts with. */
const indentAt = (source: string, at: number): string =>
  /^[ \t]*/.exec(source.slice(source.lastIndexOf('\n', at - 1) + 1))?.[0] ?? '';

/** An object's body, its last entry followed by the comma a formatter may have left out. */
function withComma(body: string): string {
  const list = readList(`{${body}}`, maskOf(`{${body}}`), 0);
  const last = list?.entries.at(-1);
  if (list === undefined || last === undefined || list.trailingComma) return body;
  return `${body.slice(0, last.end - 1)},${body.slice(last.end - 1)}`;
}

/**
 * `source` with `rows` as the last properties of the object opening at `open`, on rows of their own
 * above its closing brace. `rows` are written two spaces a level and land at the object's own
 * indentation, tabs included. `undefined` when that brace is not there to find.
 */
export function withLastRows(source: string, open: number, rows: string): string | undefined {
  const list = readList(source, maskOf(source), open);
  if (list === undefined) return undefined;
  const last = list.entries.at(-1);
  const closeLine = source.lastIndexOf('\n', list.close) + 1;
  const ownRow = source.slice(closeLine, list.close).trim() === '';
  const at = ownRow ? closeLine : list.close;
  const head =
    last === undefined || list.trailingComma
      ? source.slice(0, at)
      : `${source.slice(0, last.end)},${source.slice(last.end, at)}`;
  const outer = indentAt(source, open);
  const first = list.entries[0];
  const own = first === undefined ? outer : indentAt(source, first.start);
  const step = own.startsWith(outer) && own !== outer ? own.slice(outer.length) : '  ';
  const placed = rows.replace(/^(?: {2})+/gm, (lead) => outer + step.repeat(lead.length / 2));
  return `${head}${ownRow ? '' : '\n'}${placed}\n${source.slice(at)}`;
}

/** `source` with `line` imported, placed where a sorted import block would have it. */
export function withSortedImport(source: string, line: string, specifier: string): string {
  if (importsFrom(source, specifier)) return source;
  const imports = bindingImports(source);
  // Packages only: a relative import is a LATER group, so it is never what this line sorts against.
  const packages = imports.filter((one) => !one.specifier.startsWith('.'));
  return withImportLine(source, line, packages, (from) => from > specifier, imports[0]?.start);
}
