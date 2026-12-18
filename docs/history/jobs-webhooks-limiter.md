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
- **Lent to ONE nested call at a time**, borrowed synchronously: a parallel sibling
  (`Promise.all`) is admitted as its own call — its own slot and rate stamp — or refused. A fan-out
  never runs N vendor calls under one slot.

## File-table detail moved out the same day

- `driver-memory.ts` / `claim-exhausted.ts`: a buried row's log line and `onSettled` are told
  beside the claim pass (`burialTeller`) and started only inside its debt's grace.
- `inspect.ts`: `operatorInput` is `[redacted]` whole when there is no handle, else
  `redactInput(maskSensitive(…))`.
