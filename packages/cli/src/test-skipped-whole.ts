// Whether a test file that registered nothing skipped itself: `describe.skipIf(…)` over a body that
// returns before its tests, which is how a service's URL is narrowed for TypeScript. Bun calls the
// body and counts no skip, so only the source says it. What this cannot place is an empty file.

import { maskLiterals, stripComments } from '@ultimat3/core';
import { closingBracket } from './source-list-edit';
import { CLOSERS, OPENERS } from './ts-scan';

/** `describe.skipIf(`, and `describe.skip` where a name is given one of the two describes. */
const SKIPS = /(?<![\w$.])describe(?:\.[a-z]+)*\.(?:skipIf|if|skip)\b/g;
/** The name a statement up to a skip declares: `const live = url ? describe : describe.skip`. */
const NAMED = /^[\s\S]*(?<![\w$.])(?:const|let)\s+([\w$]+)\s*=(?!=)/;
const EARLY = /(?<![\w$.])if ?\(\) ?(return\b|\{\})/;
const ONLY_RETURNS = /^\s*return\b[^;{}]*;?\s*$/;
const REGISTERS =
  /(?<![\w$.])(?:test|it|describe|[A-Za-z]\w*Test)(?:\.[A-Za-z]\w*)*\s*(?:\(|\.each\b)/;
/** A call that is a statement of its own: `behavesLike(…)`, an app's own `conformance(…)`. */
const CALLS = /(?:^|[;})]) ?(?:await )?([A-Za-z_$][\w$]*) ?\(/g;
const NO_TEST_COMES_OF =
  /^(?:(?:before|after)(?:All|Each)|expect|if|for|while|switch|catch|return|function)$/;

/** A block's own text: what nests in it dropped, spaces folded, and where each character stood. */
function flatten(block: string): { readonly text: string; readonly at: readonly number[] } {
  let text = '';
  const at: number[] = [];
  let depth = 0;
  for (let index = 0; index < block.length; index += 1) {
    const raw = block[index] as string;
    const char = /\s/.test(raw) ? ' ' : raw;
    if (CLOSERS.has(char)) depth -= 1;
    if (depth === 0 && !(char === ' ' && text.endsWith(' '))) {
      text += char;
      at.push(index);
    }
    if (OPENERS.has(char)) depth += 1;
  }
  return { text, at };
}

/** The first block-bodied function among the arguments opening at `open`. */
function callbackOf(masked: string, open: number): string | undefined {
  const args = masked.slice(open, Math.max(open, closingBracket(masked, open)));
  const arrow = /=>\s*\{|(?<![\w$.])function\b[^{]*\{/.exec(args);
  if (arrow === null) return undefined;
  const start = arrow.index + arrow[0].length;
  return args.slice(start, Math.max(start, closingBracket(args, start - 1)));
}

/** Every body a describe that may be skipped is handed: called in place, or through a name. */
function skippableBodies(masked: string): readonly string[] {
  const calls: number[] = [];
  for (const skip of masked.matchAll(SKIPS)) {
    const end = skip.index + skip[0].length;
    const open = /^\s*\(/.exec(masked.slice(end, end + 200));
    const close = open === null ? -1 : closingBracket(masked, end + open[0].length - 1);
    const call = /^\s*\(/.exec(masked.slice(close + 1, close + 201));
    if (close !== -1 && call !== null) calls.push(close + call[0].length);
    const statement = masked.slice(masked.lastIndexOf(';', skip.index) + 1, skip.index);
    const name = NAMED.exec(statement)?.[1];
    if (name === undefined) continue;
    const called = new RegExp(`(?<![\\w$.])${RegExp.escape(name)}\\s*\\(`, 'g');
    for (const use of masked.matchAll(called)) calls.push(use.index + use[0].length - 1);
  }
  return calls.flatMap((open) => callbackOf(masked, open) ?? []);
}

/** Whether `body` returns early under a condition of its own, and has tests past that line. */
function returnsBeforeTests(body: string): boolean {
  const { text, at } = flatten(body);
  const early = EARLY.exec(text);
  if (early === null) return false;
  const end = early.index + early[0].length;
  if (early[1] === '{}') {
    const block = body.slice((at[end - 2] ?? 0) + 1, at[end - 1]);
    if (!ONLY_RETURNS.test(block)) return false;
  }
  if (REGISTERS.test(body.slice(at[end - 1]))) return true;
  return [...text.slice(end).matchAll(CALLS)].some(([, name = '']) => !NO_TEST_COMES_OF.test(name));
}

/** Whether the tests of `source` sit behind a skip of its own that leaves bun nothing to count. */
export const skipsItselfWhole = (source: string): boolean =>
  source.includes('describe') &&
  skippableBodies(maskLiterals(stripComments(source))).some(returnsBeforeTests);
