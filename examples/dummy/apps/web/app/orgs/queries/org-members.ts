// `orgMembers`, the orgs slice's query — one primitive per file, the layout `x g` writes.
//
// `t` comes from @ultimat3/query, not @ultimat3/schema: a query file imports one package.

import { orgId as toOrgId } from '@postly/domain';
import { from, query, t } from '@ultimat3/query';
import type { RosterEntry } from '../entity';
import { orgInvite } from '../policy';
import { roster } from '../repo-seats';

/** More seats than any plan sells (`PLAN_CATALOG`), so the listing is the whole roster. */
export const ROSTER_MAX = 500;

/** Who fills a seat, joined or invited: the page an admin invites and removes from. */
export const orgMembers = query({
  input: t.object({ orgId: t.uuid }),
  policy: orgInvite,
  sql: ({ orgId }) =>
    from<RosterEntry>('members', async () =>
      (await roster(toOrgId(orgId), ROSTER_MAX)).map((row) => ({
        id: row.id,
        orgId: row.orgId,
        name: row.name,
        email: row.email,
        role: row.role,
        joined: row.userId !== null,
      })),
    )
      .where({ orgId })
      .orderBy('id')
      .limit(ROSTER_MAX),
});
