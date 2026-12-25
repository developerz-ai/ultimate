// `grantAvatarUpload` + `attachAvatar`, a member's own avatar — one `uploadFlow()` declaration, as
// `app/posts/actions/post-attachment.ts` is for a post's files.
//
// Neither is an MCP tool: a presigned PUT is a capability, and an agent that cannot hold the bytes
// has no use for one.

import { memberOf } from '@postly/core';
import { uploadFlow } from '@ultimat3/action';
import { AVATAR_ENTITY, AVATAR_FIELD, AVATAR_UPLOAD } from '../avatar';
import { memberSelf } from '../policy';

/**
 * `request` signs a PUT under the ACTOR's org's `pending/`; `confirm` moves it onto the member once
 * it is measured, sniffed and scanned (`apps/web/runtime.ts`'s `uploadScanner`). A held upload is
 * `X_STORAGE_QUARANTINED` until the scanner clears it: send the same key again. The browser half is
 * `uploadFile({ file, grant: client.grantAvatarUpload })`.
 */
export const { request: grantAvatarUpload, confirm: attachAvatar } = uploadFlow({
  name: AVATAR_FIELD,
  // The acting member, whatever `id` the call named: an avatar is only ever one's own.
  target: ({ ctx }) => ({ entity: AVATAR_ENTITY, id: memberOf(ctx.actor)?.memberId ?? '' }),
  ...AVATAR_UPLOAD,
  policy: memberSelf,
  attached: ({ ctx }) => ctx.orgs.avatarAttached(),
});
