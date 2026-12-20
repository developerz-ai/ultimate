// Whether the `db`/`tx` a codemod would rewrite a call on is a framework handle: resolved by scope
// to its binding, it is the `db` export imported from the app's db package (`@<app>/db`) or the
// first parameter of a `.transaction()`/`.lockKeys()` callback on a handle. Anything else — a typed
// parameter of the app's own, a local, a member, an undeclared global — is the author's to judge.

import {
  type AstNode,
  child,
  children,
  field,
  identifier,
  memberName,
} from './filtered-write-chain-ast';

/** `@postly/db`, `@app/db/testing`, `@ultimat3/db`: an app's db package or a subpath of it. */
const DB_PACKAGE = /^@[^/]+\/db(\/|$)/;
/** The export the app's db package names its handle by: `import { db } from '@<app>/db'`. */
const HANDLE_EXPORT = 'db';
/** Calls whose callback's first parameter is the transaction handle, and where that callback sits. */
const TX_OPENERS: ReadonlyMap<string, 'first' | 'last'> = new Map([
  ['transaction', 'first'],
  ['lockKeys', 'last'],
]);
const FUNCTIONS = new Set([
  'ArrowFunctionExpression',
  'FunctionExpression',
  'FunctionDeclaration',
  'ObjectMethod',
  'ClassMethod',
  'ClassPrivateMethod',
]);
const SCOPES = new Set(['Program', 'BlockStatement', 'StaticBlock', 'TSModuleBlock']);
const LOOPS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement']);

/** Every name a binding pattern (`a`, `{ a, b: c }`, `[a = 1, ...r]`) declares. */
function boundNames(pattern: AstNode | undefined, into: Set<string>): Set<string> {
  if (pattern === undefined) return into;
  const name = identifier(pattern);
  if (name !== undefined) into.add(name);
  else if (pattern.type === 'AssignmentPattern') boundNames(child(pattern, 'left'), into);
  else if (pattern.type === 'RestElement') boundNames(child(pattern, 'argument'), into);
  else if (pattern.type === 'TSParameterProperty') boundNames(child(pattern, 'parameter'), into);
  else if (pattern.type === 'ArrayPattern') {
    for (const element of children(pattern, 'elements')) boundNames(element, into);
  } else if (pattern.type === 'ObjectPattern') {
    for (const property of children(pattern, 'properties')) {
      boundNames(property.type === 'ObjectProperty' ? child(property, 'value') : property, into);
    }
  }
  return into;
}

const declares = (declaration: AstNode | undefined, name: string): boolean =>
  declaration?.type === 'VariableDeclaration' &&
  children(declaration, 'declarations').some((one) =>
    boundNames(child(one, 'id'), new Set()).has(name),
  );

type Binding = 'handle' | 'other' | undefined;

/** What a statement list (a block, the program) binds `name` to, undefined when it does not. */
function inStatements(statements: readonly AstNode[], name: string): Binding {
  for (const raw of statements) {
    const statement =
      raw.type === 'ExportNamedDeclaration' ? (child(raw, 'declaration') ?? raw) : raw;
    if (statement.type === 'ImportDeclaration') {
      const local = children(statement, 'specifiers').find(
        (one) => identifier(child(one, 'local')) === name,
      );
      if (local === undefined) continue;
      const from = field(child(statement, 'source') ?? statement, 'value');
      const imported = child(local, 'imported');
      const exported = identifier(imported) ?? field(imported ?? local, 'value');
      const named =
        local.type === 'ImportSpecifier' &&
        field(statement, 'importKind') !== 'type' &&
        field(local, 'importKind') !== 'type' &&
        exported === HANDLE_EXPORT;
      return named && typeof from === 'string' && DB_PACKAGE.test(from) ? 'handle' : 'other';
    }
    if (declares(statement, name)) return 'other';
    if (identifier(child(statement, 'id')) === name) return 'other';
  }
  return undefined;
}

/** A function binding `name` as a parameter: the handle only as a tx opener's first parameter. */
function inParams(fn: AstNode, name: string, parents: ReadonlyMap<AstNode, AstNode>): Binding {
  const params = children(fn, 'params');
  const at = params.findIndex((param) => boundNames(param, new Set()).has(name));
  if (at === -1) return identifier(child(fn, 'id')) === name ? 'other' : undefined;
  const call = parents.get(fn);
  const callee = child(call, 'callee');
  const slot = TX_OPENERS.get(memberName(callee) ?? '');
  const args = children(call, 'arguments');
  const placed = slot === 'first' ? args[0] === fn : slot === 'last' && args.at(-1) === fn;
  if (at !== 0 || identifier(params[at]) !== name || !placed) return 'other';
  // The opener's receiver is a handle too: `db.transaction(…)`, `db.posts.lockKeys(…)`, `tx.…`.
  const receiver = child(callee, 'object');
  const root = identifier(receiver) !== undefined ? receiver : child(receiver, 'object');
  const verified = root !== undefined && identifier(root) !== undefined;
  return verified && isFrameworkHandle(root, parents) ? 'handle' : 'other';
}

/**
 * Whether the identifier `use` (a `db`/`tx` receiver) resolves to a framework handle, walking
 * out through every scope between it and the file's top; an undeclared name is never one.
 */
export function isFrameworkHandle(use: AstNode, parents: ReadonlyMap<AstNode, AstNode>): boolean {
  const name = identifier(use);
  if (name === undefined) return false;
  for (let node = parents.get(use); node !== undefined; node = parents.get(node)) {
    let found: Binding;
    if (FUNCTIONS.has(node.type)) found = inParams(node, name, parents);
    else if (SCOPES.has(node.type)) found = inStatements(children(node, 'body'), name);
    else if (node.type === 'SwitchStatement') {
      // Every case shares the switch's one block scope: a `const` in any case binds in all.
      const body = children(node, 'cases').flatMap((one) => children(one, 'consequent'));
      found = inStatements(body, name);
    } else if (node.type === 'CatchClause') {
      found = boundNames(child(node, 'param'), new Set()).has(name) ? 'other' : undefined;
    } else if (LOOPS.has(node.type)) {
      const head = child(node, 'init') ?? child(node, 'left');
      found = declares(head, name) ? 'other' : undefined;
    }
    if (found !== undefined) return found === 'handle';
  }
  return false;
}
