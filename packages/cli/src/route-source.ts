// Which file wrote each key of a route's declaration. A page may build its `config` through the
// app's own function over `defineRoute`, or spread a constant into it; the registered config holds
// the merged VALUE, and only the source says where it was written. Read when `x routes` asks and
// never at boot. What the source cannot answer is attributed to the call that hides it.

import type { AstNode } from './codemods/filtered-write-chain-ast';
import { child, children, field, identifier, isCall } from './codemods/filtered-write-chain-ast';
import type { SourceModule, SourceModules } from './route-source-modules';
import { sourceModules } from './route-source-modules';

/** Where the keys of one object were written, key by key. */
interface Written {
  readonly keys: ReadonlyMap<string, string>;
  /** Who supplied whatever `keys` does not name: a call this could not follow. */
  readonly hidden?: string;
}

/** The origins of one route's declaration. */
export interface RouteKeyOrigins {
  /** `file:line`, or the call that hides it; undefined for a key nothing wrote. */
  readonly keyAt: (key: string) => string | undefined;
}

/** A function's parameters while its body is read: what each one holds. */
type Scope = ReadonlyMap<string, Written>;

/** Wrappers over wrappers, bounded: two that call each other would never answer. */
const MAX_CALLS = 12;

const NOTHING: Written = { keys: new Map() };
const ROOT_SCOPE: Scope = new Map();

/** `value as const`, `value satisfies T`, `(value)`, `value!` — the value. */
function unwrapped(node: AstNode): AstNode {
  let inner = node;
  while (/^(?:TS(?:As|Satisfies|NonNull)|Parenthesized)Expression$/.test(inner.type)) {
    const next = child(inner, 'expression');
    if (next === undefined) return inner;
    inner = next;
  }
  return inner;
}

const keyName = (property: AstNode): string | undefined => {
  if (field(property, 'computed') === true) return undefined;
  const key = child(property, 'key');
  const literal = key === undefined ? undefined : field(key, 'value');
  return identifier(key) ?? (typeof literal === 'string' ? literal : undefined);
};

/** Later wins, as it does in the object literal this mirrors. */
const over = (base: Written, top: Written): Written => {
  const hidden = top.hidden ?? base.hidden;
  return {
    keys: new Map([...base.keys, ...top.keys]),
    ...(hidden === undefined ? {} : { hidden }),
  };
};

const FUNCTION = /^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/;

/** What a function answers: an arrow's expression, or its body's last top-level `return`. */
function answerOf(fn: AstNode): AstNode | undefined {
  const body = child(fn, 'body');
  if (body?.type !== 'BlockStatement') return body;
  const returned = children(body, 'body').findLast((one) => one.type === 'ReturnStatement');
  return child(returned, 'argument');
}

/** The callee as an author reads it: `memberRoute`, `groups.member`. */
function calleeName(call: AstNode): string {
  const callee = child(call, 'callee');
  const property = identifier(child(callee, 'property'));
  const object = identifier(child(callee, 'object'));
  if (property !== undefined) return object === undefined ? property : `${object}.${property}`;
  return identifier(callee) ?? 'a call';
}

/** Where a node is being read: its module, what its function's parameters hold, how deep. */
interface Frame {
  readonly modules: SourceModules;
  readonly module: SourceModule;
  readonly scope: Scope;
  readonly calls: number;
}

/** Where each key of the object `node` evaluates to was written. */
async function read(node: AstNode, frame: Frame): Promise<Written> {
  const value = unwrapped(node);
  if (value.type === 'ObjectExpression') return readObject(value, frame);
  if (value.type === 'ConditionalExpression' || value.type === 'LogicalExpression') {
    let either = NOTHING;
    for (const branch of ['consequent', 'alternate', 'left', 'right']) {
      const one = child(value, branch);
      if (one !== undefined) either = over(either, await read(one, frame));
    }
    return either;
  }
  if (isCall(value)) return readCall(value, frame);
  const name = identifier(value);
  if (name === undefined) return NOTHING;
  const held = frame.scope.get(name);
  if (held !== undefined) return held;
  const binding = frame.calls < MAX_CALLS ? await frame.modules.named(frame.module, name) : null;
  if (binding === null || binding === undefined) {
    return name === 'undefined' ? NOTHING : hiding([], `${name} at ${frame.module.at(value)}`);
  }
  if (binding.kind === 'package') {
    return { keys: new Map(), hidden: `${binding.name} from ${binding.specifier}` };
  }
  return read(binding.node, inside(frame, binding.module, ROOT_SCOPE));
}

