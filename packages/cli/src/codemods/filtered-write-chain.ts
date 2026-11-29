// major 32: the table handle lost `updateWhere(filter, patch)` / `deleteWhere(filter)`; a chain's
// `.where(filter).updateAll(patch)` / `.where(filter).deleteAll()` is the one filtered write. Each
// call on `<root>.<table>` is rewritten only when `<root>` resolves to a `database(…)` handle
// (`filtered-write-receivers.ts`); any other `<root>.<table>` call is reported, never guessed at.

import { maskLiterals } from '@ultimat3/core';
import { lineIndex } from '../ts-scan';
import type { Codemod, CodemodApp, CodemodResult, CodemodSkip } from './codemod';
import { type HandleIndex, handleIndex, handleRoots } from './filtered-write-receivers';
import { shadowRanges } from './filtered-write-shadows';

/** `<root>.<table>.updateWhere(` — matched on masked text, so a comment or a string never matches. */
const CALL = /(?<![\w$.])([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\.(updateWhere|deleteWhere)\(/g;

/** How many arguments each takes: the filter, the patch for an update, then optional options. */
const ARITY = { updateWhere: [2, 3], deleteWhere: [1, 2] } as const;
type Verb = keyof typeof ARITY;
const CHAIN: Record<Verb, string> = {
  updateWhere: '.where(filter).updateAll(patch)',
  deleteWhere: '.where(filter).deleteAll()',
};

type Range = readonly [number, number];

export interface Call {
  readonly at: number;
  readonly root: string;
  readonly verb: Verb;
  /** Where `updateWhere` starts: the text before it is kept as written. */
  readonly nameAt: number;
  /** Each top-level argument's `[from, to)` in the source, comments included. */
  readonly args: readonly Range[];
  /** Index of the call's closing `)`. */
  readonly close: number;
}

/**
 * The call's top-level arguments, read on masked text — comments, strings, template text and regex
 * bodies blanked with every offset kept — so a `)` in any of them ends nothing. `undefined` when it
 * does not close, or when a top-level `<` makes a `,` ambiguous (a generic call, or a comparison).
 */
function readCall(masked: string, open: number): Pick<Call, 'args' | 'close'> | undefined {
  const args: [number, number][] = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '{' || char === '[') depth += 1;
    else if (char === ')' || char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) {
        args.push([start, index]);
        // A trailing comma leaves a blank last segment; a comment-only one joins its neighbour.
        const kept = args.filter(([from, to]) => masked.slice(from, to).trim() !== '');
        return { args: kept, close: index };
      }
    } else if (depth === 1 && char === ',') {
      args.push([start, index]);
      start = index + 1;
    } else if (depth === 1 && char === '<' && masked[index - 1] !== '=') return undefined;
  }
  return undefined;
}

