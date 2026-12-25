// The one place an asset route's tag and rate-limit bucket are written. Every route serving built
// bytes (chunks, stylesheets, icons, site files, framework scripts) spends `assets`, not `default`:
// one page load is dozens of content-hashed GETs, and `default`'s 120 burst at 2/s answered 429 to
// an office behind one NAT from the fifth route on.

import type { RouteMeta } from '@ultimat3/http';

/** The tag `withRetainedAssets` and the manifest read to know a route serves built bytes. */
export const ASSET_ROUTE_TAG = 'assets';

/** The bucket in `@ultimat3/http`'s `DEFAULT_RATE_LIMIT` an asset route spends. */
export const ASSET_RATE_LIMIT_BUCKET = 'assets';

/**
 * What an asset route declares itself; the tag, the bucket and who is asked are this function's to
 * write. `auth` is `'public'` and nothing else: no caller is ever known here, so a route that needs
 * one is no asset route (`/media`, which reads a tenant's uploads, is mounted without this).
 */
export type AssetRouteDeclaration = Omit<
  RouteMeta,
  'auth' | 'authenticate' | 'policy' | 'tags' | 'rateLimit' | RateLimitWrittenHere
> & { readonly auth: 'public' };

type RateLimitWrittenHere = 'rateLimitBucket' | 'rateLimitedBy' | 'rateLimitScope';

/**
 * The meta of a route whose answer is its URL's alone: a built file is the same for everybody, so
 * nobody is asked who they are and nothing is read or written to send it. The app's authenticator
 * ran on every script of a signed-in page, and each was counted in the shared store: two statements
 * for a file already in memory, and a 500, so an island that never mounts, whenever either failed.
 *
 * Counted in this process's memory, by address: a flood of asset requests meets 429 past the
 * bucket, and no longer writes a row for each one.
 *
 * Not optional per route: `asset-route-meta.test.ts` walks the reference app's built table and
 * refuses any `assets.*` route whose meta did not come through here.
 */
export const assetRouteMeta = (meta: AssetRouteDeclaration): RouteMeta => ({
  ...meta,
  authenticate: () => null,
  tags: [ASSET_ROUTE_TAG],
  rateLimit: ASSET_RATE_LIMIT_BUCKET,
  rateLimitScope: 'process',
});
