/** Schema-layer error codes. Everything here is a programming error, not a user error. */

// No default docs link for any code below: an app's code has no page on the framework's docs
// site, so `UltimateError` leaves `docs` absent (32.0.0; `errorDocsUrl(code)` is for framework
// codes alone). A declaration that has a page to point at sets `docs:` itself.

import { defineError } from '@ultimat3/core/page';

/**
 * Thrown when a repo builds a statement against a tenant-scoped table without an org filter.
 * A cross-tenant read is the one bug class that must fail loudly rather than return rows. A 500
 * DECLARED, not one by omission: it is this app's bug, the monitor should hear of it, and the
 * caller learns only the code.
 */
export const TenantMissing = defineError<string>({
  code: 'X_DB_TENANT_MISSING',
  title: 'a tenant-scoped statement carries no org filter',
  status: 500,
  cause: (table) => `query on tenant-scoped table "${table}" has no orgId predicate`,
  fix: (table) =>
    `add .where({ orgId }) — or drop .tenant() from the ${table} entity if it is a catalog`,
});
