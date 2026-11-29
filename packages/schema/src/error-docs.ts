// The one place an error's documentation URL is built: the docs site's page for that code. Core's
// registry and `SchemaError` both read it, so no tier-0 package keeps a copy to fall out of step.

/** The docs site, which serves one page per code (`dummy/docs-site`'s `errors/[code]`). */
const DOCS_SITE = 'https://ultimate.developerz.ai';

/**
 * How a code is spelled (`X_SCREAMING_SNAKE`). Checked before the code becomes a path segment:
 * `encodeURIComponent` leaves `.` and `..` alone, and URL parsing resolves `errors/../` to the
 * site root — the one character set a code may hold has no dot, slash or percent in it.
 */
const CODE = /^X_[A-Z0-9_]+$/;

/**
 * `X_DB_DRIFT` → `https://ultimate.developerz.ai/errors/X_DB_DRIFT/` — the form the site serves.
 * A string that is not a code has no page, so it gets the index of every code (`/error-codes/`,
 * the wiki's `Error-Codes.md`): a real page, never a path built from the string.
 */
export const errorDocsUrl = (code: string): string =>
  `${DOCS_SITE}/${CODE.test(code) ? `errors/${code}` : 'error-codes'}/`;
