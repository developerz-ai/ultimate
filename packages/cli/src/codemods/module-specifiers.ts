// The module specifiers a source file names — import/export `from`, `import()`, `require()`, Bun's
// `mock.module()`, `import.meta.resolve()`, `new URL(…, import.meta.url)`, `import('…')` types —
// read off Babel's tree, and where a relative one lands: the file and how it was spelled.

// why: Bun exposes no posix path join/relative; app paths are posix whatever the host.
import { posix } from 'node:path';
import type { CodemodApp } from './codemod';
import {
  type AstNode,
  child,
  children,
  field,
  identifier,
  isCall,
  memberName,
  walk,
} from './filtered-write-chain-ast';

export interface Specifier {
  /** The literal's span, quotes (or backticks) included. */
  readonly start: number;
  readonly end: number;
  readonly value: string;
}

const DECLARATIONS = new Set([
  'ImportDeclaration',
  'ExportNamedDeclaration',
  'ExportAllDeclaration',
]);

/** A string literal, or a template literal with no `${…}`: a specifier fixed in the source. */
const literal = (node: AstNode | undefined): Specifier | undefined => {
  if (node === undefined) return undefined;
  let value: unknown;
  if (node.type === 'StringLiteral') value = field(node, 'value');
  else if (node.type === 'TemplateLiteral' && children(node, 'expressions').length === 0) {
    const quasi = children(node, 'quasis')[0];
    const parts = quasi === undefined ? undefined : field(quasi, 'value');
    value = typeof parts === 'object' && parts !== null ? Reflect.get(parts, 'cooked') : undefined;
  }
  return typeof value === 'string' ? { start: node.start, end: node.end, value } : undefined;
};

/** `import.meta.url`, `import.meta.resolve`: a member of the module's own `import.meta`. */
const onImportMeta = (node: AstNode | undefined, name: string): boolean =>
  memberName(node) === name && child(node, 'object')?.type === 'MetaProperty';

/** What the file binds Bun's `mock` to: `mock`, `stub` from `{ mock as stub }`, `bt` from `* as bt`. */
interface MockNames {
  readonly locals: ReadonlySet<string>;
  readonly namespaces: ReadonlySet<string>;
}

function mockNames(ast: AstNode): MockNames {
  const locals = new Set(['mock']);
  const namespaces = new Set<string>();
  for (const statement of children(child(ast, 'program'), 'body')) {
    if (statement.type !== 'ImportDeclaration') continue;
    if (field(child(statement, 'source') as AstNode, 'value') !== 'bun:test') continue;
    for (const specifier of children(statement, 'specifiers')) {
      const local = identifier(child(specifier, 'local'));
      if (local === undefined) continue;
      if (specifier.type === 'ImportNamespaceSpecifier') namespaces.add(local);
      else if (identifier(child(specifier, 'imported')) === 'mock') locals.add(local);
    }
  }
  return { locals, namespaces };
}

/** `mock` (or its alias) and `bt.mock`: the object whose `.module(…)` replaces a module. */
function isMock(node: AstNode | undefined, names: MockNames): boolean {
  const name = identifier(node);
  if (name !== undefined) return names.locals.has(name);
  return (
    memberName(node) === 'mock' && names.namespaces.has(identifier(child(node, 'object')) ?? '')
  );
}

/**
 * The node a loader is handed its module in: `import(…)`, `require(…)`, Bun's `mock.module(…)`,
 * `import.meta.resolve(…)` and `new URL(…, import.meta.url)`. `labels.module(…)` is no loader.
 */
