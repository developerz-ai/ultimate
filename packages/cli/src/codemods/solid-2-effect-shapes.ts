// Which one-function `createEffect` bodies split mechanically into Solid 2's compute and apply:
// one sink call around ONE read (`paint(view())`), or the debounce — `const q = read();`,
// `setTimeout(…)` statements, an optional last `onCleanup(fn)`. Anything else is the author's.

// A setTimeout callback ran outside the tracking scope in Solid 1 too, so moving it into the
// untracked apply changes nothing it tracked.

import {
  type AstNode,
  child,
  children,
  field,
  identifier,
  isCall,
} from './filtered-write-chain-ast';

/** The split, as source text: `apply` is an expression, or a block's statements when `block`. */
export interface EffectSplit {
  readonly compute: string;
  readonly param: string;
  readonly apply: string;
  readonly block?: {
    readonly statements: readonly AstNode[];
    /** The function `onCleanup` was handed, and that call's callee, which the split removes. */
    readonly cleanup?: { readonly fn: AstNode; readonly callee: AstNode };
  };
}

/** What the file's scope says, by node: the split's evaluation order depends on both. */
export interface EffectScope {
  /** A callee that is the file's own `onCleanup` import, never a local that shadows it. */
  readonly isCleanup: (callee: AstNode | undefined) => boolean;
  /** A name the file assigns again after binding it: its value may differ after the read. */
  readonly reassigned: (node: AstNode) => boolean;
  /** A name the file binds to a function it declares, or a const it never reassigns. */
  readonly holdsFunction: (node: AstNode) => boolean;
}

/** The identifier a plain callee starts from: `paint`, `localStorage` in `localStorage.setItem`. */
function calleeRoot(node: AstNode | undefined): AstNode | undefined {
  return node?.type === 'MemberExpression' ? calleeRoot(child(node, 'object')) : node;
}

export type EffectShape =
  | { readonly kind: 'split'; readonly split: EffectSplit }
  | { readonly kind: 'skip'; readonly why: string }
  | { readonly kind: 'solid-2' };

const LITERAL = new Set(['StringLiteral', 'NumericLiteral', 'BooleanLiteral', 'NullLiteral']);
const FUNCTION = new Set(['ArrowFunctionExpression', 'FunctionExpression']);
const text = (source: string, node: AstNode): string => source.slice(node.start, node.end);

/** A read Solid 1 tracked: `view()` with an identifier callee, or a property read `props.title`. */
function isRead(node: AstNode | undefined): boolean {
  if (node === undefined) return false;
  if (node.type === 'MemberExpression') return field(node, 'computed') !== true;
  return isCall(node) && identifier(child(node, 'callee')) !== undefined && noArgs(node);
}

const noArgs = (call: AstNode): boolean => children(call, 'arguments').length === 0;

/** `paint`, `localStorage.setItem` — a callee whose evaluation reads nothing reactive. */
function plainCallee(node: AstNode | undefined): boolean {
  if (identifier(node) !== undefined) return true;
  if (node?.type !== 'MemberExpression' || field(node, 'computed') === true) return false;
  return plainCallee(child(node, 'object'));
}

/** The one statement or expression a function body holds, or undefined. */
function soleExpression(fn: AstNode): AstNode | undefined {
  const body = child(fn, 'body');
  if (body?.type !== 'BlockStatement') return body;
  const statements = children(body, 'body');
  const only = statements.length === 1 ? statements[0] : undefined;
  return only?.type === 'ExpressionStatement' ? child(only, 'expression') : undefined;
}

function sinkSplit(source: string, call: AstNode, scope: EffectScope): EffectShape {
  if (!plainCallee(child(call, 'callee'))) {
    return { kind: 'skip', why: 'its callee is computed, so what it reads cannot be shown' };
  }
  const args = children(call, 'arguments');
  const reads = args.filter(isRead);
  const rest = args.filter((arg) => !isRead(arg));
  if (reads.length !== 1 || !rest.every((arg) => LITERAL.has(arg.type) || identifier(arg))) {
    return {
      kind: 'skip',
      why: 'its call does not take exactly one read beside plain values, so which part computes is ambiguous',
    };
  }
  const read = reads[0] as AstNode;
  // Split, the read runs first: a reassignable name evaluated before it would see what it changed.
  const callee = calleeRoot(child(call, 'callee'));
  if (callee !== undefined && scope.reassigned(callee)) {
    return {
      kind: 'skip',
      why: 'its sink is a name the file reassigns, and split it would be looked up after the read',
    };
  }
  if (args.slice(0, args.indexOf(read)).some((arg) => scope.reassigned(arg))) {
    return {
      kind: 'skip',
      why: 'a name is passed before its read, and split it would be evaluated after the read instead',
    };
  }
  const sink = text(source, call);
  if (/\bvalue\b/.test(sink)) {
    return {
      kind: 'skip',
      why: 'it already names `value`, so the apply needs a hand-picked parameter',
    };
  }
  const apply = `${source.slice(call.start, read.start)}value${source.slice(read.end, call.end)}`;
  return { kind: 'split', split: { compute: text(source, read), param: 'value', apply } };
}

