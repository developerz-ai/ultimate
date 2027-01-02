// Where the browser goes when an action is done, and where its form's Cancel leads: the address the
// action names, or the page the admin would show. Asked after the write has committed, so an
// address that is none is reported and never turns a done action into an error page.

import { logger, reportError, tryUseContext } from '@ultimat3/core';
import type { AdminApp } from './admin';
import { AdminPagePathInvalidError } from './errors';
import type { AdminAction } from './registry';

/** Any origin: an address of the admin never leaves it, whatever was put into the path. */
const ORIGIN = 'http://admin.invalid';

/** `path` under the admin's base as it was served, or `null` when it names something outside it. */
function withinAdmin(basePath: string, path: string): string | null {
  const base = new URL(`${basePath}/`, ORIGIN);
  const to = URL.parse(`${basePath}${path}`, ORIGIN);
  if (to === null || to.origin !== base.origin) return null;
  return `${to.pathname}/`.startsWith(base.pathname)
    ? `${to.pathname}${to.search}${to.hash}`
    : null;
}

export function landingOf(
  app: Pick<AdminApp, 'basePath'>,
  action: AdminAction,
  at: { readonly id: string | null; readonly output?: unknown },
  otherwise: string,
): string {
  if (action.landing === undefined) return otherwise;
  try {
    const path = action.landing(at);
    const href = withinAdmin(app.basePath, path);
    if (href !== null) return href;
    throw new AdminPagePathInvalidError({
      path,
      cause: `is where the action ${action.name} lands, and no address under ${app.basePath}`,
      fix: "landing: ({ id }) => '/orgs?org=' + encodeURIComponent(id ?? '')   // rooted at the admin's basePath, as a page's path is",
    });
  } catch (error) {
    logger.error('admin.action.landing_failed', { action: action.name, error });
    reportError(error, {
      source: 'http',
      scope: { requestId: tryUseContext()?.requestId, operation: `admin.action ${action.name}` },
    });
    return otherwise;
  }
}
