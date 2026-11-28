// major 32: the table handle lost `updateWhere(filter, patch)` / `deleteWhere(filter)`; a chain's
// `.where(filter).updateAll(patch)` / `.where(filter).deleteAll()` is the one filtered write. A
// mechanical rewrite of each call on a `db.<table>` / `tx.<table>` handle, its options kept. A
// repository's own `updateWhere` (the `Repo` contract) is another receiver and is never touched.

import type { Codemod, CodemodApp, CodemodResult, CodemodSkip } from './codemod';

/** `db.posts.updateWhere(` / `tx.likes.deleteWhere(` — `ctx.db.runs.…` too, by its last `db`. */
const CALL = /\b(?:db|tx)\.[A-Za-z_$][\w$]*\.(updateWhere|deleteWhere)\(/g;

/** How many arguments each takes: the filter, the patch for an update, then optional options. */
const ARITY = { updateWhere: [2, 3], deleteWhere: [1, 2] } as const;
type Verb = keyof typeof ARITY;

/**
 * The call's top-level arguments, from its `(` to the matching `)`, by a scan that skips strings
 * and template text; `undefined` when it does not close (a comment holding a bracket, say).
 */
function callArguments(
  source: string,
  open: number,
): { readonly args: readonly string[]; readonly end: number } | undefined {
  const args: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "'" || char === '"' || char === '`') {
      let end = index + 1;
      while (end < source.length && source[end] !== char) end += source[end] === '\\' ? 2 : 1;
      index = end;
    } else if (char === '(' || char === '{' || char === '[') {
      depth += 1;
    } else if (char === ')' || char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) {
        args.push(source.slice(start, index));
        return { args: args.map((arg) => arg.trim()).filter((arg) => arg !== ''), end: index };
      }
    } else if (char === ',' && depth === 1) {
      args.push(source.slice(start, index));
      start = index + 1;
    }
  }
  return undefined;
}

const lineOf = (source: string, at: number): number => source.slice(0, at).split('\n').length;

/** The file rewritten, and each call it could not rewrite with the edit to make by hand. */
function rewrite(source: string, path: string): { readonly next: string; skipped: CodemodSkip[] } {
  const skipped: CodemodSkip[] = [];
  let next = '';
  let copied = 0;
  for (const match of source.matchAll(CALL)) {
    const verb = match[1] as Verb;
    const nameAt = match.index + match[0].length - verb.length - 1;
    const parsed = callArguments(source, match.index + match[0].length - 1);
    const [least, most] = ARITY[verb];
    const count = parsed?.args.length ?? -1;
    if (parsed === undefined || count < least || count > most) {
      const chain = verb === 'updateWhere' ? '.updateAll(patch)' : '.deleteAll()';
      skipped.push({
        path,
        reason: `${match[0].slice(0, -1)}(…) at line ${lineOf(source, match.index)} takes arguments this codemod does not rewrite: write it as .where(filter)${chain}`,
      });
      continue;
    }
    const [filter, ...rest] = parsed.args;
    const tail =
      verb === 'updateWhere' ? `updateAll(${rest.join(', ')})` : `deleteAll(${rest.join(', ')})`;
    next += `${source.slice(copied, nameAt)}where(${filter}).${tail}`;
    copied = parsed.end + 1;
  }
  return { next: next + source.slice(copied), skipped };
}

async function run(app: CodemodApp): Promise<CodemodResult> {
  const changed: string[] = [];
  const skipped: CodemodSkip[] = [];
  for (const path of await app.glob('{apps,packages}/**/*.{ts,tsx}')) {
    if (path.includes('node_modules/')) continue;
    const source = (await app.read(path)) ?? '';
    if (!source.includes('Where(')) continue;
    const result = rewrite(source, path);
    skipped.push(...result.skipped);
    if (result.next !== source) {
      await app.write(path, result.next);
      changed.push(path);
    }
  }
  return { changed, skipped };
}

export const codemod: Codemod = {
  id: 'filtered-write-chain',
  since: '32.0.0',
  summary:
    'db.<table>.updateWhere(filter, patch) / deleteWhere(filter) → .where(filter).updateAll(patch) / .deleteAll()',
  run,
};
