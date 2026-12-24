// `runConnections`, the runs slice's query — one primitive per file, the layout `x g` writes.
//
// `t` comes from @ultimat3/query, not @ultimat3/schema: a query file imports one package.

import { from, query, t } from '@ultimat3/query';
import { CONNECTION_PAGE, type ConnectionView } from '../entity';
import { canRunRead } from '../policy';
import * as repo from '../repo';

/** The connections the console can start a run on. Not live: a refetch after a write is enough. */
export const runConnections = query({
  input: t.object({ orgId: t.uuid }),
  policy: canRunRead,
  sql: ({ orgId }) =>
    from<ConnectionView & { readonly orgId: string }>('connections', async () =>
      (await repo.listConnections(CONNECTION_PAGE)).map((row) => ({
        id: row.id,
        orgId: row.orgId,
        label: row.label,
        createdAt: row.createdAt,
      })),
    )
      .where({ orgId })
      .orderBy('createdAt', 'desc')
      .orderBy('id')
      .limit(CONNECTION_PAGE),
});
