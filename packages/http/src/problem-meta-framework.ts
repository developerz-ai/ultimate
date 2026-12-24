// The FRAMEWORK's half of `problem-meta.ts`: per framework code, the `meta` keys its problem
// document carries. A framework code's `meta` is operator-only by default (`problem-meta.ts`'s
// header names what lives there), and `registerProblemMeta` refuses every framework code — so
// without this table a refusal whose meta IS the caller's instruction never reached the caller.
//
// One reviewed table, never a per-class or per-instance option: an option on the error would let
// any throw site publish any key, and the rule is that a key crosses only where a reviewer wrote
// it here. `problem-meta-framework.test.ts` holds every row to the rules: a framework code, a 4xx,
// a key an app's own declaration could carry, and no secret-shaped name.

/**
 * Code → the `meta` keys its document carries. A `Map`, read by own key (`APP_ERROR_STATUS`'s
 * reason). A new row names the key's producer, so a rename there fails that package's test.
 */
export const FRAMEWORK_PROBLEM_META: ReadonlyMap<string, readonly string[]> = new Map([
  // `@ultimat3/action`'s `MeterExceededError`: which allowance, its size, and when it resets — so a
  // client can say "100 drafts a day, again at midnight UTC" without parsing `cause`. NOT
  // `retryAfterSeconds` (already the `Retry-After` header) and not the counter's subject, which
  // names a tenant (`meter-problem.test.ts` pins the producer's keys).
  ['X_METER_EXCEEDED', Object.freeze(['meter', 'limit', 'resetsAt'])],
  // `@ultimat3/action`'s `IdempotencyConflictError`: `in-flight` clears by itself, and
  // `payload-mismatch` never does, so a client that sends a write again must stop at the second. The
  // code and the status are one for both (`idempotency-lease.test.ts` reads it off the wire).
  ['X_IDEMPOTENCY_CONFLICT', Object.freeze(['reason'])],
  // `@ultimat3/mcp`'s two refusals whose whole job is to tell the caller what to send next
  // (`meta-errors.ts`): the call to retry, echoed back. Every value is the caller's OWN input
  // (the address it named, the tool it called, the tool to use, and the call it sent) and
  // `retry_with` is screened at its producer by field name, shape, depth and size, so a field the
  // framework redacts by name never rides it (`meta-errors.ts` says exactly what that does and does
  // not guarantee; `confirmation-meta.test.ts` pins it). Withheld before this row, the call reached the caller
  // only as prose in `callerFix`, on the MCP wire and on an HTTP door that re-raises the refusal.
  ['X_MCP_USER_CONFIRMATION_REQUIRED', Object.freeze(['resource', 'action', 'retry_with'])],
  ['X_MCP_WRONG_TOOL', Object.freeze(['resource', 'action', 'called', 'use_tool'])],
]);
