// major 32: Solid 2's createEffect takes a compute and an apply. A one-function effect whose whole
// body is one sink call around one zero-argument read splits without changing what is tracked or
// when the sink runs; a body with any other statement, read or argument is the author's to move.

import type { BabelNode, BabelPath } from '@babel/core';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';
import { visitSolidSource } from './solid-2-source';

/** Babel's fields beyond the small declared surface in `types/babel-modules.d.ts`. */
interface Node extends BabelNode {
  readonly body?: Node | readonly Node[];
  readonly arguments?: readonly Node[];
  readonly params?: readonly Node[];
  readonly expression?: boolean;
  readonly callee?: Node;
  readonly object?: Node;
  readonly property?: Node;
  readonly computed?: boolean;
}

type Callback = { readonly compute: string; readonly sink: string };
type Skip = CodemodResult['skipped'][number];

/** Babel's `body` is an array for blocks; only a single node is relevant to a syntax rewrite. */
function bodyNode(node: Node | readonly Node[] | undefined): Node | undefined {
  if (node === undefined || Array.isArray(node)) return undefined;
  return node as Node;
}

const read = (source: string, node: Node | undefined): string | undefined =>
  typeof node?.start === 'number' && typeof node.end === 'number'
    ? source.slice(node.start, node.end)
    : undefined;

function calleeName(node: Node | undefined): string | undefined {
  if (node?.type === 'Identifier') return node.name;
  if (node?.type === 'MemberExpression' && node.computed !== true)
    return node.property?.type === 'Identifier' ? node.property.name : undefined;
  return undefined;
}