function loaded(node: AstNode, mocks: MockNames): AstNode | undefined {
  if (node.type === 'ImportExpression') return child(node, 'source');
  const [first, second] = children(node, 'arguments');
  if (node.type === 'NewExpression') {
    const url = identifier(child(node, 'callee')) === 'URL' && onImportMeta(second, 'url');
    return url ? first : undefined;
  }
  if (!isCall(node)) return undefined;
  const callee = child(node, 'callee');
  const mock = memberName(callee) === 'module' && isMock(child(callee, 'object'), mocks);
  const loads =
    callee?.type === 'Import' ||
    identifier(callee) === 'require' ||
    mock ||
    onImportMeta(callee, 'resolve');
  return loads ? first : undefined;
}

export interface Specifiers {
  readonly named: readonly Specifier[];
  /** A loader handed a module it computes (`import(`./${name}`)`): no codemod can follow it. */
  readonly computed: readonly AstNode[];
}

export function specifiersOf(ast: AstNode): Specifiers {
  const named: Specifier[] = [];
  const computed: AstNode[] = [];
  const mocks = mockNames(ast);
  walk(ast, ({ node }) => {
    let argument: AstNode | undefined;
    if (DECLARATIONS.has(node.type)) argument = child(node, 'source');
    else if (node.type === 'TSImportType') {
      argument = child(node, 'argument');
      if (argument?.type === 'TSLiteralType') argument = child(argument, 'literal');
    } else argument = loaded(node, mocks);
    if (argument === undefined) return;
    const fixed = literal(argument);
    if (fixed !== undefined) named.push(fixed);
    else computed.push(argument);
  });
  return { named, computed };
}

/** `value` as a literal in `quote` (`'`, `"` or a backtick), escaped so it reads back as `value`. */
export function quoted(value: string, quote: string): string {
  let body = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`);
  body = body.replaceAll('\n', '\\n').replaceAll('\r', '\\r');
  if (quote === '`') body = body.replaceAll('${', '\\${');
  return `${quote}${body}${quote}`;
}

/** How a relative specifier reached its file: as written, an extension added, swapped, or index. */
export type Spelling = 'exact' | 'added' | 'swapped' | 'index';

export interface Resolved {
  readonly path: string;
  readonly spelling: Spelling;
}

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs'];

export const isRelative = (value: string): boolean =>
  value === '.' || value === '..' || value.startsWith('./') || value.startsWith('../');

/** The app file a relative specifier in `from` names, or undefined when it names none. */
export const resolveRelative = (
  app: CodemodApp,
  from: string,
  value: string,
): Promise<Resolved | undefined> => resolveAt(app, posix.join(posix.dirname(from), value));

/** The app file at `base`, as a module loader finds it: exact, an extension added or swapped, index. */
export async function resolveAt(app: CodemodApp, base: string): Promise<Resolved | undefined> {
  const ext = posix.extname(base);
  if (ext !== '' && (await app.exists(base))) return { path: base, spelling: 'exact' };
  for (const added of SOURCE_EXTENSIONS) {
    if (await app.exists(`${base}${added}`)) return { path: `${base}${added}`, spelling: 'added' };
  }
  if (ext === '.js' || ext === '.jsx') {
    const stem = base.slice(0, -ext.length);
    for (const swapped of ['.ts', '.tsx']) {
      if (await app.exists(`${stem}${swapped}`)) {
        return { path: `${stem}${swapped}`, spelling: 'swapped' };
      }
    }
  }
  for (const index of ['index.ts', 'index.tsx']) {
    const path = posix.join(base, index);
    if (await app.exists(path)) return { path, spelling: 'index' };
  }
  return undefined;
}

/** The specifier from `fromFile` to `target`, spelled the way `original` was. */
export function respell(fromFile: string, target: string, original: string, how: Spelling): string {
  const ext = posix.extname(target);
  const named =
    how === 'added'
      ? target.slice(0, -ext.length)
      : how === 'swapped'
        ? `${target.slice(0, -ext.length)}${posix.extname(original)}`
        : how === 'index'
          ? posix.dirname(target)
          : target;
  const relative = posix.relative(posix.dirname(fromFile), named);
  return relative.startsWith('.') ? relative : `./${relative}`;
}
