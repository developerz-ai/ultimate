// `sendInvite`, the orgs slice's job — one primitive per file, the layout `x g` writes.
//
// `t` comes from @ultimat3/jobs, not @ultimat3/schema: a job file imports one package.

import { memberId as toMemberId, orgId as toOrgId } from '@postly/domain';
import { job, t } from '@ultimat3/jobs';
import { mailInvite } from '../invite-token';

export const sendInvite = job({
  /**
   * `orgId` rides beside the member id because `members` is tenant-scoped and the org is not
   * recoverable from a member id without already being inside the tenant. It is also the org the
   * read NAMES: a served worker's actor is nobody, and carries the org this declaration put there
   * and no more. `inviteMember` takes it off the row it just wrote.
   */
  input: t.object({ memberId: t.uuid, orgId: t.uuid }),
  /** The member id alone: it is a uuid primary key, so the org would narrow nothing. */
  idempotencyKey: ({ memberId }) => `invite:${memberId}`,
  tenant: ({ orgId }) => orgId,
  retry: { attempts: 3, backoff: 'exponential' },
  queue: 'mail',
  async run({ input, step, ctx }) {
    const orgId = toOrgId(input.orgId);
    const invited = await step.run('load-invite', () =>
      ctx.orgs.openInvite(orgId, toMemberId(input.memberId)),
    );
    // Withdrawn, or accepted from an earlier link, before this ran: there is nothing to mail.
    if (invited === null) return;
    const org = await step.run('load-org', () => ctx.orgs.byId(orgId));
    // The token is minted inside the step that mails it: a retried send mints a fresh one, which
    // replaces the first, so the link in the inbox is always the live one.
    await step.run('send', async () => {
      await mailInvite(invited, org.name);
    });
  },
});
