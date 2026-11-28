// The one place an error's documentation URL is built: the docs site's page for that code. Core's
// registry and `SchemaError` both read it, so no tier-0 package keeps a copy to fall out of step.

/** The docs site's error pages, one per code (`dummy/docs-site`'s `errors/[code]`). */
const ERROR_DOCS_ORIGIN = 'https://ultimate.developerz.ai/errors';

/** `X_DB_DRIFT` → `https://ultimate.developerz.ai/errors/X_DB_DRIFT/` — the form the site serves. */
export const errorDocsUrl = (code: string): string =>
  `${ERROR_DOCS_ORIGIN}/${encodeURIComponent(code)}/`;
