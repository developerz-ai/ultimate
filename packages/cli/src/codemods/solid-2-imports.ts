// major 32: Solid 2 moved its DOM renderer into `@solidjs/web`. In an app's own `.ts`/`.tsx`, every
// `solid-js/web` import and the `JSX` type move there — the two renames that are the same edit in
// every file. A `JSX` in a value import is reported.

// The rest of Solid's 2.0 migration changes behaviour, so each part is its own codemod
// (`on-mount.ts`, `solid-2-effect-split.ts`, `solid-2-attribute-case.ts`) or the author's.

import type { BabelNode } from '@babel/core';
import { maskLiterals, stripComments } from '@ultimat3/core';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';
import { visitSolidSource } from './solid-2-source';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const MODULE_SOURCE = new Set([
  'ImportDeclaration',
  'ExportNamedDeclaration',
  'ExportAllDeclaration',
  'ImportExpression',
  'TSImportType',
]);

type SourceEdit = { readonly start: number; readonly end: number; readonly text: string };

/** The source-side name of a named import or re-export. */
function isJsxName(specifier: BabelNode): boolean {
  const original = specifier.type === 'ExportSpecifier' ? specifier.local : specifier.imported;
  return original?.name === 'JSX' || original?.value === 'JSX';
}

/** Lift JSX with its local import or public export name intact. */
function liftJsx(source: string, node: BabelNode): SourceEdit | undefined {
  const { start, end, specifiers } = node;
  if (typeof start !== 'number' || typeof end !== 'number' || specifiers === undefined) {
    return undefined;
  }
  const statement = source.slice(start, end);
  // Rebuilding a declaration with comments could detach them from their binding.
  if (stripComments(statement) !== statement) return undefined;
  const jsx = specifiers.filter(isJsxName);
  const kept = specifiers.filter((specifier) => !isJsxName(specifier));
  const names = (list: readonly BabelNode[]): string | undefined => {
    const bindings: string[] = [];
    for (const { start: from, end: to } of list) {
      if (typeof from !== 'number' || typeof to !== 'number') return undefined;
      bindings.push(source.slice(from, to));
    }
    return bindings.join(', ');
  };
  const keptNames = names(kept);
  const jsxNames = names(jsx);
  const literalStart = node.source?.start;
  if (keptNames === undefined || jsxNames === undefined || typeof literalStart !== 'number') {
    return undefined;
  }
  const quote = source[literalStart] === '"' ? '"' : "'";
  const verb = node.type === 'ImportDeclaration' ? 'import' : 'export';
  const from =
    keptNames === '' ? '' : `${verb} type { ${keptNames} } from ${quote}solid-js${quote};\n`;
  const text = `${from}${verb} type { ${jsxNames} } from ${quote}@solidjs/web${quote};`;
  return { start, end, text };
}

/** A one-line `@solidjs/web` import, as the two renames above write it. */
const WEB_IMPORT = /^import (?:type )?\{[^}]*\} from (['"])@solidjs\/web\1;?$/;
/** The specifier a top-level import statement's last line names. */
const SOURCE = /from\s*(['"])([^'"]+)\1;?\s*$|^import\s*(['"])([^'"]+)\3;?\s*$/;

/**
 * Where Biome's import sorter wants a package specifier: `node:`/`bun:` first, then packages in
 * order, then relative paths. A renamed import left where `solid-js/web` sat is out of that order,
 * and `x verify`'s lint refuses the file (`organizeImports`).
 */
const rank = (source: string): string =>
  source.startsWith('.') ? `2${source}` : /^[a-z]+:/.test(source) ? `0${source}` : `1${source}`;

/**
 * Moves each one-line `@solidjs/web` import of the file's first import block to its sorted place,
 * keeping the order between two of them (the type import before the value one, as written). Any
 * statement this cannot read — a multi-line import's opening lines — stays exactly where it is.
 */
function placeWebImports(source: string): string {
  const lines = source.split('\n');
  const masked = maskLiterals(source).split('\n');
  const start = masked.findIndex((line) => line.startsWith('import '));
  if (start === -1) return source;
  // The block: consecutive statements from the first import, each ending on its `from` line.
  const statements: { readonly lines: readonly string[]; readonly from: string | undefined }[] = [];
  let at = start;
  while (at < lines.length && (masked[at] ?? '').startsWith('import ')) {
    let end = at;
    while (end < lines.length && SOURCE.exec(lines[end] ?? '') === null) end += 1;
    if (end === lines.length) return source;
    const match = SOURCE.exec(lines[end] ?? '');
    statements.push({ lines: lines.slice(at, end + 1), from: match?.[2] ?? match?.[4] });
    at = end + 1;
  }
  const moved = statements.filter(
    (one) => one.lines.length === 1 && WEB_IMPORT.test(one.lines[0] ?? ''),
  );
  if (moved.length === 0) return source;
  const movedSet = new Set(moved);
  const kept = statements.filter((one) => !movedSet.has(one));
  const after = kept.findIndex(
    (one) => one.from !== undefined && rank(one.from) > rank('@solidjs/web'),
  );
  const index = after === -1 ? kept.length : after;
  const ordered = [...kept.slice(0, index), ...moved, ...kept.slice(index)];
  return [
    ...lines.slice(0, start),
    ...ordered.flatMap((one) => one.lines),
    ...lines.slice(at),
  ].join('\n');
}

async function migrate(app: CodemodApp, path: string): Promise<CodemodResult> {
  const source = await app.read(path);
  if (source === undefined || !source.includes('solid-js')) return NOTHING;
  const edits: SourceEdit[] = [];
  let manualJsx = false;
  const parsed = await visitSolidSource(source, path, ({ node }) => {
    if (!MODULE_SOURCE.has(node.type)) return;
    const dep = node.source;
    if (dep?.type !== 'StringLiteral') return;
    if (
      dep.value === 'solid-js/web' &&
      typeof dep.start === 'number' &&
      typeof dep.end === 'number'
    ) {
      edits.push({ start: dep.start + 1, end: dep.end - 1, text: '@solidjs/web' });
    }
    if (
      (node.type !== 'ImportDeclaration' && node.type !== 'ExportNamedDeclaration') ||
      dep.value !== 'solid-js' ||
      !node.specifiers?.some(isJsxName)
    )
      return;
    const edit =
      node.importKind === 'type' || node.exportKind === 'type' ? liftJsx(source, node) : undefined;
    if (edit === undefined) manualJsx = true;
    else edits.push(edit);
  });
  const skipped =
    !parsed || manualJsx
      ? [
          {
            path,
            reason: !parsed
              ? 'could not parse Solid imports; move any solid-js/web imports and the JSX type to @solidjs/web'
              : 'move the solid-js JSX type to a separate @solidjs/web type import or export, preserving any rename',
          },
        ]
      : [];
  let renamed = source;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    renamed = renamed.slice(0, start) + text + renamed.slice(end);
  }
  const next = renamed === source ? source : placeWebImports(renamed);
  if (next === source) return { changed: [], skipped };
  await app.write(path, next);
  return { changed: [path], skipped };
}

export const codemod: Codemod = {
  id: 'solid-2-imports',
  since: '32.0.0',
  summary: "solid-js/web imports and the JSX type move to @solidjs/web, Solid 2's DOM renderer",
  async run(app) {
    const results: CodemodResult[] = [];
    for (const path of await app.glob('{apps,packages}/**/*.{ts,tsx}')) {
      if (!path.includes('/node_modules/')) results.push(await migrate(app, path));
    }
    return mergeResults(results);
  },
};
