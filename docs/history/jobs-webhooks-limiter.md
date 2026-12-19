# @ultimat3/jobs — the webhook ledger and nested limiter rules

Written 2026-12-18 (plan 101, sweep 1, round 3) out of `packages/jobs/CLAUDE.md`, to keep that file
under its 24 KB ceiling. Each is still a rule: a change that breaks one is a defect.

## The webhook delivery ledger

- **An endpoint is `(tenant, endpointId)`** — the tenant the job queue scopes its row by
  (`handle.tenantFor(input)`, `''` for `tenant: 'none'`, as the queue's `coalesce(tenant_id, '')`).
  Two orgs may number endpoints alike; one org's dead receiver must never disable another's.
  `WebhookAttempt.tenant` carries it to `record`, `WebhookTenantScope` to `isDisabled`, and
  `WebhookDisableOptions.tenant` to `disable`. `postgresWebhookLedger` keys `x_webhook_endpoints`
  on `(tenant, endpoint_id)` and stamps `x_webhook_attempts.tenant`; its `enable` takes the tenant
  as a REQUIRED scope, since a defaulted one would enable nothing, silently.
- **The mechanism's disable is conditional** (`disable(id, reason, { atLeast: disableAfter })`),
  decided in the same write as the verdict (`SQL_WEBHOOK_DISABLE_AT_LEAST`): an app's `enable`
  between the attempt's `record` and its `disable` zeroed the count, and a stale verdict must not
  undo the repair. When the ledger declines, `isDisabled` says so and the attempt throws its
  ordinary, retried delivery error — never `X_WEBHOOK_ENDPOINT_DISABLED`, which would drop the
  delivery to an endpoint that was just repaired.

## `withLimiter` inside a holder of the same limiter

- **A nested `withLimiter(L)` borrows the held admission** (`limiter-held.ts`): inside a
  `job({ limiter: L })` body or an outer `withLimiter(L)`, a second slot would refuse its own
  holder at `concurrency: 1` — `X_RATE_LIMITED`, deferred uncounted, so the run never ran nor
  dead-lettered.
- **Lent to ONE nested call at a time**, borrowed synchronously. Until 2026-12-18 a parallel
  sibling (`Promise.all`) was admitted as its own call or refused — and a refusal inside the holder
  was `X_RATE_LIMITED`, deferred uncounted, forever, re-running the first sibling's vendor call each
  time. Since then siblings queue on the held admission in call order and are never refused by
  their own holder. A fan-out still never runs N vendor calls under one slot.
- **The holder settles after its borrowers** (2026-12-19). `Promise.all` rejecting on a first
  failure used to end the holder with a sibling still queued or running: the slot went back and a
  fresh call overlapped that sibling at `concurrency: 1`. Now the admission closes to new borrows
  when the holder's body settles, and the slot is released only once every accepted borrow has.
- **A borrow that would close a wait cycle is admitted afresh** (2026-12-19). Holding A and B, one
  branch borrowing A then B and another B then A each waited on the turn the other held, forever.
  The cycle-closing borrow now takes its own admission — a second slot, or `X_RATE_LIMITED` with
  nothing run at the budget's edge — never a park.

## File-table detail moved out the same day

- `driver-memory.ts` / `claim-exhausted.ts`: a buried row's log line and `onSettled` are told
  beside the claim pass (`burialTeller`) and started only inside its debt's grace.
- `inspect.ts`: `operatorInput` is `[redacted]` whole when there is no handle, else
  `redactInput(maskSensitive(…))`.
