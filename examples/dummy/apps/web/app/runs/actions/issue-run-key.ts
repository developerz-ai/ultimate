// `issueRunKey`, the runs slice's action — one primitive per file, the layout `x g` writes.
//
// The runs feature's commands. Declarations only — every body delegates to `ctx.runs`, so the
// same code runs whether the caller is the console, a machine holding a run key or an MCP agent.
//
// `t` comes from @ultimat3/action, not @ultimat3/schema: an action file imports one package.

import { action, t } from '@ultimat3/action';
import { RunKeyIssued } from '../entity';
import { canRunKey } from '../policy';

export const issueRunKey = action({
  input: t.object({ orgId: t.uuid }),
  output: RunKeyIssued,
  policy: canRunKey,
  // No `mcp`: the answer is a credential, shown once, and a tool result is kept in a transcript.
  // Minting a credential is the attempt a security review asks after: every one, refused or not,
  // reaches the sink `apps/web/runtime.ts` names (the input, never the key). Postly's audited
  // primitive, and one `x exercise` reaches, so the pass honouring that sink is proved every gate.
  audit: true,
  async handle({ input, ctx }) {
    return ctx.runs.issueKey(input.orgId);
  },
});
