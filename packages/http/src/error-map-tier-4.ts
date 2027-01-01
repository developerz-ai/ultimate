// One slice of the status table `error-map.ts` composes: tier 4 — `render`, `pwa`, `mcp`, `ai`, `manifest`, `mail`, `ui`, `notify`.
// A row here is a code owned by a tier-4 package; `bun run new-error-code` appends to the slice its
// `--package` belongs to, so no one file grows with every code the framework adds.

export const TIER_4_ERROR_STATUS = {
  // @ultimat3/notify — five 500s and one 502, and the split is who failed.
  //
  // The five are the app's own declaration: a notifier with no channels, one channel named twice,
  // a digest window on a bulk channel, a store nothing installed, and a fan-out past the per-run
  // ceiling. Every `fix:` on those five names a code edit or a boot call, so nothing a caller
  // sends changes any of them — `X_NOTIFY_FANOUT_TOO_WIDE` is the only one a request can even
  // INFLUENCE (an action that notifies a whole org), and the repair is still `bulkChannel()` or a
  // paged `backfill()`, never the request.
  X_NOTIFY_CHANNELS_EMPTY: 500,
  X_NOTIFY_CHANNEL_DUPLICATE: 500,
  X_NOTIFY_FANOUT_TOO_WIDE: 500,
  X_NOTIFY_STORE_MISSING: 500,
  X_NOTIFY_DIGEST_UNSUPPORTED: 500,
  // 502, and it is the one row on this table that answers for somebody else's server. This code
  // WRAPS a provider rejection — `NotifyDeliveryFailedError` takes the caught value and renders it
  // — so the thing that failed is the channel's upstream, not this process. It is thrown inside a
  // job step today (`x jobs show <notifier> --json` is its own `fix:`), so nothing reaches a
  // request and the number is unobservable either way; the row is chosen for the day that stops
  // being true, and the asymmetry decides it. A wrong 502 costs nothing. A wrong 500 pages the
  // on-call for an email provider's outage, because `stages.ts` reports every `status >= 500` to
  // the error monitor — which is the failure this whole table exists to stop.
  X_NOTIFY_DELIVERY_FAILED: 502,
  // @ultimat3/ui — a form control whose `name` is not a usable field path. The owning slice argued
  // for NO ROW, on the grounds that this is a render-time developer error that can never reach
  // HTTP, and the argument is right about the code and wrong about the table.
  //
  // `scripts/error-map-backlog.ts` is the only "no row" this table has, and its own header says
  // what an entry there means: "NOT a claim that the code can never cross HTTP … a claim that
  // nobody has decided yet", with the ratchet promising only that the undecided set never grows.
  // This code HAS been decided, so a pin would record the opposite of what is known and grow the
  // one list that may not grow.
  //
  // So it takes the answer every other decided-and-unreachable code takes — `X_CORS_CONFIG_INVALID`,
  // `X_ACTION_JOB_UNBRIDGED`, `X_RATE_LIMIT_NOT_SHARED`. The row is NOT a claim that it reaches a
  // request. A code with no row already answers 500 (`DEFAULT_STATUS`); the row changes nothing at
  // runtime and makes that answer a reviewed one instead of an accident, which is the whole reason
  // this table is closed.
  X_UI_FORM_PATH_INVALID: 500,
  // @ultimat3/ui — `defineTheme()` refused a brand palette whose RESOLVED channels put a pairing
  // below WCAG 2.2 AA. Declaration-time in the ordinary case, and it takes a row rather than a
  // backlog entry for the one case that is not: an app that renders a per-tenant brand stylesheet
  // during a request throws this ON that request. The author's fault and never the caller's, so
  // 500 is the honest class, and a DECLARED 500 rather than an unclassified one — `toProblem`
  // blanks the cause of an unclassified failure outside dev, which would hide the one thing that
  // makes this error actionable: the role and the measured ratio.
  X_UI_CONTRAST_INSUFFICIENT: 500,
  // @ultimat3/ui — `<QrCode>` was handed a value past the encoder's version-10 ceiling. The value
  // is the app's own (a short URL it minted), never the caller's, so 500 is the honest class —
  // and a declared 500 for the contrast code's reason: `toProblem` blanks an unclassified
  // failure's cause outside dev, and the cause is where the byte count and the ceiling are.
  X_UI_QR_CAPACITY: 500,
  // @ultimat3/render — an island handed props it cannot carry: an undeclared key, a value that is
  // not JSON, or a bag over `ISLAND_PROPS_MAX_BYTES`. The author's fault and never the caller's,
  // so 500 is the honest class — and it HAS to be a declared 500. Without a row the code was an
  // unclassified failure, and `toProblem` blanks the cause of one of those outside dev
  // (`isUnclassifiedFailure`): a 34-row catalog over the cap took a page down with a problem
  // document that said "the details are in this process's logs" about an error whose whole
  // value is the sentence naming the prop and its bytes. Measured on one adopter's app, 2026-09-05.
  X_ISLAND_PROPS_INVALID: 500,
  // A loader answered `withStatus` with a 3xx, or a status outside 200–599. Raised INSIDE the
  // request that ran the loader, so it needs a row for the same reason the line above does: an
  // unclassified 500 blanks the sentence naming the status and the `redirect()` to use instead.
  X_ROUTE_STATUS_INVALID: 500,
  // `asset('assets/…')` named a file that is not on disk. The static build refuses it, but an `ssr`
  // page calls `asset()` INSIDE the request it renders, so it reaches a caller there — a deploy
  // defect, never the visitor's, hence 500, declared so the cause naming the missing file survives.
  X_ASSET_MISSING: 500,
  // @ultimat3/mail
  // The deployment configured no transport. It reaches a caller only through an inline
  // `send(…, { sync: true })` inside a request; the queued path dead-letters instead. A server-side
  // configuration fault either way, so 500 and never a 4xx — nothing the caller sent is wrong, and
  // this is exactly the condition somebody should be paged for.
  X_MAIL_CREDENTIAL_MISSING: 500,
  // @ultimat3/mcp — the one MCP code that is answered on a REQUEST rather than inside a JSON-RPC
  // envelope, which is what the rest of that package's backlog group says about the others: the
  // transport refused before dispatch, so there is no call to answer. 429 because
  // `mcpHttpRoute` already builds that response by hand (`transport-http.ts`'s `throttled`), with
  // `retry-after` beside it. The row is what keeps the two surfaces from disagreeing the day the
  // MCP host is mounted inside this pipeline — a code that renders 429 on one and 500 on the other
  // is exactly the split this table exists to prevent.
  X_MCP_RATE_LIMITED: 429,
  // The second MCP code answered on a request before dispatch, and 413 for the same reason the row
  // above is 429: `transport-http.ts` already answers it with that status by hand.
  X_MCP_BODY_TOO_LARGE: 413,
  // @ultimat3/ai — a vector store was read with no tenant bound inside an org request
  X_VECTOR_UNSCOPED: 500,
  // @ultimat3/ai — an image or document block the role, model or wire format cannot take
  X_AI_CONTENT_UNSUPPORTED: 422,
  // @ultimat3/mcp — a gated MCP tool call waits for a person to approve it
  X_MCP_CONFIRMATION_PENDING: 409,
  // @ultimat3/mcp — an MCP confirmation expired before it was used or decided
  X_MCP_CONFIRMATION_EXPIRED: 410,
  // @ultimat3/mcp — a person rejected this MCP tool call
  X_MCP_CONFIRMATION_REJECTED: 403,
  // @ultimat3/mcp — an MCP confirmation was already decided
  X_MCP_CONFIRMATION_DECIDED: 409,
  // @ultimat3/mcp — no MCP confirmation has that id
  X_MCP_CONFIRMATION_UNKNOWN: 404,
  // @ultimat3/mcp — identical concurrent MCP calls kept racing one confirmation
  X_MCP_CONFIRMATION_CONTESTED: 503,
  // @ultimat3/mail — a delivery notification is not signed by its provider
  X_MAIL_EVENT_UNVERIFIED: 401,
  // @ultimat3/mail — a delivery notification is not a shape this receiver reads
  X_MAIL_EVENT_INVALID: 400,
  // @ultimat3/mail — an SNS endpoint the receiver needed did not answer
  X_MAIL_EVENT_PROVIDER_UNREACHABLE: 503,
  // @ultimat3/mcp — an MCP confirmation approval did not carry the arguments the agent sent
  X_MCP_CONFIRMATION_ARGUMENTS_MISMATCH: 409,
  // @ultimat3/ai — a model call named no model
  X_AI_MODEL_UNRESOLVED: 500,
  // @ultimat3/pwa — push is not configured in this process. A declaration fault (the fix is an
  // `app.config.ts` edit) registered `terminal`, the class `X_MAIL_CREDENTIAL_MISSING` is: 500,
  // never a 503 that tells every client and proxy a retry could install a runtime.
  X_PWA_PUSH_UNCONFIGURED: 500,
  // @ultimat3/pwa — the push subscription is not one a browser produced
  X_PWA_PUSH_SUBSCRIPTION_INVALID: 422,
  // @ultimat3/pwa — the three send-time faults. Raised by `pushToActor`, normally inside the job
  // a notifier runs; but `webPush()` is an app's to call, and a handler that sends inline puts them
  // on a request. The push service is this server's upstream: unreachable or 429/5xx is a
  // transient upstream fault (503, retryable — the code is), a refusal is a bad gateway answer
  // that no retry changes (502), and a message over the record is the app's own payload (500).
  X_PWA_PUSH_FAILED: 503,
  X_PWA_PUSH_REJECTED: 502,
  X_PWA_PUSH_PAYLOAD_TOO_LARGE: 500,
  // @ultimat3/pwa — the push endpoint is not on a push service this app sends to
  X_PWA_PUSH_HOST_UNLISTED: 422,
  // @ultimat3/ai — an agent repeated one tool call with one result and was stopped
  X_AGENT_TOOL_LOOP: 500,
  // @ultimat3/ai — an agent ran past its declared deadline and was stopped
  X_AGENT_DEADLINE: 504,
  // @ultimat3/ai — the upstream model answered, and a tool call in the answer is not JSON: a bad
  // gateway answer no retry of the same response changes
  X_LLM_TOOL_ARGUMENTS_INVALID: 502,
  // @ultimat3/ai — a continuation's transcript handle did not pass its screen: the caller's data
  X_AGENT_TRANSCRIPT_INVALID: 422,
  // @ultimat3/ai — the upstream ended a turn with a reason nobody knows and an incomplete answer
  X_AI_PROVIDER_UNEXPECTED: 502,
  // @ultimat3/mcp — no tool, resource or action of that name for this caller: absent and hidden alike.
  // Unclassified it was a 500, so a remote caller read "the server failed" in place of its cause.
  X_MCP_TOOL_UNKNOWN: 404,
  // @ultimat3/mcp — a meta-split action was called through the wrong dispatcher
  X_MCP_WRONG_TOOL: 400,
  // @ultimat3/mcp — a delete_resource commit did not carry confirmed_by_user: true
  X_MCP_USER_CONFIRMATION_REQUIRED: 428,
  // @ultimat3/ai — an agent run offered a tool its declaration does not list
  X_AGENT_TOOL_UNDECLARED: 500,
  // @ultimat3/ai — an agent's next request would not fit its model's context window
  X_AGENT_CONTEXT_EXHAUSTED: 500,
  // @ultimat3/notify — another attempt holds this delivery
  X_NOTIFY_DELIVERY_HELD: 409,
  // @ultimat3/mcp — the request names an MCP protocol version this server does not serve
  X_MCP_PROTOCOL_UNSUPPORTED: 400,
  // @ultimat3/mcp — an MCP request header is absent or disagrees with the body
  X_MCP_HEADER_MISMATCH: 400,
  // @ultimat3/mcp — an MCP request came from a browser page on another origin
  X_MCP_ORIGIN_REFUSED: 403,
  // @ultimat3/mcp — an MCP request named a Host that is not this machine
  X_MCP_HOST_REFUSED: 421,
  // @ultimat3/ai — a provider refused a request as longer than the model context window
  X_AI_CONTEXT_OVERFLOW: 500,
  // @ultimat3/mcp — a remote MCP server failed or refused the call
  X_MCP_REMOTE_REFUSED: 502,
  // @ultimat3/mcp — a remote MCP server needs authorization this app does not hold
  X_MCP_REMOTE_AUTH_REQUIRED: 502,
  // @ultimat3/scraping — the PDF request names no single page size a print engine can lay out
  X_SCRAPE_PDF_OPTIONS_INVALID: 422,
  // @ultimat3/mcp — an MCP confirmation needs more approvers before the call runs
  X_MCP_CONFIRMATION_QUORUM_PENDING: 409,
  // @ultimat3/mcp — an MCP confirmation approval carries no valid signed evidence
  X_MCP_CONFIRMATION_EVIDENCE_INVALID: 403,
  // @ultimat3/mcp — mcpConfirmations approvers resolved a quorum no approver set can meet
  X_MCP_CONFIRMATION_QUORUM_INVALID: 500,
  // @ultimat3/mcp — a per-caller MCP catalog names one tool twice
  X_MCP_CATALOG_TOOL_DUPLICATE: 500,
  // @ultimat3/mcp — a per-caller MCP catalog could not be resolved
  X_MCP_CATALOG_UNRESOLVED: 500,
  // @ultimat3/mcp — an MCP call names no tenant
  X_MCP_TENANT_REQUIRED: 400,
  // @ultimat3/mcp — the tenant of an MCP call could not be resolved
  X_MCP_TENANT_UNRESOLVED: 500,
  // @ultimat3/scraping — pdf() has no origin to render the route on
  X_SCRAPE_PDF_ORIGIN_MISSING: 500,
  // @ultimat3/scraping — a pdf() route is not a path on this app
  X_SCRAPE_PDF_ROUTE_INVALID: 500,
  // @ultimat3/scraping — the route pdf() printed answered an error status
  X_SCRAPE_PDF_ROUTE_FAILED: 502,
  // @ultimat3/scraping — the raw-CDP browser (`@ultimat3/scraping/cdp`), reached by a request
  // through pdf(): no browser on this host and one that never started are this server's 503; a
  // refused call is the upstream browser's 502, an unanswered one its 504.
  X_CDP_BROWSER_MISSING: 503,
  X_CDP_LAUNCH_FAILED: 503,
  X_CDP_CALL_FAILED: 502,
  X_CDP_TIMEOUT: 504,
  // @ultimat3/scraping — every pdf() render slot stayed busy past the queue deadline
  X_SCRAPE_PDF_BUSY: 503,
  // @ultimat3/mail — an inbound message is not MIME this parser reads
  X_MAIL_INBOUND_MALFORMED: 422,
  // @ultimat3/mail — an inbound message crosses a declared bound
  X_MAIL_INBOUND_TOO_LARGE: 413,
  // @ultimat3/mcp — a tool asked for a URL prompt no client may be shown
  X_MCP_ELICITATION_URL_INVALID: 500,
  // @ultimat3/pwa — the push endpoint is held by another person
  X_PWA_PUSH_ENDPOINT_HELD: 409,
  // @ultimat3/ai — an agent run stopped to wait for the answer of a deferred tool
  X_AGENT_PARKED: 409,
} satisfies Readonly<Record<string, number>>;
