/** Errors the orgs feature can raise. */

// No default docs link for any code below: an app's code has no page on the framework's docs
// site, so `UltimateError` leaves `docs` absent (32.0.0; `errorDocsUrl(code)` is for framework
// codes alone). A declaration that has a page to point at sets `docs:` itself.

import { defineError } from '@ultimat3/core/page';

export const OrgNotFound = defineError<string>({
  code: 'X_ORG_NOT_FOUND',
  title: 'no such organisation',
  status: 404,
  cause: (orgId) => `organisation ${JSON.stringify(orgId)} does not exist`,
  fix:
    'sign out and back in so the session carries a live org; ' +
    'in a test, take the org from seed("dev") in scripts/test-setup.ts',
});

export const AvatarKeyOutsideOrg = defineError<string>({
  code: 'X_AVATAR_KEY_OUTSIDE_ORG',
  title: 'the avatar key is not inside the org the job runs for',
  status: 422,
  cause: (key) =>
    `warmAvatar was queued with ${JSON.stringify(key)}, which is not under the org its input names, so it would decode another tenant's upload`,
  fix: 'enqueue warmAvatar with the key grantUpload answered for that org: warmAvatar.enqueue({ orgId, key: grant.key })',
});
