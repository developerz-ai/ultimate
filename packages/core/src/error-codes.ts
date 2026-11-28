// Single responsibility: the framework-wide error-code registry (code -> title + docs).
// One source of truth so the CLI, the dev overlay and `--json` render identical text.
// The cycle with ./errors is intentional and safe: nothing here touches UltimateError at
// module-evaluation time.

import { errorDocsUrl } from '@ultimat3/schema';
import { UltimateError } from './errors';

/** Re-exported: schema owns the one builder, and core's callers reach it through core. */
export { errorDocsUrl };

export interface ErrorCodeDescriptor {
  readonly title: string;
  /** The docs site's page for a framework code, or what a declaration set; absent otherwise. */
  readonly docs?: string | undefined;
}

/** Who registered a code: the framework's own have a page on the docs site, an app's do not. */
export interface RegisterOptions {
  readonly owner?: 'framework' | 'app';
}

export interface ErrorCodeDeclaration {
  readonly title: string;
  readonly docs?: string | undefined;
}

export interface ErrorCodeEntry extends ErrorCodeDescriptor {
  readonly code: string;
}

/**
 * A declaration as the registry keeps it: the docs URL only when the declaration set its own. The
 * default is derived from the code on read (`describeErrorCode`), so the registry — in every
 * browser graph — holds no URL string per code.
 */
export function descriptor(declaration: ErrorCodeDeclaration): ErrorCodeDeclaration {
  return Object.freeze({ title: declaration.title, docs: declaration.docs });
}

/**
 * Empty at load, on purpose: core's own titles live in `core-error-codes.ts`, which the barrel
 * bare-imports as a side-effect anchor. A browser module that constructs an `UltimateError` from a
 * light path pays for the class and this lookup, not a 40-row table — an untitled code renders
 * through `humanize`, the trade `@ultimat3/realtime` already made for its own titles.
 */
/** `framework`: registered by an `@ultimat3` package, so the docs site has a page for it. */
interface Registered extends ErrorCodeDeclaration {
  readonly framework: boolean;
}

const registry = new Map<string, Registered>();

/** What `resetErrorCodes` restores: the codes `registerCoreErrorCodes` installed. */
const coreCodes = new Map<string, Registered>();

/** `core-error-codes.ts`'s one call. Registered like any package's, and remembered for a reset. */
export function registerCoreErrorCodes(
  codes: Readonly<Record<string, ErrorCodeDeclaration>>,
): void {
  registerErrorCodes(codes, { owner: 'framework' });
  for (const code of Object.keys(codes)) {
    const registered = registry.get(code);
    if (registered !== undefined) coreCodes.set(code, registered);
  }
}

/**
 * Register a package's codes. Throws `X_ERROR_CODE_DUPLICATE` on collision so two packages
 * can never disagree about what a code means. `owner: 'framework'` is every `@ultimat3` package's
 * call and the only one whose codes link to a docs-site page; the default, `'app'`, links nothing
 * (`defineError` is an app's door), because the site documents no code it does not ship.
 */
export function registerErrorCodes(
  codes: Readonly<Record<string, ErrorCodeDeclaration>>,
  options?: RegisterOptions,
): void {
  const duplicates: string[] = [];
  for (const code of Object.keys(codes)) {
    if (registry.has(code)) duplicates.push(code);
  }
  if (duplicates.length > 0) {
    throw new UltimateError({
      code: 'X_ERROR_CODE_DUPLICATE',
      cause: `already registered: ${duplicates.join(', ')}`,
      // No code spliced in: this module is in every browser graph, and screening a value for the
      // shell would pull the render helper in with it. The cause names the codes.
      fix: 'git grep -n registerErrorCodes   # rename one of the codes the cause names',
      meta: { duplicates },
    });
  }
  for (const [code, declaration] of Object.entries(codes)) {
    registry.set(code, { ...descriptor(declaration), framework: options?.owner === 'framework' });
  }
}

/** `X_DB_DRIFT` -> `db drift`. Deterministic fallback so an unknown code still renders. */
function humanize(code: string): string {
  return code.replace(/^X_/, '').toLowerCase().replaceAll('_', ' ');
}

/** What a declaration set, else the docs-site page when the framework owns the code, else none. */
const docsOf = (code: string, known: Registered | undefined): string | undefined =>
  known?.docs ?? (known?.framework === true ? errorDocsUrl(code) : undefined);

export function describeErrorCode(code: string): ErrorCodeDescriptor {
  const known = registry.get(code);
  return Object.freeze({
    title: known?.title ?? humanize(code),
    docs: docsOf(code, known),
  });
}

export function hasErrorCode(code: string): boolean {
  return registry.has(code);
}

/** Sorted, stable — the CLI prints this for `x errors --json`. */
export function listErrorCodes(): readonly ErrorCodeEntry[] {
  return [...registry.entries()]
    .map(([code, value]) => ({
      code,
      title: value.title,
      docs: docsOf(code, value),
    }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}

/** Test-only: drop everything a package registered, keeping core's codes. */
export function resetErrorCodes(): void {
  registry.clear();
  for (const [code, value] of coreCodes) registry.set(code, value);
}

/**
 * Test-only: capture the registry and get the undo back. Every package registers its codes once,
 * at import time, and bun shares one process across test files — so a file that resets the
 * registry permanently strips the titles of every package imported before it, and their errors
 * render the humanised fallback (`X_DB_DRIFT: db drift`) for the rest of the run. Returning the
 * restore rather than a value is deliberate: there is nothing to hand back to the wrong registry.
 */
export function errorCodeSnapshot(): () => void {
  const saved = new Map(registry);
  return () => {
    registry.clear();
    for (const [code, value] of saved) registry.set(code, value);
  };
}
