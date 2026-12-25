// `revokeRunKey`, the runs slice's action — one primitive per file, the layout `x g` writes.
//
// The runs feature's commands. Declarations only — every body delegates to `ctx.runs`, so the
// same code runs whether the caller is the console, a machine holding a run key or an MCP agent.
//
// `t` comes from @ultimat3/action, not @ultimat3/schema: an action file imports one package.

import { action, t } from '@ultimat3/action';
import { canRunKeyRevoke } from '../policy';

export const revokeRunKey = action({
  input: t.object({ orgId: t.uuid, keyId: t.string.min(1) }),
  output: t.object({ revoked: t.boolean }),
  policy: canRunKeyRevoke,
  row: ({ input, ctx }) => ctx.runs.keyOwner(input.keyId),
  async handle({ input, ctx }) {
    return { revoked: await ctx.runs.revokeKey(input.keyId) };
  },
});