/** The first call at or after `offset`, by binary search over calls in source order. */
function firstFrom(calls: readonly Call[], offset: number): number {
  let low = 0;
  let high = calls.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((calls[mid] as Call).at < offset) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * One argument as written, nested calls rewritten. Its surrounding blank space goes; a trailing `//`
 * comment keeps the newline that ends it, or the `)` written after it would be inside the comment.
 */
function argument(source: string, masked: string, calls: readonly Call[], [from, to]: Range) {
  const text = emit(source, masked, calls, from, to).trim();
  const codeEnd = from + masked.slice(from, to).trimEnd().length;
  return source.slice(codeEnd, to).includes('//') ? `${text}\n` : text;
}

/**
 * The source from `from` to `to`, every resolved call in it rewritten inside its parent. Only the
 * calls inside the range are read — found by binary search, left past each call's close — so a
 * file's rewrite is linear in its calls, never one pass over all of them per argument.
 */
function emit(
  source: string,
  masked: string,
  calls: readonly Call[],
  from: number,
  to: number,
): string {
  let text = '';
  let copied = from;
  for (let next = firstFrom(calls, from); next < calls.length; ) {
    const call = calls[next] as Call;
    if (call.at >= to) break;
    const [filter, ...rest] = call.args.map((range) => argument(source, masked, calls, range));
    const tail = call.verb === 'updateWhere' ? 'updateAll' : 'deleteAll';
    text += `${source.slice(copied, call.nameAt)}where(${filter}).${tail}(${rest.join(', ')})`;
    copied = call.close + 1;
    next = firstFrom(calls, copied);
  }
  return text + source.slice(copied, to);
}

/** The source with every planned call rewritten. */
export const emitCalls = (source: string, masked: string, calls: readonly Call[]): string =>
  emit(source, masked, calls, 0, source.length);

/** The calls in a file this codemod rewrites, and each it could not, with the edit by hand. */
export function planCalls(
  source: string,
  path: string,
  roots: ReadonlyMap<string, ReadonlySet<number>>,
): { readonly masked: string; readonly calls: readonly Call[]; readonly skipped: CodemodSkip[] } {
  const masked = maskLiterals(source);
  const lineAt = lineIndex(source);
  const skipped: CodemodSkip[] = [];
  const calls: Call[] = [];
  const shadows = new Map<string, readonly Range[]>();
  const skip = (shown: string, why: string, name: Verb): void => {
    skipped.push({ path, reason: `${shown} ${why}: write it as ${CHAIN[name]}` });
  };
  for (const match of masked.matchAll(CALL)) {
    const [whole, root, table, name] = match as unknown as [string, string, string, Verb];
    const shown = `${root}.${table}.${name}(…) at line ${lineAt(match.index)}`;
    const repo = `; a Repo of your own keeps its ${name}`;
    if (!roots.has(root)) {
      skipped.push({
        path,
        reason: `${shown} is on ${root}, which this codemod cannot resolve to a database() handle from '@ultimat3/entity': if it is one, write it as ${CHAIN[name]}${repo}`,
      });
      continue;
    }
    const handles = roots.get(root) ?? new Set<number>();
    const ranges = shadows.get(root) ?? shadowRanges(masked, root, handles);
    shadows.set(root, ranges);
    if (ranges.some(([from, to]) => match.index >= from && match.index < to)) {
      skipped.push({
        path,
        reason: `${shown} is on ${root}, which a parameter or local of that name shadows here: if it is the database() handle, write it as ${CHAIN[name]}${repo}`,
      });
      continue;
    }
    const parsed = readCall(masked, match.index + whole.length - 1);
    const [least, most] = ARITY[name];
    const count = parsed?.args.length ?? -1;
    if (parsed?.args.some(([from, to]) => masked.slice(from, to).trimStart().startsWith('...'))) {
      skip(shown, 'spreads its arguments, which this codemod does not split', name);
    } else if (parsed === undefined || count < least || count > most) {
      skip(shown, 'takes arguments this codemod does not rewrite', name);
    } else {
      const nameAt = match.index + whole.length - name.length - 1;
      calls.push({ at: match.index, root, verb: name, nameAt, ...parsed });
    }
  }
  return { masked, calls, skipped };
}

async function run(app: CodemodApp): Promise<CodemodResult> {
  const changed: string[] = [];
  const skipped: CodemodSkip[] = [];
  const paths = (await app.glob('{apps,packages}/**/*.{ts,tsx}')).filter(
    (path) => !path.includes('node_modules/'),
  );
  let index: HandleIndex | undefined;
  for (const path of paths) {
    const source = (await app.read(path)) ?? '';
    if (!source.includes('Where(')) continue;
    index ??= await handleIndex(app, paths);
    const plan = planCalls(source, path, await handleRoots(index, path, source));
    skipped.push(...plan.skipped);
    const next = emitCalls(source, plan.masked, plan.calls);
    if (next !== source) {
      await app.write(path, next);
      changed.push(path);
    }
  }
  return { changed, skipped };
}

export const codemod: Codemod = {
  id: 'filtered-write-chain',
  since: '32.0.0',
  summary:
    'db.<table>.updateWhere(filter, patch) / deleteWhere(filter) → .where(filter).updateAll(patch) / .deleteAll(), on a database() handle',
  run,
};
