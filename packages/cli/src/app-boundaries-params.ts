// A page reading a path param its route does not have: `params.ticketId` under `[id]/`. The type
// cannot say it — `params` is a record of strings, and a type does not know its file's path — so
// the read is `undefined` on every request and the page answers "not found". The path IS the
// declaration, and this holds the reads to it. Advice on `main`, red on `next` (`X_BREAKING_ON_MAIN`).

/// <reference path="../types/babel-modules.d.ts" />

import type { BabelPath } from '@babel/core';
import { errorDocsUrl } from '@ultimat3/core';
import { routePathFromFile, surfaceOf } from '@ultimat3/render';
import type { SourceFile } from './app-boundaries';
import { BABEL_ALONE } from './babel-alone';
import { commentSafe } from './comment-safe';
import type { Finding } from './output';

const CODE = 'X_ROUTE_PARAM_UNKNOWN';

/** The route callbacks handed `{ params }`, and the export the page is (`pageComponentOf`). */
const CALLBACKS: ReadonlySet<string> = new Set(['load', 'meta']);
const PAGE_EXPORT = 'Page';

/** `params.x`, `params['x']` and `params?.x` as text: what decides whether the file is parsed. */
const PLAIN_READ = /\bparams\s*(?:\?\.\s*)?(?:\.\s*|\[\s*['"`])?([A-Za-z_$][\w$]*)/g;
/** A read the pattern above cannot name: destructured, renamed, or taken into a const. */
const INDIRECT = /params\s*:|=\s*(?:\w+\s*\.\s*)?params\b|\bparams\s*\}?\s*=/;

/** One read of a param by name. */
interface ParamRead {
  readonly name: string;
  readonly line: number;
}

type Node = Readonly<Record<string, unknown>> & { readonly type: string };

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && typeof Reflect.get(value, 'type') === 'string';
const child = (node: Node, key: string): Node | undefined => {
  const value = node[key];
  return isNode(value) ? value : undefined;
};
const children = (node: Node, key: string): readonly Node[] => {
  const value = node[key];
  return Array.isArray(value) ? value.filter(isNode) : [];
};
const nameOf = (node: Node | undefined): string | undefined =>
  node?.type === 'Identifier' && typeof node['name'] === 'string' ? node['name'] : undefined;
const startOf = (node: Node): number => (typeof node['start'] === 'number' ? node['start'] : -1);
const lineOf = (node: Node): number => {
  const start = (node['loc'] as { readonly start?: { readonly line?: unknown } } | undefined)
    ?.start;
  return typeof start?.line === 'number' ? start.line : 1;
};

/** The key a property or a member names, when it names one: `x`, `'x'`; a computed `[x]` does not. */
function keyOf(node: Node, key: 'key' | 'property'): string | undefined {
  const named = child(node, key);
  if (named?.type === 'StringLiteral') return String(named['value']);
  return node['computed'] === true ? undefined : nameOf(named);
}

/** `params!`, `(params as P)` → what they wrap. */
function unwrapped(node: Node | undefined): Node | undefined {
  let at = node;
  while (at !== undefined && /^(?:TS\w+Expression|ParenthesizedExpression)$/.test(at.type)) {
    at = child(at, 'expression');
  }
  return at;
}

const isFunction = (node: Node | undefined): node is Node =>
  node !== undefined &&
  /^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration|ObjectMethod)$/.test(
    node.type,
  );

/** The params of `apps/web/app/orgs/[orgId]/tickets/[id]/page.tsx`, off the route's own path. */
const declaredParams = (path: string): readonly string[] =>
  path.split('/').flatMap((segment) => /^[:*](.+)$/.exec(segment)?.[1] ?? []);

/**
 * One file's reads. A binding is known by where its identifier is declared, as Babel's scope
 * resolves it, so a nested `({ params }) =>` or a local called `params` is somebody else's.
 */
class Reads {
  /** Identifiers bound to a callback's whole argument, or to the page's props. */
  readonly #contexts = new Set<number>();
  /** Identifiers bound to its `params`. */
  readonly #params = new Set<number>();
  readonly found: ParamRead[] = [];

  enter(path: BabelPath): void {
    const node = path.node as unknown as Node;
    if (node.type === 'CallExpression') this.#route(node, path);
    else if (node.type === 'ExportNamedDeclaration') this.#page(child(node, 'declaration'));
    else if (node.type === 'VariableDeclarator') this.#declared(node, path);
    else if (/^(?:Optional)?MemberExpression$/.test(node.type)) this.#member(node, path);
  }

  /** `defineRoute({ load, meta })`, render's own and no local namesake. */
  #route(call: Node, path: BabelPath): void {
    const binding = path.scope.getBinding('defineRoute');
    if (nameOf(child(call, 'callee')) !== 'defineRoute' || kindOf(binding) !== 'module') return;
    const [declaration] = children(call, 'arguments');
    if (declaration?.type !== 'ObjectExpression') return;
    for (const property of children(declaration, 'properties')) {
      if (!CALLBACKS.has(keyOf(property, 'key') ?? '')) continue;
      this.#argument(property.type === 'ObjectMethod' ? property : child(property, 'value'));
    }
  }

  #page(declaration: Node | undefined): void {
    if (declaration === undefined) return;
    if (nameOf(child(declaration, 'id')) === PAGE_EXPORT) this.#argument(declaration);
    for (const one of children(declaration, 'declarations')) {
      if (nameOf(child(one, 'id')) === PAGE_EXPORT) this.#argument(child(one, 'init'));
    }
  }

  /** The first parameter of a function that is handed `{ params }`. */
  #argument(target: Node | undefined): void {
    if (isFunction(target)) this.#bindContext(children(target, 'params')[0]);
  }

  #bindContext(pattern: Node | undefined): void {
    if (pattern === undefined) return;
    if (nameOf(pattern) !== undefined) this.#contexts.add(startOf(pattern));
    for (const property of children(pattern, 'properties')) {
      if (keyOf(property, 'key') === 'params') this.#bindParams(child(property, 'value'));
    }
  }

  #bindParams(pattern: Node | undefined): void {
    if (pattern === undefined) return;
    if (nameOf(pattern) !== undefined) this.#params.add(startOf(pattern));
    if (pattern.type !== 'ObjectPattern') return;
    for (const property of children(pattern, 'properties'))
      this.#read(keyOf(property, 'key'), property);
  }

  #declared(node: Node, path: BabelPath): void {
    const init = unwrapped(child(node, 'init'));
    if (init === undefined) return;
    if (this.#isParams(init, path)) this.#bindParams(child(node, 'id'));
    else if (this.#bound(init, path, this.#contexts)) this.#bindContext(child(node, 'id'));
  }

  #member(node: Node, path: BabelPath): void {
    const object = unwrapped(child(node, 'object'));
    if (object !== undefined && this.#isParams(object, path))
      this.#read(keyOf(node, 'property'), node);
  }

  #read(name: string | undefined, at: Node): void {
    // `params.toString()`: a member every record has, and no param.
    if (name === undefined || name in Object.prototype) return;
    this.found.push({ name, line: lineOf(at) });
  }

  /** `params`, bound off the callback's argument, or `ctx.params`. */
  #isParams(node: Node, path: BabelPath): boolean {
    if (this.#bound(node, path, this.#params)) return true;
    const object = unwrapped(child(node, 'object'));
    return (
      /^(?:Optional)?MemberExpression$/.test(node.type) &&
      keyOf(node, 'property') === 'params' &&
      object !== undefined &&
      this.#bound(object, path, this.#contexts)
    );
  }

  /** Whether `node` is an identifier declared at one of `starts`, and never assigned again. */
  #bound(node: Node, path: BabelPath, starts: ReadonlySet<number>): boolean {
    const name = nameOf(node);
    if (name === undefined) return false;
    const binding = path.scope.getBinding(name) as
      | { readonly identifier?: unknown; readonly constant?: unknown }
      | undefined;
    const declared = binding?.identifier;
    return binding?.constant === true && isNode(declared) && starts.has(startOf(declared));
  }
}

