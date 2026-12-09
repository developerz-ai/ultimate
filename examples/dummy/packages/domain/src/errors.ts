/**
 * Domain error codes. Bare `Error` is banned framework-wide; an invariant break must carry the
 * invariant's name and the fix, because it is usually read by an agent, not a human.
 */

// No default docs link for any code below: an app's code has no page on the framework's docs
// site, so `UltimateError` leaves `docs` absent (32.0.0; `errorDocsUrl(code)` is for framework
// codes alone). A declaration that has a page to point at sets `docs:` itself.

import { defineError } from '@ultimat3/core/page';

/** 422: every invariant here is a value a caller handed in that the domain cannot hold. */
export const InvariantViolation = defineError<{
  readonly invariant: string;
  readonly cause: string;
  readonly fix: string;
}>({
  code: 'X_DOMAIN_INVARIANT',
  title: 'a domain invariant does not hold',
  status: 422,
  cause: (d) => `${d.invariant}: ${d.cause}`,
  fix: (d) => d.fix,
});
