// Whether a read a Solid 1 effect made may become a Solid 2 compute. The effect ran in the browser,
// after the render; the compute runs as the effect is created, before a `ref` is set, and on the
// server too. Provable from this file alone, or the reason it is not: a ref, a browser global, a
// name declared below, an import whose body is elsewhere.

import {
  type AstNode,
  child,
  children,
  field,
  identifier,
  isCall,
  walk,
} from './filtered-write-chain-ast';
import type { Bound } from './solid-2-bindings';

/** What each identifier that reads a value is bound to, by where it starts. */
export type BoundAt = ReadonlyMap<number, Bound>;

const EARLY = 'Solid 2 runs the read as the effect is created';

/** The language's own globals: the same value at creation, after the render and on the server. */
const LANGUAGE = new Set(
  'Array BigInt Boolean Date Error Infinity Intl JSON Map Math NaN Number Object Promise RegExp Set String Symbol URL URLSearchParams WeakMap WeakSet decodeURIComponent encodeURIComponent isFinite isNaN parseFloat parseInt structuredClone undefined'.split(
    ' ',
  ),
);

const noArgs = (call: AstNode): boolean => children(call, 'arguments').length === 0;

/** A read Solid 1 tracked: `view()` with an identifier callee, or a property read `props.title`. */
export function isRead(node: AstNode | undefined): boolean {
  if (node === undefined) return false;
  if (node.type === 'MemberExpression') return field(node, 'computed') !== true;
  return isCall(node) && identifier(child(node, 'callee')) !== undefined && noArgs(node);
}

/** Why the name itself may hold another value after the render than at `at`, where it is created. */
function lateName(name: string, bound: Bound | undefined, at: number): string | undefined {
  if (bound === undefined || bound.kind === 'global') {
    if (LANGUAGE.has(name)) return undefined;
    return `it reads the global \`${name}\`, and Solid 2 runs the read on the server too`;
  }
  if (bound.kind === 'variable') {
    return `it reads \`${name}\`, which may be set later, as a ref is, and ${EARLY}`;
  }
  return bound.ready > at ? `it reads \`${name}\`, declared below it, and ${EARLY}` : undefined;
}

/** Why calling the name at `at` may read what is not there yet: its body too, when it is here. */
function lateCall(
  name: string,
  bound: Bound | undefined,
  at: number,
  names: BoundAt,
  seen: Set<AstNode>,
): string | undefined {
  const late = lateName(name, bound, at);
  if (late !== undefined) return late;
  if (bound?.kind === 'import') {
    return `it calls \`${name}\`, whose body is in another file, and ${EARLY}, on the server too`;
  }
  const body = bound?.kind === 'function' ? bound.value : undefined;
  if (body === undefined || seen.has(body)) return undefined;
  seen.add(body);
  let why: string | undefined;
  walk(body, ({ node, parent, key }) => {
    const inner = identifier(node);
    const held = names.get(node.start);
    if (why !== undefined || inner === undefined || held === undefined) return;
    // Its own locals live and die with the call.
    if (body.start <= held.at && held.at < body.end) return;
    const called = key === 'callee' && isCall(parent);
    const reason =
      called || held.kind === 'function'
        ? lateCall(inner, held, at, names, seen)
        : lateName(inner, held, at);
    if (reason !== undefined) why = reason;
  });
  return why;
}

/** Why `read` cannot run at `at`, where its effect is created; undefined when it provably can. */
export function lateRead(read: AstNode, at: number, names: BoundAt): string | undefined {
  let node: AstNode | undefined = read;
  while (node?.type === 'MemberExpression' && field(node, 'computed') !== true) {
    node = child(node, 'object');
  }
  const name = identifier(node);
  if (node !== undefined && name !== undefined) return lateName(name, names.get(node.start), at);
  const callee = child(node, 'callee');
  const called = identifier(callee);
  if (callee !== undefined && called !== undefined && isRead(node)) {
    return lateCall(called, names.get(callee.start), at, names, new Set());
  }
  return `what it reads may not be set yet, and ${EARLY}`;
}
