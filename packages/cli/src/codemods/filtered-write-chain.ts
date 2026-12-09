// Major 32 removed the table handle's `updateWhere`/`deleteWhere`; `.where(f).updateAll(p)` and
// `.where(f).deleteAll()` replace them. Report-only: telling a `database()` handle from an app's own
// `Repo` needs a type checker, so each call is listed with its chain form, nothing is edited, and
// the app's typecheck (TS2339) names any call this scan did not see.

import { maskLiterals } from '@ultimat3/core';
import { lineIndex } from '../ts-scan';
import type { Codemod, CodemodApp, CodemodResult, CodemodSkip } from './codemod';

/**
 * `<x>.<table>.updateWhere(` on masked text — comments and string contents blanked, offsets kept —
 * so blank space between the parts covers a comment, and a call inside a string is never one.
 */
const CALL =
  /(?<![\w$])([A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)+?)\s*(\??\.)\s*(updateWhere|deleteWhere)\s*\(/g;

const CHAIN = {
  updateWhere: '.where(filter).updateAll(patch, options)',
  deleteWhere: '.where(filter).deleteAll(options)',
} as const;
type Verb = keyof typeof CHAIN;

/** One notice per call this file holds, in source order. */
function notices(source: string, path: string): readonly CodemodSkip[] {
  const lineAt = lineIndex(source);
  return [...maskLiterals(source).matchAll(CALL)].map((match) => {
    const [, receiver, operator, verb] = match as unknown as [string, string, string, Verb];
    const table = receiver.replace(/\s+/g, '');
    return {
      path,
      reason: `${table}${operator}${verb}(…) at line ${lineAt(match.index)}: a database() table handle has no ${verb} from 32.0.0 — write ${table}${operator}${CHAIN[verb].slice(1)}, options only where the call passed them, and guard a filter value that can be undefined (X_WRITE_UNFILTERED); a Repo of your own keeps its ${verb}. A call this list misses is TS2339 in x verify's typecheck`,
    };
  });
}

async function run(app: CodemodApp): Promise<CodemodResult> {
  const skipped: CodemodSkip[] = [];
  for (const path of await app.glob('{apps,packages}/**/*.{ts,tsx}')) {
    if (path.includes('node_modules/')) continue;
    const source = (await app.read(path)) ?? '';
    if (source.includes('Where')) skipped.push(...notices(source, path));
  }
  return { changed: [], skipped };
}

export const codemod: Codemod = {
  id: 'filtered-write-chain',
  since: '32.0.0',
  summary:
    'lists every <x>.<table>.updateWhere / deleteWhere call with its chain form, .where(filter).updateAll(patch) / .deleteAll(); edits nothing',
  run,
};