/** `setTimeout(fn, 300)` or `const id = setTimeout(fn, delay)`: deferred, so never tracked. */
function isTimer(statement: AstNode): boolean {
  let call: AstNode | undefined;
  if (statement.type === 'ExpressionStatement') call = child(statement, 'expression');
  else if (statement.type === 'VariableDeclaration' && field(statement, 'kind') === 'const') {
    const declarations = children(statement, 'declarations');
    call = declarations.length === 1 ? child(declarations[0], 'init') : undefined;
  }
  if (!isCall(call) || identifier(child(call, 'callee')) !== 'setTimeout') return false;
  const [fn, delay, ...more] = children(call, 'arguments');
  return (
    more.length === 0 &&
    FUNCTION.has(fn?.type ?? '') &&
    (delay === undefined || delay.type === 'NumericLiteral' || identifier(delay) !== undefined)
  );
}

/** The debounce block, or undefined when the block is some other shape. */
function debounceSplit(source: string, body: AstNode, scope: EffectScope) {
  const [first, ...after] = children(body, 'body');
  const declarations = first?.type === 'VariableDeclaration' ? children(first, 'declarations') : [];
  const declared = declarations.length === 1 ? declarations[0] : undefined;
  const param = identifier(child(declared, 'id'));
  const read = child(declared, 'init');
  if (field(first as AstNode, 'kind') !== 'const' || param === undefined || !isRead(read)) return;
  const last = after.at(-1);
  const cleanupCall = last?.type === 'ExpressionStatement' ? child(last, 'expression') : undefined;
  const callee = isCall(cleanupCall) ? child(cleanupCall, 'callee') : undefined;
  const [fn, ...extra] = children(cleanupCall, 'arguments');
  // `return` takes an expression: a spread (`onCleanup(...fns)`) is no single one.
  const single = fn !== undefined && fn.type !== 'SpreadElement' && extra.length === 0;
  const cleanup =
    single && callee !== undefined && scope.isCleanup(callee) ? { fn, callee } : undefined;
  const statements = cleanup === undefined ? after : after.slice(0, -1);
  if (statements.length === 0 || !statements.every(isTimer)) return;
  const split: EffectSplit = {
    compute: text(source, read as AstNode),
    param,
    apply: '',
    block: { statements, ...(cleanup === undefined ? {} : { cleanup }) },
  };
  return { kind: 'split', split } as const;
}

/** A second argument that is provably Solid 2's apply: inline, or a name the file binds to one. */
const isApply = (node: AstNode, scope: EffectScope): boolean =>
  FUNCTION.has(node.type) || (identifier(node) !== undefined && scope.holdsFunction(node));

/** The shape of one `createEffect(…)` call, read against the file's `scope`. */
export function effectShape(source: string, call: AstNode, scope: EffectScope): EffectShape {
  const args = children(call, 'arguments');
  if (args.length >= 2) {
    return isApply(args[1] as AstNode, scope)
      ? { kind: 'solid-2' }
      : {
          kind: 'skip',
          why: "its second argument is no function this file declares, so it may be Solid 1's initial value, which Solid 2 drops",
        };
  }
  const fn = args[0];
  // An arrow only: a `function` may read its own name, `this` or `arguments`, which an arrow loses.
  if (fn?.type !== 'ArrowFunctionExpression' || children(fn, 'params').length > 0) {
    return { kind: 'skip', why: 'its argument is not an inline arrow function of no parameters' };
  }
  if (field(fn, 'async') === true || field(fn, 'generator') === true) {
    return { kind: 'skip', why: 'its function is async or a generator' };
  }
  const body = child(fn, 'body');
  const debounce = body?.type === 'BlockStatement' ? debounceSplit(source, body, scope) : undefined;
  if (debounce !== undefined) return debounce;
  const sole = soleExpression(fn);
  if (!isCall(sole)) {
    return {
      kind: 'skip',
      why: 'its body is neither one sink call nor the debounce (a const read, setTimeout, onCleanup)',
    };
  }
  return sinkSplit(source, sole, scope);
}