/** The one tracked read and the sink call that consumes it, as Babel nodes. */
function trackedRead(
  source: string,
  call: Node,
): { readonly read: Node; readonly text: string } | undefined {
  const reads: Node[] = [];
  for (const arg of call.arguments ?? []) {
    if (arg.type === 'CallExpression') {
      reads.push(arg);
      continue;
    }
    if (arg.type !== 'ArrowFunctionExpression' && arg.type !== 'FunctionExpression') continue;
    const body = bodyNode(arg.body);
    const only =
      body !== undefined &&
      body.type === 'BlockStatement' &&
      Array.isArray(body.body) &&
      body.body.length === 1
        ? body.body[0]
        : undefined;
    if (only?.type === 'ReturnStatement' && only.argument?.type === 'CallExpression') {
      reads.push(only.argument);
    } else if (body !== undefined && body.type === 'CallExpression') {
      reads.push(body);
    }
  }
  if (reads.length !== 1) return undefined;
  const found = reads[0];
  if (found === undefined) return undefined;
  const sinkArgs = found.arguments ?? [];
  const inner =
    sinkArgs.length === 1 && sinkArgs[0]?.type === 'CallExpression' ? sinkArgs[0] : undefined;
  // The tracked value is the innermost read; every surrounding call belongs to the sink.
  const trackedNode = inner ?? found;
  const text = read(source, trackedNode);
  if (text === undefined || calleeName(trackedNode.callee) === undefined) return undefined;
  // A tracked read may itself wrap a zero-argument read (`persist(view())`). Any other nested call
  // hides a second tracked value, so this shape belongs to the author, not to a codemod.
  for (const arg of found.arguments ?? []) {
    if (arg.type === 'CallExpression') {
      const nestedArgs = arg.arguments ?? [];
      if (
        nestedArgs.length !== 0 &&
        !nestedArgs.every(
          (item) =>
            item.type === 'Identifier' ||
            item.type === 'NumericLiteral' ||
            item.type === 'StringLiteral',
        )
      ) {
        return undefined;
      }
      continue;
    }
    if (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression')
      return undefined;
  }
  return { read: found, text };
}

/** Render a sink whose single read has been replaced, from parse nodes, never by string surgery. */
function splitCall(source: string, call: Node, param: string): Callback | undefined {
  const tracked = trackedRead(source, call);
  if (tracked === undefined) return undefined;
  const callee = read(source, call.callee);
  if (callee === undefined) return undefined;
  const args: string[] = [];
  for (const arg of call.arguments ?? []) {
    if (arg.type === 'CallExpression') {
      args.push(param);
    } else if (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') {
      const body = bodyNode(arg.body);
      const only =
        body !== undefined &&
        body.type === 'BlockStatement' &&
        Array.isArray(body.body) &&
        body.body.length === 1
          ? body.body[0]
          : undefined;
      const inner =
        only !== undefined ? (only.type === 'ReturnStatement' ? only.argument : undefined) : body;
      const prefix = read(source, arg)?.split('=>')[0];
      if (prefix === undefined || inner === undefined || inner.type !== 'CallExpression') {
        return undefined;
      }
      const innerCallee = read(source, inner.callee);
      if (innerCallee === undefined) return undefined;
      args.push(`${prefix}=> ${innerCallee}(${param})`);
    } else {
      const text = read(source, arg);
      if (text === undefined) return undefined;
      args.push(text);
    }
  }
  // The sink must consume the value the compute returns. Replacing a call that wraps a deeper read
  // would drop a sink step, so defer that shape to the author.
  const direct = call.arguments?.length === 1 ? call.arguments[0] : undefined;
  if (direct !== undefined && read(source, direct) !== tracked.text) return undefined;
  return { compute: tracked.text, sink: `${callee}(${args.join(', ')})` };
}

function splitEffect(
  source: string,
  call: Node,
): { readonly split?: Callback; readonly why?: string } {
  const args = call.arguments ?? [];
  // A two-function effect is Solid 2's own form: never touch it, never report it as a gap.
  if (args.length === 2) return {};
  if (args.length !== 1) {
    return { why: 'createEffect takes no arguments or more than one; split it by hand' };
  }
  const fn = args[0];
  if (fn?.type !== 'ArrowFunctionExpression' && fn?.type !== 'FunctionExpression') {
    return { why: 'the effect is not an inline function, so its reads are not decidable here' };
  }
  if ((fn.params ?? []).length !== 0) {
    return { why: 'this effect function takes parameters, so which part computes is ambiguous' };
  }
  const body = bodyNode(fn.body);
  const only =
    body !== undefined &&
    body.type === 'BlockStatement' &&
    Array.isArray(body.body) &&
    body.body.length === 1
      ? body.body[0]
      : undefined;
  const expression =
    only?.type === 'ExpressionStatement'
      ? only.expression
      : only?.type === 'ReturnStatement'
        ? only.argument
        : body !== undefined && body.type === 'CallExpression'
          ? body
          : undefined;
  if (expression === undefined || expression.type !== 'CallExpression') {
    return {
      why: 'the effect body is not exactly one call statement, so which part computes and which applies is ambiguous',
    };
  }
  if (calleeName(expression.callee) === undefined) {
    return {
      why: 'the effect calls a computed or destructured callee, whose reads cannot be proven',
    };
  }
  const split = splitCall(source, expression, 'value');
  if (split === undefined) {
    return {
      why: 'the call does not wrap exactly one zero-argument read as its only argument, so it cannot be split behavior-preservingly',
    };
  }
  if (split.sink.split('value').length !== 2) {
    return {
      why: 'the call uses the name value itself, so the split needs a hand-picked parameter',
    };
  }
  return { split };
}

async function migrate(app: CodemodApp, path: string): Promise<CodemodResult> {
  const source = await app.read(path);
  if (source === undefined || !source.includes('createEffect')) {
    return { changed: [], skipped: [] };
  }
  const edits: { readonly start: number; readonly end: number; readonly text: string }[] = [];
  const skipped: Skip[] = [];
  const parsed = await visitSolidSource(source, path, ({ node }: BabelPath) => {
    if (node.type !== 'CallExpression') return;
    const call = node as Node;
    if (calleeName(call.callee) !== 'createEffect') return;
    const { split, why } = splitEffect(source, call);
    if (split !== undefined) {
      if (typeof call.start === 'number' && typeof call.end === 'number') {
        edits.push({
          start: call.start,
          end: call.end,
          text: `createEffect(() => ${split.compute}, (value) => ${split.sink})`,
        });
      }
      return;
    }
    if (why !== undefined) skipped.push({ path, reason: why });
  });
  if (!parsed) {
    return {
      changed: [],
      skipped: [
        {
          path,
          reason:
            'could not parse this source, so its one-function createEffect calls were left alone; give each a compute and an apply by hand',
        },
      ],
    };
  }
  if (edits.length === 0) return { changed: [], skipped };
  let next = source;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    next = next.slice(0, start) + text + next.slice(end);
  }
  await app.write(path, next);
  return { changed: [path], skipped };
}

export const codemod: Codemod = {
  id: 'solid-2-effect-split',
  since: '32.0.0',
  summary: 'split a provably safe one-function createEffect into Solid 2 compute and apply',
  async run(app) {
    const results: CodemodResult[] = [];
    for (const path of await app.glob('{apps,packages}/**/*.{ts,tsx}')) {
      if (!path.includes('/node_modules/')) results.push(await migrate(app, path));
    }
    return mergeResults(results);
  },
};
