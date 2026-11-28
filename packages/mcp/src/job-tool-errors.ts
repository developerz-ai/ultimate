// `jobTool()`'s one load refusal, `X_MCP_JOB_TOOL_INVALID`: something it was handed cannot be the
// durable, reportable long tool it promises — not a job handle, an `inlineMs` past what a client
// waits, a `jobInput` with no `resultInput`, or a jobs driver that cannot say how a job is doing.

import { UltimateError } from '@ultimat3/core';

const DEFAULT_FIX =
  "jobTool({ job: reindexJob, policy: 'catalog:admin', description, result: reindexStatus, inlineMs: 5_000 })   # job() handle, inlineMs 0..25000, postgres or memory jobs driver";

export class McpJobToolInvalidError extends UltimateError {
  /** `fix`: the edit when the reason names a different one than the default declaration does. */
  constructor(input: { readonly reason: string; readonly fix?: string }) {
    super({
      code: 'X_MCP_JOB_TOOL_INVALID',
      cause: `jobTool() ${input.reason}`,
      fix: input.fix ?? DEFAULT_FIX,
    });
  }
}
