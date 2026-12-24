// Single responsibility: a `DbClient` whose reads are the primary's, for rows that say who somebody is
// and what they may do. A read replica answers those as they were: a password already reset, a key
// already revoked, a code not there yet. Outside a replica scope, where nothing routes, it adds nothing.

import { type DbClient, withPrimaryReads } from '@ultimat3/db';

/** `client` is resolved per call, as the adapter's own is: a transaction opened later is joined. */
export const onPrimary = (client: () => DbClient): DbClient => ({
  query: (fragment) => withPrimaryReads(() => client().query(fragment)),
  one: (fragment) => withPrimaryReads(() => client().one(fragment)),
  execute: (fragment) => withPrimaryReads(() => client().execute(fragment)),
});
