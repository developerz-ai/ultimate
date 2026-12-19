// Single responsibility: granting a browser permission to an origin in the harness's browser (CDP's
// `Browser.grantPermissions`), so a test reaches what a headless profile never grants by itself —
// a service worker's `showNotification` after `deliverPush`, a page's geolocation. A free function
// over the session, as `newBrowserContext(session)` is, so `E2eSession` gains no member.

import type { E2eContext } from './cdp-e2e-context';
import type { E2eSession } from './cdp-e2e-session';
import { sessionPortOf } from './cdp-ports';

export interface GrantPermissionsOptions {
  /** The origin granted: `http://localhost:3000`. */
  readonly origin: string;
  /**
   * CDP permission names, as `Browser.grantPermissions` takes them: `notifications`, `geolocation`.
   * The whole set for the origin: a later call replaces it.
   */
  readonly permissions: readonly string[];
  /** The profile granted in. Default: the run's file context in an e2e run, else the first one. */
  readonly context?: E2eContext | undefined;
}

/**
 * Grants `permissions` to `origin` from now on, without a prompt. The list is the WHOLE set for that
 * origin and context: Chrome replaces what an earlier call granted, so granting `notifications` and
 * then `geolocation` leaves only `geolocation` — pass both in one call. Chrome refuses a name it does
 * not know, and that refusal is the call's (`X_CDP_CALL_FAILED`). A session the harness did not build
 * is `X_TEST_FIXTURE_UNAVAILABLE`.
 */
export async function grantPermissions(
  session: E2eSession,
  options: GrantPermissionsOptions,
): Promise<void> {
  const port = sessionPortOf(session, 'grantPermissions');
  const browserContextId = options.context?.id ?? (await port.context());
  await port.connection.send('Browser.grantPermissions', {
    origin: options.origin,
    permissions: [...options.permissions],
    ...(browserContextId === undefined ? {} : { browserContextId }),
  });
}
