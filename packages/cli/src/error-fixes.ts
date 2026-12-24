// Every `X_*` code's REAL `fix:`, read off the throw site that raises it.
//
// `x errors explain` used to answer `x verify --json` for every code the CLI does not own — 327 of
// 378 — which is a shrug, not an instruction. The framework already writes an executable fix at
// each throw site and the `errors` gate step already proves each one runnable, so the answer is to
// project that text rather than to restate it in a second table nobody keeps current (axiom 2).

// why: Bun ships no path join: the scan needs an absolute path per globbed, scope-relative entry.
import { join } from 'node:path';
import { staticFix } from './error-contract';
import { frameworkScopeDir } from './framework-scope';
import { isGenerated, isTest, isVendored } from './source-files';
import type { CodeFixSite } from './ts-scan';
import { scanCodeFixSites } from './ts-scan';

/** Every throw site of one code, sorted by file then line so two machines answer identically. */
export type CodeFixIndex = ReadonlyMap<string, readonly CodeFixSite[]>;

/**
 * Published packages ship `src` (`"exports": "./src/index.ts"` — the artifact IS the source), so
 * this glob reaches the same files in `node_modules/@ultimat3` that it reaches in `packages/`.
 */
const PACKAGE_SOURCES = '*/src/**/*.{ts,tsx}';

/** What every code starts with, so a file without it declares none. */
const CODE_PREFIX = 'X_';

const byPosition = (a: CodeFixSite, b: CodeFixSite): number =>
  a.at === b.at ? a.line - b.line : a.at.localeCompare(b.at);

/**
 * `x docs`'s `locate()` spelling, deliberately: `@ultimat3/render/src/errors.ts` is the one form
 * that is both a resolvable specifier in an app and an unambiguous file in this monorepo, and two
 * spellings of "where that is" is two things for a reader to learn.
 */
const located = (path: string): string => `@ultimat3/${path}`;

/**
 * One scope directory in, one index out — pure enough for a test to point at a fixture tree. With
 * `only`, that code's sites and no other's.
 */
export async function scanScopeFixes(scope: string, only?: string): Promise<CodeFixIndex> {
  const index = new Map<string, CodeFixSite[]>();
  // `followSymlinks` defaults to FALSE. `node_modules/@ultimat3/*` is a symlink per package under
  // `bun link` and under any workspace an app resolves without realpath, and the default answer
  // there is an empty index — the silent kind of empty, where every code falls back and nothing
  // says a walk found nothing. The scope is a package directory, so there is no tree to run away
  // into.
  const walk = new Bun.Glob(PACKAGE_SOURCES).scan({ cwd: scope, followSymlinks: true });
  for await (const path of walk) {
    if (isTest(path) || isGenerated(path) || isVendored(path)) continue;
    const text = await Bun.file(join(scope, path)).text();
    // Every site's code is a literal of its own file (beside the fix, in a module const, or a table
    // key), so a file that does not spell it holds no site, and the lexing is what costs.
    if (!text.includes(only ?? CODE_PREFIX)) continue;
    for (const site of scanCodeFixSites(text, located(path))) {
      if (only !== undefined && site.code !== only) continue;
      // `${…}` holds a value only the throw site knows. Blanked to `<value>` — the same shape the
      // `errors` step judges the line in — because a fix quoting a variable name an agent cannot
      // resolve reads as a command it can paste, and it is not one.
      const found: CodeFixSite =
        site.fix === undefined ? site : { ...site, fix: staticFix(site.fix) };
      index.set(site.code, [...(index.get(site.code) ?? []), found]);
    }
  }
  for (const sites of index.values()) sites.sort(byPosition);
  return index;
}

/**
 * Whether the walk happened, which an empty index cannot say on its own. `unread` and `read` both
 * produce no entry for a code and they mean opposite things: "this framework does not raise it"
 * against "this process never got to look". A fallback line that cannot tell them apart states the
 * first as fact whenever the second is true.
 */
export type CodeFixScan = 'unread' | 'read';

let pending: Promise<CodeFixIndex> | undefined;
let scanned: CodeFixIndex = new Map();
let state: CodeFixScan = 'unread';

/**
 * Best-effort by design, and therefore **never** a throw. One unreadable file under a
 * `node_modules` an installer left half-written would otherwise reject `loadCodeFixes()`, and its
 * three callers await it unguarded — so a permission bit would take `x errors explain` and the
 * whole of `x mcp serve`'s startup down for an index that is a nicety. `pending` caches the
 * settled promise either way, so a rejection would have been permanent for the process too.
 */
async function build(only?: string): Promise<CodeFixIndex> {
  const scope = frameworkScopeDir();
  if (scope === undefined) return scanned;
  try {
    const found = await scanScopeFixes(scope, only);
    // One code joins what is already read: a second explain in the process still finds the first.
    scanned = only === undefined ? found : new Map([...scanned, ...found]);
    state = 'read';
  } catch {
    // Deliberately swallowed and deliberately not logged: `explainErrorCode` is the reporter, and
    // `state` is what makes it say "could not be read" instead of "nothing raises this code".
    scanned = new Map();
    state = 'unread';
  }
  return scanned;
}

/**
 * Memoised: one walk of the installed framework per process, for the same reason `loadErrorCatalog`
 * imports every package once. Callers await this before anything reads `codeFixes()`, exactly as
 * they await the catalog before reading `listErrorCodes()` — the seam is synchronous because
 * `@ultimat3/mcp`'s `DevCapabilities.explainError` is.
 *
 * `only` is for a caller that will read ONE code: lexing every package for it was 2.4 s of
 * `x errors explain`'s 3.9 s of CPU (2026-12-24). Never memoised as the whole index, so a later
 * `loadCodeFixes()` still reads every package.
 */
export function loadCodeFixes(only?: string): Promise<CodeFixIndex> {
  if (only !== undefined && pending === undefined) return build(only);
  pending ??= build();
  return pending;
}

/** What has been loaded, synchronously. Empty until `loadCodeFixes()` has resolved. */
export const codeFixes = (): CodeFixIndex => scanned;

/** Whether the index above is an answer or an absence. */
export const codeFixScan = (): CodeFixScan => state;

/** Test seam — the counterpart to `resetErrorCatalog`. */
export function resetCodeFixes(): void {
  pending = undefined;
  scanned = new Map();
  state = 'unread';
}
