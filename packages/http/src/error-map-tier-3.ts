// One slice of the status table `error-map.ts` composes: tier 3 — `action`, `query`, `jobs`, `realtime`.
// A row here is a code owned by a tier-3 package; `bun run new-error-code` appends to the slice its
// `--package` belongs to, so no one file grows with every code the framework adds.

export const TIER_3_ERROR_STATUS = {
  // @ultimat3/action — the code every primitive throws when the CALLER's input fails the schema
  // the primitive declared. 400 because that is what the published OpenAPI operation promises for
  // it, and because a missing row made a typo'd uuid a 500: the caller was told the server broke,
  // and the `error-map` stage reported the caller's mistake to the on-call monitor.
  X_INPUT_INVALID: 400,
  // The one way a SERVER answers this code: a POST to the path an action has under a path style
  // this app does not serve (`hooks.explainMiss`). 404 because it is still a miss — nothing is
  // routed there and nothing ran, so the status a proxy or a monitor counts is the one the plain
  // `X_ROUTE_NOT_FOUND` had; the code and the `fix:` are what changed. Every other raise of it is
  // client-side or a contract test, and never reaches this table.
  X_CONTRACT_DRIFT: 404,
  // A retried `Idempotency-Key` naming a different payload, or one still in flight. 409 because
  // that is what the action's own OpenAPI operation publishes for it — the runtime answered 500
  // while the document promised 409, and a client written against the spec read the framework
  // working exactly as designed as an outage.
  X_IDEMPOTENCY_CONFLICT: 409,
  // A blank or over-long `Idempotency-Key` HEADER, refused before the handler runs. 400 and not
  // the 422 a body gets: what failed is a parameter the OpenAPI operation publishes a `maxLength`
  // for, which is the same thing `X_INPUT_INVALID` is 400 for.
  X_IDEMPOTENCY_KEY_INVALID: 400,
  // 500, and deliberately not the 409 above. `IdempotencyReplayedFailureError` re-throws the FIRST
  // attempt's own code whenever the store recorded one, so this literal code is reached only when
  // that attempt failed carrying no code at all: an unclassified throw whose commit state nobody
  // knows. That is the server's to explain, and it is worth reporting.
  X_IDEMPOTENCY_REPLAYED_FAILURE: 500,
  // Same shape as the line above and 500 for the same reason: the store holds a record this
  // build cannot turn into a result. Deliberately NOT 503 — a rolling deploy is the usual
  // cause, so a retry may well reach a newer pod and succeed, but this code carries no
  // `retry-after` and the two 503s above are the only ones that do. Telling a caller to come
  // back without saying when is the load-shedding mistake, one layer up.
  X_IDEMPOTENCY_STATUS_UNKNOWN: 500,
  // @ultimat3/jobs — the ONE jobs code with a row here, and the reason the rest are pinned in
  // `scripts/error-map-backlog.ts` does not cover it. That pin says "a job runs with no socket
  // attached; `ROLE=worker` opens no HTTP port at all" — true of `X_JOB_TIMEOUT` and every other
  // worker-runtime code, and NOT true of a decode failure: `toJobRecord` runs wherever a row is
  // READ, which includes the admin dashboard's job panel and `x jobs show` served over HTTP.
  // 500, and it should page: a queue holding rows this build cannot read is an operator's
  // problem, and nothing the caller sent is wrong.
  X_JOB_ROW_STATUS_UNKNOWN: 500,
  // A requeue of a job that is still live — the admin panel's retry, `x jobs retry` over HTTP. The
  // job's STATE is wrong, not the server: 409, like `X_STORAGE_QUARANTINED`.
  X_JOB_NOT_REQUEUEABLE: 409,
  // Thrown by `job()` at declaration, while modules load; no request is answered with it. The row
  // exists for `X_ACTION_JOB_UNBRIDGED`'s reason: the table is closed, and it is a 500 anyway.
  X_JOB_DECLARATION_INVALID: 500,
  // Thrown by `registerJobs()` while the app's modules load, so no request is ever answered with
  // it either — the row exists for the reason `X_CORS_CONFIG_INVALID`'s does: this table is the
  // closed one, and a code with no row is a 500 anyway.
  X_ACTION_JOB_UNBRIDGED: 500,
  // Every `X_WEBHOOK_*` below is OUTBOUND and is thrown inside a worker: `ROLE=worker` opens no
  // HTTP port, so none of them ever answers a request. The rows exist for the reason
  // `X_ACTION_JOB_UNBRIDGED`'s does — this table is the closed one, and a code with no row is a
  // 500 anyway. The INBOUND pair (`X_WEBHOOK_SIGNATURE_*`, 401) is @ultimat3/http's and sits with
  // the rest of this package's codes above; these are the ones a delivery ends on.
  X_WEBHOOK_ENDPOINT_UNKNOWN: 500,
  X_WEBHOOK_ENDPOINT_INVALID: 500,
  X_WEBHOOK_ENDPOINT_DISABLED: 500,
  X_WEBHOOK_EVENT_UNKNOWN: 500,
  X_WEBHOOK_EVENT_INVALID: 500,
  X_WEBHOOK_DELIVERY_FAILED: 500,
  X_WEBHOOK_DELIVERY_THROTTLED: 500,
  X_WEBHOOK_DELIVERY_REJECTED: 500,
  // Same class again: an export pass runs in a worker, and both codes refuse the DECLARATION —
  // a `row()` that answers columns nobody declared, and a page too big to hold. Neither is
  // anything a caller sent.
  X_EXPORT_ROW_INVALID: 500,
  X_EXPORT_PART_TOO_LARGE: 500,
  // @ultimat3/query — the read declares no id, so no cursor can name a position in it. The one
  // paging failure that is NOT the caller's: the fix is an edit to the read's own select, nothing
  // the client sends changes the answer, and the report to the on-call monitor is the point.
  X_QUERY_NOT_PAGEABLE: 500,
  // A read filtering or sorting on a column its loader never selected: the fix is the loader's
  // `select`, nothing the caller sends changes it — the same server-side decision as the row above.
  X_QUERY_COLUMN_UNSELECTED: 500,
  // @ultimat3/jobs — the job is running and cannot be removed
  X_JOB_NOT_REMOVABLE: 409,
  // @ultimat3/jobs — the job is not waiting on its run time
  X_JOB_NOT_PROMOTABLE: 409,
  // @ultimat3/jobs — a job list page was asked for outside its bounds
  X_JOB_PAGE_INVALID: 400,
  // @ultimat3/action — a mutator is declared without idempotent: true
  X_MUTATOR_NOT_IDEMPOTENT: 500,
  // @ultimat3/action — an idempotent action's reservation was taken over before its transaction could settle it
  X_IDEMPOTENCY_RESERVATION_LOST: 409,
  // @ultimat3/jobs — the queue holds no job with this id
  X_JOB_NOT_FOUND: 404,
  // @ultimat3/jobs — an enqueue whose payload names an org the caller is not acting for. Raised in
  // the handler that enqueued, so it reaches the socket; 403 like `X_TENANCY_ACTOR_MISMATCH`: the
  // caller asked for work in another tenant. The worker's run-time refusal never answers a request.
  X_JOB_TENANT_MISMATCH: 403,
  // @ultimat3/realtime — one principal holds too many sockets on this node
  X_SOCKET_LIMIT: 429,
  // @ultimat3/action — an idempotent replay would return a field redacted at rest
  X_IDEMPOTENT_REPLAY_REDACTED: 409,
  // @ultimat3/query — a query declares audit: true and no audit sink is installed
  X_QUERY_AUDIT_SINK_MISSING: 500,
  // @ultimat3/query — an audited read was refused because the audit sink rejected its record
  X_QUERY_AUDIT_SINK_FAILED: 503,
  // @ultimat3/query — rows were asked of a query that answers a file
  X_QUERY_DOWNLOAD_ONLY: 400,
  // @ultimat3/query — a download URL carries a token this app did not mint for it
  X_QUERY_DOWNLOAD_TOKEN_INVALID: 403,
  // @ultimat3/query — a download URL is past its expiry
  X_QUERY_DOWNLOAD_TOKEN_EXPIRED: 410,
  // @ultimat3/action — an idempotent action's answer cannot be stored as JSON, so no retry could replay it
  X_IDEMPOTENCY_OUTPUT_UNSERIALIZABLE: 500,
  // @ultimat3/action — a keyed run passed its hard ceiling
  X_IDEMPOTENCY_RUN_CEILING: 504,
  // @ultimat3/jobs — an inbound webhook could not be queued, so it was not acknowledged
  X_WEBHOOK_RECEIVER_UNAVAILABLE: 503,
  // @ultimat3/jobs — the event id a webhook receiver verified is not one it can key a job by
  X_WEBHOOK_EVENT_ID_INVALID: 422,
  // @ultimat3/query — a query's pinned http.path is not a valid path template
  X_QUERY_HTTP_PATH_INVALID: 500,
  // @ultimat3/realtime — no socket is open for the device a request addressed
  X_DEVICE_OFFLINE: 503,
  // @ultimat3/realtime — a device did not answer a request before its deadline
  X_DEVICE_REQUEST_TIMEOUT: 504,
  // @ultimat3/realtime — a device socket frame is over the framework frame limit
  X_DEVICE_FRAME_TOO_LARGE: 413,
  // @ultimat3/action — an action's usage meter is spent for this period
  X_METER_EXCEEDED: 429,
  // @ultimat3/action — an action's meter cannot be counted against
  X_METER_INVALID: 500,
  // @ultimat3/realtime — a channel's catch-up read decides with another policy
  X_CHANNEL_CATCHUP_POLICY_MISMATCH: 500,
  X_PRESENCE_TTL_EXCEEDED: 500,
  // @ultimat3/jobs — withLock could not take the lock within its wait bound
  X_LOCK_NOT_ACQUIRED: 409,
  // @ultimat3/jobs — a lock withLock held expired before its work finished
  X_LOCK_LOST: 409,
  // @ultimat3/jobs — withLock found no lease store to hold the lock in
  X_LOCK_STORE_MISSING: 500,
  // @ultimat3/jobs — a ledger posting does not sum to zero in every currency
  X_LEDGER_UNBALANCED: 422,
  // @ultimat3/jobs — a ledger entry is not a whole-minor Money amount on a named account
  X_LEDGER_ENTRY_INVALID: 422,
  // @ultimat3/jobs — a ledger posting key is already stored with other entries
  X_LEDGER_POSTING_CONFLICT: 409,
  // @ultimat3/query — a scoped policy guards a read whose source cannot take its predicate
  X_QUERY_SCOPE_UNCOMPOSABLE: 500,
  // @ultimat3/query — a live query is ordered by a text column the matcher cannot order as Postgres does
  X_LIVE_ORDER_COLLATION: 500,
  // @ultimat3/jobs — an enqueue past the job's declared maxPending backlog was refused
  X_JOB_BACKLOG_FULL: 429,
  // @ultimat3/jobs — the jobs driver has no operator surface
  X_JOB_INTROSPECTION_UNSUPPORTED: 501,
  // @ultimat3/query — a live query declares no limit, so its window is the whole table
  X_QUERY_LIVE_UNBOUNDED: 500,
  // @ultimat3/action — a queued offline write was replayed under a session that did not queue it
  X_REPLAY_PRINCIPAL_MISMATCH: 409,
  // @ultimat3/action — a native download answered a file the framework will not send
  X_ACTION_DOWNLOAD_INVALID: 500,
} satisfies Readonly<Record<string, number>>;