const kindOf = (binding: unknown): unknown =>
  typeof binding === 'object' && binding !== null ? Reflect.get(binding, 'kind') : undefined;

/** Every read in `source`; none for a file that does not parse, which its own load reports. */
async function paramReads(file: SourceFile): Promise<readonly ParamRead[]> {
  // Loaded only for a file the text could not clear: a healthy app never pays for a parser here.
  const { parseAsync, traverse } = await import('@babel/core');
  const reads = new Reads();
  try {
    const ast = await parseAsync(file.source, {
      filename: file.path,
      ...BABEL_ALONE,
      parserOpts: { plugins: ['typescript', 'jsx'] },
    });
    traverse(ast, { enter: (path) => reads.enter(path) });
  } catch {
    return [];
  }
  return reads.found;
}

/** Whether the text alone leaves a doubt: a name the path lacks, or a read it cannot name. */
function isSuspect(source: string, declared: readonly string[]): boolean {
  if (!/\bparams\b/.test(source)) return false;
  if (INDIRECT.test(source)) return true;
  return [...source.matchAll(PLAIN_READ)].some(([, name = '']) => !declared.includes(name));
}

const plural = (names: readonly string[]): string =>
  names.length === 0 ? 'no param' : `only ${names.join(' and ')}`;

function finding(
  file: string,
  path: string,
  declared: readonly string[],
  { name, line }: ParamRead,
): Finding {
  const at = `${file}:${String(line)}`;
  const last = declared.at(-1);
  const edit =
    last === undefined
      ? `a ?${name}= is new URL(url).searchParams.get('${name}'); a ${path === '/' ? '' : path}/:${name} is this page moved to ${commentSafe(file.replace(/page\.tsx$/, `[${name}]/page.tsx`))}`
      : `read ${declared.map((one) => `params.${one}`).join(' or ')}, or rename the directory [${last}] to [${name}]`;
  return {
    code: CODE,
    cause: `${at} reads params.${name}, and ${path} has ${plural(declared)}: it is undefined on every request`,
    fix: `edit ${commentSafe(file)}:${String(line)} — ${edit}; then: x verify --only boundaries`,
    docs: errorDocsUrl(CODE),
    at,
  };
}

/** One finding per wrong name per line, over the pages in `files`. */
export async function routeParamFindings(
  files: readonly SourceFile[],
): Promise<readonly Finding[]> {
  const found = new Map<string, Finding>();
  for (const file of files) {
    const surface = surfaceOf(file.path);
    if (!file.path.endsWith('/page.tsx') || (surface !== 'site' && surface !== 'app')) continue;
    const { path } = routePathFromFile(file.path);
    const declared = declaredParams(path);
    if (!isSuspect(file.source, declared)) continue;
    for (const read of await paramReads(file)) {
      if (declared.includes(read.name)) continue;
      const one = finding(file.path, path, declared, read);
      found.set(one.cause, one);
    }
  }
  return [...found.values()];
}

/** The same, as lines of advice for a step's `warnings`. */
export async function routeParamWarnings(files: readonly SourceFile[]): Promise<readonly string[]> {
  return (await routeParamFindings(files)).map(
    (one) => `${one.code} ${one.cause} — fix: ${one.fix}`,
  );
}