/** The frame of a declaration reached from `frame`, one step deeper. */
const inside = (frame: Frame, module: SourceModule, scope: Scope): Frame => ({
  modules: frame.modules,
  module,
  scope,
  calls: frame.calls + 1,
});

async function readObject(node: AstNode, frame: Frame): Promise<Written> {
  let written = NOTHING;
  for (const property of children(node, 'properties')) {
    const spread = property.type === 'SpreadElement' ? child(property, 'argument') : undefined;
    if (spread !== undefined) {
      written = over(written, await read(spread, frame));
      continue;
    }
    const name = keyName(property);
    const at = frame.module.at(property);
    written = over(
      written,
      name === undefined ? { keys: new Map(), hidden: at } : { keys: new Map([[name, at]]) },
    );
  }
  return written;
}

async function readCall(node: AstNode, frame: Frame): Promise<Written> {
  const args: Written[] = [];
  for (const one of children(node, 'arguments')) args.push(await read(one, frame));
  const name = identifier(child(node, 'callee'));
  const binding = name === undefined ? undefined : await frame.modules.named(frame.module, name);
  if (binding?.kind === 'package') {
    if (binding.specifier === '@ultimat3/render' && binding.name === 'defineRoute') {
      return args[0] ?? NOTHING;
    }
    return hiding(args, `${binding.name}() from ${binding.specifier}`);
  }
  if (binding === undefined || frame.calls >= MAX_CALLS) {
    return hiding(args, `${calleeName(node)}() at ${frame.module.at(node)}`);
  }
  const fn = unwrapped(binding.node);
  const answer = FUNCTION.test(fn.type) ? answerOf(fn) : undefined;
  if (answer === undefined) {
    return hiding(args, `${calleeName(node)}() at ${binding.module.at(binding.node)}`);
  }
  return read(answer, inside(frame, binding.module, parameters(fn, args)));
}

/** The keys the arguments state, and a name for whoever decided the others. */
const hiding = (args: readonly Written[], hidden: string): Written => ({
  keys: new Map(args.flatMap((one) => [...one.keys])),
  hidden,
});

/** Each parameter's name and what the call handed it; `{ permission, ...route }` is taken apart. */
function parameters(fn: AstNode, args: readonly Written[]): Scope {
  const scope = new Map<string, Written>();
  children(fn, 'params').forEach((param, index) => {
    const target = param.type === 'AssignmentPattern' ? child(param, 'left') : param;
    const given = args[index] ?? NOTHING;
    const name = identifier(target);
    if (name !== undefined) scope.set(name, given);
    const rest = new Map(given.keys);
    for (const property of children(target, 'properties')) {
      const rested =
        property.type === 'RestElement' ? identifier(child(property, 'argument')) : undefined;
      if (rested !== undefined) scope.set(rested, { ...given, keys: rest });
      else rest.delete(keyName(property) ?? '');
    }
  });
  return scope;
}

/**
 * The origins of each route file's exported `config`, by file. A file that is missing, does not
 * parse or exports none is absent: `loadApp` names those, and a guess here would be a wrong file.
 */
export async function routeKeyOrigins(
  root: string,
  files: readonly string[],
): Promise<ReadonlyMap<string, RouteKeyOrigins>> {
  const modules = sourceModules(root);
  const origins = new Map<string, RouteKeyOrigins>();
  for (const file of files) {
    const module = await modules.load(file);
    const config = module === undefined ? undefined : await modules.exported(module, 'config');
    if (config?.kind !== 'local') continue;
    const written = await read(config.node, {
      modules,
      module: config.module,
      scope: ROOT_SCOPE,
      calls: 0,
    });
    origins.set(file, { keyAt: (key) => written.keys.get(key) ?? written.hidden });
  }
  return origins;
}
