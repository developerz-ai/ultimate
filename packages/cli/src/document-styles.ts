// One question the gate asks of what a render actually emits: does the document carry its
// global style layer?
//
// Every rule `@ultimat3/ui` emits reads a custom property — `background:rgb(var( --color-bg)/1)`,
// `padding:var(--space-8)` — so CSS with no `:root` definitions is a document the browser drops
// every one of those declarations from, byte-for-byte identical to a working page apart from the
// styling nobody sees missing. A silent failure is exactly what axiom 3 exists for.

import { errorDocsUrl } from '@ultimat3/core';
import type { Surface } from '@ultimat3/render';
import { routeEntries } from '@ultimat3/render';
import { stylesFor } from '@ultimat3/render/server';
import type { Finding } from './output';

/** The stylesheet an app is expected to own, named in the fix so it is one edit, not a hunt. */
export const APP_GLOBAL_STYLESHEET = 'shared/global.scss';
export const APP_GLOBAL_MODULE = 'shared/global.ts';

/**
 * A custom property DEFINED at the document root. `var(--color-bg)` is a *use* and cannot match —
 * there is no colon after the name — which is the whole distinction the check turns on: the broken
 * document was full of uses and had not one definition.
 */
const ROOT_CUSTOM_PROPERTY = /:root[^{}]*\{[^{}]*--[\w-]+\s*:/;

export const definesRootCustomProperties = (css: string): boolean => ROOT_CUSTOM_PROPERTY.test(css);

export interface SurfaceDocument {
  readonly surface: Surface;
  /** Exactly the CSS `runtime-render.ts` would inline into a document on this surface. */
  readonly css: string;
}

/**
 * Every surface that renders a document, with the CSS one would carry — a route lives on `site/`
 * or `app/` only, so `api/` (no document) never appears. Read from render's own registry, filled when the CLI loaded the app: a second walk of
 * the app's stylesheets here would be a second answer to "what does this document contain".
 */
export function documentSurfaces(): readonly SurfaceDocument[] {
  const surfaces = new Set(routeEntries().map((entry) => entry.surface));
  return [...surfaces]
    .sort()
    .map((surface) => ({ surface, css: stylesFor(surface) }) satisfies SurfaceDocument);
}

export function checkDocumentStyles(documents: readonly SurfaceDocument[]): readonly Finding[] {
  return documents
    .filter((document) => !definesRootCustomProperties(document.css))
    .map((document) => ({
      code: 'X_STYLES_GLOBAL_MISSING',
      cause: `a ${document.surface}/ document carries ${document.css.length} characters of CSS and defines no :root custom properties, so every var(--color-*) and var(--space-*) in it resolves to nothing`,
      fix: `import './global.scss';   // as apps/web/${APP_GLOBAL_MODULE}, beside apps/web/${APP_GLOBAL_STYLESHEET} holding @use '@ultimat3/ui/global.scss';`,
      docs: errorDocsUrl('X_STYLES_GLOBAL_MISSING'),
      at: `apps/web/${APP_GLOBAL_STYLESHEET}`,
    }));
}
