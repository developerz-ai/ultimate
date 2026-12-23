// The import statements of a module, read whatever way the app's formatter spells them: either
// quote, a semicolon or none, one line or several. Every generator that adds an import asks here
// what is imported already: a reader that knew only `from '…';` found nothing in a double-quoted
// file and imported the same name a second time.

import { endOfLiteral, QUOTES } from '@ultimat3/core';
import { maskOf } from './source-list-edit';

export interface ImportedName {
  /** The name in the module it comes from; what `as` renames. */
  readonly imported: string;
  readonly local: string;
  /** The name as written: `type Post`, `catalog as en`. */
  readonly text: string;
}

export interface SourceImport {
  /** Index of the `import` keyword. */
  readonly start: number;
  /** Past the statement's last character, its `;` included. */
  readonly end: number;
  readonly specifier: string;
  /** `import type { … }`, whole. */
  readonly typeOnly: boolean;
  /** `import * as api from …`: `api`. */
  readonly namespace?: string;
  /** `import en from …`: `en`. */
  readonly defaultName?: string;
  /** The `{ … }` list, in order. `undefined` for a statement with none. */
  readonly named?: readonly ImportedName[];
}

const IMPORT = /^import\b/gm;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

const namedOf = (list: string): readonly ImportedName[] =>
  list.split(',').flatMap((part) => {
    const text = part.trim();
    const words = text.split(/\s+/);
    // `type` is a modifier in front of a name (`type T`, `type A as B`) and a name of its own
    // everywhere else (`type`, `type as T`): only a modifier makes the count of words even.
    const [imported = '', , local = imported] = words.length % 2 === 0 ? words.slice(1) : words;
    return IDENTIFIER.test(local) ? [{ imported, local, text }] : [];
  });

/** Every top-level static import, in source order. One in a comment or a string is prose. */
export function readImports(source: string): readonly SourceImport[] {
  const masked = maskOf(source);
  const found: SourceImport[] = [];
  for (const { index: start } of masked.matchAll(IMPORT)) {
    let quote = start + 'import'.length;
    // The clause holds no string, so the first quote opens the specifier. A `(`, a `.` or a `;`
    // before it is a dynamic import, `import.meta` or a statement this does not read.
    while (
      quote < masked.length &&
      !QUOTES.has(masked[quote] ?? '') &&
      !/[(.;=]/.test(masked[quote] ?? '')
    ) {
      quote += 1;
    }
    if (!QUOTES.has(masked[quote] ?? '')) continue;
    const close = endOfLiteral(source, quote);
    const clause = masked
      .slice(start + 'import'.length, quote)
      .trim()
      .replace(/\bfrom$/, '')
      .trim();
    const typeOnly = /^type\b(?!\s*,|$)/.test(clause);
    const body = typeOnly ? clause.replace(/^type\s+/, '') : clause;
    const list = /\{([^}]*)\}/.exec(body)?.[1];
    const namespace = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(body)?.[1];
    const defaultName = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(body)?.[1];
    const tail = /^(?:\s*with\s*\{[^}]*\})?[^\S\n]*;?/.exec(masked.slice(close))?.[0] ?? '';
    found.push({
      start,
      end: close + tail.trimEnd().length,
      specifier: source.slice(quote + 1, close - 1),
      typeOnly,
      ...(namespace === undefined ? {} : { namespace }),
      ...(defaultName === undefined ? {} : { defaultName }),
      ...(list === undefined ? {} : { named: namedOf(list) }),
    });
  }
  return found;
}

/** Whether `source` imports anything from `specifier`. */
export const importsFrom = (source: string, specifier: string): boolean =>
  readImports(source).some((one) => one.specifier === specifier);

/** The statements that bind a name: every import but `import './x.css'`. */
export const bindingImports = (source: string): readonly SourceImport[] =>
  readImports(source).filter(
    (one) =>
      one.namespace !== undefined || one.defaultName !== undefined || one.named !== undefined,
  );

/** What a statement binds in this module. */
export const boundBy = (statement: SourceImport): readonly string[] => [
  ...(statement.namespace === undefined ? [] : [statement.namespace]),
  ...(statement.defaultName === undefined ? [] : [statement.defaultName]),
  ...(statement.named ?? []).map((name) => name.local),
];

/**
 * `source` with `line` as its own row: above the first import `isLater` says belongs after it, else
 * below the last of `among`, else at `fallback`.
 */
export function withImportLine(
  source: string,
  line: string,
  among: readonly SourceImport[],
  isLater: (specifier: string) => boolean,
  fallback = 0,
): string {
  const later = among.find((one) => isLater(one.specifier));
  const last = among.at(-1);
  const at = later?.start ?? (last === undefined ? fallback : lineAfter(source, last));
  const head = source.slice(0, at);
  return `${head}${head === '' || head.endsWith('\n') ? '' : '\n'}${line}\n${source.slice(at)}`;
}

/** Index of the line after `statement`: where a line inserted below it goes. */
const lineAfter = (source: string, statement: SourceImport): number => {
  const newline = source.indexOf('\n', statement.end);
  return newline === -1 ? source.length : newline + 1;
};
