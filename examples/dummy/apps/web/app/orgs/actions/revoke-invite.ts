// `revokeInvite`, the orgs slice's action — one primitive per file, the layout `x g` writes.
//
// Withdraws an invite, or removes the member who accepted it: the link dies, the seat is free, and
// every session of theirs ends. Asked twice, the second finds nothing left to do.
//
// `t` comes from @ultimat3/action, not @ultimat3/schema: an action file imports one package.

import { tag } from '@postly/db';
import { memberId } from '@postly/domain';
import { action, t } from '@ultimat3/action';
import { OrgNotFound, SeatKept } from '../errors';
import { INVITES_PATH } from '../invite-link';
import { orgInvite } from '../policy';

export const revokeInvite = action({
  input: t.object({ orgId: t.uuid, memberId: t.uuid }),
  output: t.object({ memberId: t.uuid, memberRemoved: t.boolean }),
  policy: orgInvite,
  errors: [OrgNotFound.code, SeatKept.code],
  cache: { invalidates: [tag.member, tag.org] },
  // Ends a person's access: a browser's to ask for, never an agent's.
  mcp: { expose: false },
  native: { success: () => INVITES_PATH, refusal: () => INVITES_PATH },
  async handle({ input, ctx }) {
    const { member, memberRemoved } = await ctx.orgs.leave(memberId(input.memberId));
    return { memberId: member.id, memberRemoved };
  },
});
