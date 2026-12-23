# @ultimat3/ai — history

The reasoning moved out of [`packages/ai/CLAUDE.md`](../../packages/ai/CLAUDE.md) (plan 101,
slice 17 f, `As of 2026-09-23`), verbatim and under its original headings. A record of why, never
a current fact: the rules that still hold are in that file, and where the two disagree it wins.

## @ultimat3/ai — boundary

**`jobs` was declared 2026-08, for `agentJob()`.** `packages/action/src/job-handle.ts`'s header
already named this package as the home: `isJobHandle` needs `kind === 'job'` plus membership of a
WeakMap only `job()` writes, and `action` and `jobs` are both tier 3, so the bridge has to live at
tier 4+. Downward edge, nothing new in the tier table.

**And the same NAME**: `toLlmTool` passes `action.name` through untouched, which is the export name
`@ultimat3/mcp` serves. Never derive one here. `llm()` and `agent()` return actions, so their
`.tool()` name is the verbatim export name too — it read `summarize_post` / `projecting_agent`
until 2026-08, naming a tool no catalog contained (`llm.test.ts`, `agent.test.ts`).


## Invariants

- **Every numeric option in this package is screened, and `??` is not the screen — `As of
  2026-08-26`.** `NaN` is not nullish, so a default never fires for it, and `Math.max`, `Math.min`
  and `Math.floor` all PROPAGATE it. `finiteOption`/`finiteCount` from `@ultimat3/core` are the one
  form (never a local copy — `scripts/flight-copies.ts` exists because four grew once), and
  `bun run finite-bounds` is the ratchet — it saw 21 of these sites, and the ones it CANNOT see (a
  required option with no `??`, a default parameter, a cross-field product like
  `Math.max(input.k * 4, 20)`) were the worse half. What they DID:
  `chunk({ size: NaN })` was a synchronous infinite loop past every `AbortSignal`;
  `embedBatched(…, 0)` re-issued the same empty batch to a paid endpoint forever;
  `hive({ concurrency: NaN })` ran `Array.from({ length: NaN })` workers, i.e. none, and returned
  `0 ok / 0 failed / 0 skipped` as a clean run; `RemoteEmbedder({ batchSize: NaN })` sent ONE
  request of zero inputs and answered zero vectors; `k1`, `k`, `rrfK` each turned a search into an
  empty list or an unranked one. **The worst is `maxTokens`, and it is not about the request**: it
  IS the pre-flight estimate, `BudgetLedger.assertScope` asks `want > remaining`, every comparison
  against a `NaN` is false, and `debit` then writes that `NaN` onto the ambient ledger AND the
  per-process `BudgetStore` — measured, a 5,000,000-token call passed a 1,000-token ceiling on the
  next reserve. One unscreened declaration turns every actor and org ceiling in the process off for
  the life of the process. Hence `Gateway.generate`/`stream` screen it at the one seam every model
  call passes, `registerModel` screens `maxOutput` (which reaches the same estimate through
  `Math.min`), and `llm()`/`agent()` screen theirs at DECLARATION, beside `respondToolFor` and the
  `X_AGENT_TOOL_UNEXPOSED` check, so a module-scope declaration fails the boot rather than the
  ninetieth second of a run.

- **A bound is screened under the key the DECLARATION uses, even when that costs a second check.**
  `budget.tokensPerRun` reaches `BudgetLimits` as `request`, so `limitsOf` in `llm.ts`, `agent.ts`
  and `hive.ts` screens it before the ledger's own constructor does — a `fix:` naming a key the app
  never wrote is not a fix. Same reason `retrieve()` screens its own `k` rather than letting the
  store refuse the `k * 3` it becomes, and `RemoteEmbedder` screens `maxResponseBytes` itself
  rather than letting core's reader answer `readWithinLimit was given a limit of NaN` — which is
  correct, unactionable, and only arrives after the request has been paid for.

- **`llm()` returns an `action`. It is not a ninth primitive** (root `CLAUDE.md`, 2026-08). It
  never re-implements parse, authz or invoke — `action()` owns those and `invoke` runs them.

- `src/index.ts` re-exports `t` from `@ultimat3/schema` **verbatim**, so an `llm` file imports one
  package. Never wrap, spread or re-declare it: `t` delegates to `schemaProvider()` on every
  access, and a copy would freeze the provider at import time. `index.test.ts` asserts identity.

- The model half is the only thing `llm.ts` adds: render the prompt, project `output` into the
  one tool the model may answer through, reserve the budget, consult the semantic cache.

- One repair turn, then `X_LLM_OUTPUT_INVALID`. Two schema failures is a prompt/schema
  disagreement; a third attempt only spends money.

- Semantic scopes are separate cache INSTANCES, never a filter over a shared one — cosine
  similarity has no notion of a tenant. The instance key carries the prompt hash too, which is
  what makes a version bump invalidate the cache.

- **The instance key carries `ctx.locale` too, `As of 2026-08-24`, and it sits with the prompt hash
  rather than with the scope.** A prompt taking `locale` as a var — the reference app's `summarize`
  does, and the model obeys it — differs by ONE token between languages while carrying a whole
  document, so the two rendered prompts are neighbours: measured with this package's own
  `HashEmbedder` over that template, **0.9986**, against the declaration's `threshold: 0.97`. The
  Spanish summary was a hit for an English reader, and the model was never wrong — the cache was.
  No threshold repairs it, because the same number has to keep an honest repeat above it. It is in
  the UNCONDITIONAL half of the key because a `scope` answers "who may share this answer" and a
  locale is part of what the answer IS: an app writing `scope: () => 'global'` is saying its
  callers may read one another's summaries, never that a Spanish one will do. Same rule
  `@ultimat3/render` applies to ISR.

- **The default scope is the calling ACTOR, and `scope` receives `{ input, ctx }`** (`As of
  2026-08`). It defaulted to the literal string `'global'` and took the bare `input`, so the rule
  in the bullet above was contradicted by the very default that shipped: `cache: { semantic: { ttl:
  '1h' } }` put every tenant in one store, and `lookup` is a nearest neighbour with no tenant
  predicate — proven by execution, tenant B asking a prompt within 0.92 cosine of tenant A's
  received A's completion verbatim. And with only `input` to decide from, the one thing a partition
  may never be chosen by (a value the caller sends) was the only thing it could be chosen by, while
  `vars()` on the same declaration already took the pair. The default is
  `JSON.stringify([actor.kind, actor.id, actor.orgId ?? null])` — `@ultimat3/query`'s
  `readAuthority` rule, verbatim: a declaration that says nothing gets the NARROWEST key, and
  widening is a written statement about what the answers are (`scope: () => 'global'`). **Breaking**
  in both halves. `semanticCacheFor`'s instance map is bounded as a consequence
  (`MAX_SEMANTIC_CACHE_SCOPES`, which IS core's `MAX_CACHED_FORMATTERS` — one bounded FIFO map in
  the framework, whose name is about its first caller and not its contract): one entry per actor in
  a process that never restarts is a leak where one entry per process was not.

- A per-call budget `derive`s from the ambient ledger, so it can only TIGHTEN the actor and org
  ceilings it runs inside. Widening them from a declaration would be a budget that is not one.
  **A derived ledger reports back up the chain**: every debit and every recorded cost lands on it
  AND on every ledger it was derived from, and `reserve` checks the `request` scope of each one.
  Without that link a child was a fresh counter with no parent — `llm()` derives one per call, so
  `gateway.spent()` answered zero after a hundred calls and a `request` ceiling of 5,000 was
  re-granted in full to each of them. The STORE is written once, by the ledger the call was made
  on: a child shares its parent's store and keys, so writing through both bills the actor twice.
  Reservations queue on the ROOT's turnstile for the same reason — a per-ledger queue serialises
  nothing once every call has its own ledger.

- **The root turnstile went, `As of 2026-10-02` (plan 101 slice 10).** It serialised reservations
  under ONE root ledger, and every request roots its own — `gateway.scope()` per request, and
  `llm()` / `agent()` / `hive()` each from `callLedger` — so two requests of one org each queued
  on a turnstile nobody else shared, both read the store's `spent`, both passed, both debited
  (measured: `budget: { org: 1500 }`, eight concurrent 1,000-token calls, all eight reached the
  provider). A queue cannot order requests it never sees, and a promise chain is no lock across
  processes either. The fix is debit-then-check: the in-memory scopes check and debit with no
  `await` between, and the store's go through `BudgetStore.take(key, tokens, limit)`, REQUIRED and
  atomic on the store's side — no default over `spent` + `add`, which is the race itself. In the
  same change the keys became the caller's (`budgetKeysFor(ctx.actor)`): `callLedger` had built a
  ledger with no `actorKey` / `orgKey`, so the gateway's `actor` / `org` ceilings were inert on
  every `llm()` and `agent()`, and `hive()` rooted on an empty ledger that dropped every gateway
  ceiling for its members.

- `cache.invalidates` from `docs/idea/05-caching.md` is **not** on `llm()` yet: `invalidateTags`
  fans out to `CacheTier`s, and a `SemanticCache` is not one. Storing tags nothing visits would
  read as wired and silently not be. Version bump + `ttl` is the invalidation today.

- The gateway is ambient (`configureAi`) because a declaration is evaluated at module scope,
  long before a provider exists. Absent at call time is `X_AI_GATEWAY_MISSING`, never a default
  provider — a silent fallback would spend real money on a boot mistake.

- **`BudgetStore` is where `actor` and `org` actually live, and the default is per PROCESS.**
  `createGateway({ budgetStore })` is the one install point; omitted, it is `MemoryBudgetStore`,
  so an `org` ceiling is multiplied by the replica count exactly as `jobs`' `LimitConfig` is.
  `request` is unaffected — it is one call chain and never crosses a process. `add` takes a
  **negative** `tokens` (releasing an unspent reservation is a credit), so a store that clamps at
  zero leaks the ceiling upward on every release.

- Cost is `Money` (integer minor units), rounded **up**. Never a float, never a division
  that loses a fraction.

- **`attempt` collects TRANSPORT failures only, `As of 2026-08-23`.** A caught value that is an
  `UltimateError` whose code is not `X_AI_PROVIDER_UNAVAILABLE` is rethrown verbatim, on the spot:
  those are raised locally, before the socket opens — a missing credential, a control the model does
  not accept — so the same rejection is waiting on every provider and every attempt, which is
  exactly the reason a 400 is not retried. Collecting one flattened `X_AI_KEY_MISSING` and its
  runnable `export ANTHROPIC_API_KEY=…` into "no provider could serve model X", and made
  `generate()` and `stream()` answer the SAME misconfiguration two different ways — `stream()`
  never routes through `attempt`. `AiTransportError` carries `X_AI_PROVIDER_UNAVAILABLE`, so
  "provider one 503'd, provider two timed out" still collects across candidates unchanged.
  **Breaking**: a caller catching `X_AI_PROVIDER_UNAVAILABLE` today starts seeing the real code.
  The read is `stringField(error, 'code')`, never `error.code` — the value came from an app's
  `Provider` and a property read on it is a getter call or a `Proxy` trap.

- **`Gateway.stream` routes BEFORE it reserves.** `providerFor` throws for a registered model no
  configured provider serves, and it used to run between `reserve()` and the `try` that releases —
  so the estimate was debited, landed on the `BudgetStore` under `actorKey`/`orgKey`, and nothing
  credited it back. `MemoryBudgetStore` is per process and never expires, so five refused streams
  spent an org's whole ceiling with nothing ever sent, and every later call in that process was
  `X_AI_BUDGET_EXCEEDED` forever. `settled = true` moved AFTER `await ledger.record(...)` for the
  same reason: a store that throws at `done` left the reservation both unreleased and half-recorded.

- **The gateway's two reads of a provider's throw are total.** A `Provider` is the APP's object, so
  the value it rejects with is one the framework did not build: `isRetryable` indexes it (a getter,
  or a `Proxy` trap) and fails closed if the read raises, and the failure line goes through core's
  `renderThrowable` rather than `error.message` / `String(error)` — a renderer that throws replaces
  `X_AI_PROVIDER_UNAVAILABLE` with a bare `TypeError` nothing catches by code, and it bounds a
  provider's 1MB body out of the `cause`.

- **`X_AI_PROVIDER_UNAVAILABLE` is classified `retryable`, and it is the only one, `As of
  2026-08-23`.** `AI_ERROR_RETRY`. It rendered `retry: "terminal"` in every problem document while
  the gateway three lines away was backing off and trying again. `retryable`, not `retry-after`:
  `statedDelayMs` and `@ultimat3/http`'s `retryAfterOf` read one field, `meta.retryAfterSeconds`, and
  neither wire format here parsed `Retry-After` off a 429 then — so there was no time to name. **From
  33.2.0 both do** (`As of 2026-12`): an instance whose host named the wait carries `retry-after` and
  the seconds; the code's own class stays `retryable`. The code's
  other half, "no configured provider serves this model", is an `app.config.ts` edit and carries a
  per-instance `retry: 'terminal'` from `AiProviderUnavailableError({ unserved: true })`; registering
  the code is what makes that override honoured, because core reads an instance `terminal` on an
  unregistered code as unclassified. Every other code is left UNREGISTERED rather than registered as
  terminal: `@ultimat3/jobs` dead-letters a registered `terminal` on attempt 1, which is very likely
  right for `X_LLM_REFUSED` and `X_AI_BUDGET_EXCEEDED` — a re-run is a second identical bill — and is
  a change to how every app's jobs fail, so it belongs to whoever makes it on purpose.

- **The retry SCHEDULE is core's, the retry LOOP is this package's, `As of 2026-08-23`.**
  `backoffMs` is `@ultimat3/core`'s `backoffDelay` with `baseDelayMs`/`maxDelayMs` mapped onto
  `base`/`max`, and `isRetryable`'s status half is core's `isRetryableStatus`. Two behaviour changes
  came with it and both are pinned in `gateway-backoff.test.ts`: a delay is **rounded** where it was
  floored (<=1ms), and **408, 409 and 425 are now retried** where only `429 || >= 500` was. What did
  NOT move is `retry()`, core's executor, and the reason is the direction it fails: it stops on a
  `terminal` classification and retries everything else, so an UNCLASSIFIED throw is retried. Every
  value in this loop is an app `Provider`'s — a plain object with a `status`, never an
  `UltimateError` — so adopting it would have retried a 400 three times per provider, which is the
  one thing the loop's own comment says it must not do. `RetryPolicy` and `DEFAULT_RETRY` stay
  declared here for a second reason: their field names are what an app writes.

- Every non-2xx and every in-band `error` frame becomes `AiTransportError`, which carries a real
  `status` field — that field IS the gateway's retry rule. A body parsed as a message would read
  as an empty, successful answer, which is the one outcome nothing downstream can detect.

- **The two wire formats answer the same question the same way, and `provider-parity.test.ts` is
  what makes that a build error — added 2026-08.** Four rules were held by one format and not the
  other, all of them in the RESPONSE half, and each one is a failure that reads as a success:
  - an in-band `error` object in a **200 body** is `AiTransportError` on both. `parseMessage` read
    one as an empty `end_turn` answer while `MessageStream` — the *same provider's* streamed half —
    had always refused it. `throwInBandError` is `wire.ts`'s, exported, so one status table decides
    the gateway's retry on both transports.
  - a `stopDetails` of type `refusal` **forces** `stopReason: 'refusal'`, because `llm()` and
    `agent()` branch on the reason and nothing reads the detail. `parseStopReason` answers
    `end_turn` for a spelling this build has never seen, so a refusal in a new vocabulary arrived
    as a complete answer that happened to be empty. The OpenAI-format read always forced it.
  - a tool call's `input` is **parsed, never cast**: `asToolInput`, one copy. `(b['input'] ?? {}) as
    Record<string, unknown>` put a string under that type, and `runLlmToolCall` indexes it.
  - the **credential is scrubbed** out of `AiTransportError.detail` on both. `withoutKey` was the
    OpenAI provider's alone, so a proxy echoing `x-api-key` into its 400 body put an Anthropic key
    in an error — and an error reaches a log index, a span and a problem document. Both providers
    now call `error-body.ts`'s pair; `detailOf` moved there from `provider.ts` with it (internal,
    never in `src/index.ts`).
  What is NOT parity: the two status tables (529 vs 503 for "overloaded") and the OpenAI-format
  `estimatedUsage` fallback. Those are the formats differing, and the parity suite asserts them
  *as* differences rather than flattening them.

- A stream that ends without `message_stop` throws. A truncated answer that returns `end_turn`
  is a confidently wrong answer with no signal, which the budget rule already forbids.

- **`readSse` caps the unterminated buffer** (`MAX_FRAME_CHARS`, `As of 2026-08`) and refuses with
  `AiTransportError`. A peer that never sends a frame boundary — an HTML error page, a proxy on the
  model's port — grew it without limit and no read deadline interrupted it, because every read
  SUCCEEDED. Same call `@ultimat3/mail`'s `createReplyParser` makes: coded failure > OOM. `provider`
  is a required argument for that reason — a transport error names the endpoint it is about.

- **`llm()` forwards `ctx.signal` onto `GenerateRequest`**, `As of 2026-08`, the way `agent()`
  always did. Without it a model call had no cancellation and no deadline: a caller that hung up
  left the provider call in flight, billed and unread, and the repair turn bought a second one.
  `.stream()` inherits it from the same `base`, which is where it matters most.

- A tool call is emitted whole. `input_json_delta` fragments are not arguments until the block
  closes, so nothing partial reaches a caller.

- Thinking chunks are never appended to `text`. A consumer concatenating every chunk must not
  end up shipping the reasoning to the user.

- **`embedBatched` enforces the `Embedder` arity, per batch** (`As of 2026-09`). "One vector per
  input text, in the order the texts arrived" is the interface's own invariant and nothing
  downstream can restore it: `indexDocument` writes `vectors[index]` per chunk, so an app embedder
  that answered short stored `undefined` and surfaced a layer later as a `TypeError` inside the
  vector store, naming nothing an author wrote. `X_AI_EMBEDDER_INVALID` — the shipped code whose
  registered title already read "an Embedder returned fewer vectors than texts it was given" — now
  carries the two counts in its cause and `meta`. `RemoteEmbedder.decode` refuses its own provider
  on the same rule; an app's own `Embedder` was the unchecked half.

- One `RemoteEmbedder` for every vendor: `baseUrl` selects the provider, the wire shape is the
  same. Vectors are L2-normalised on arrival so `cosine` stays a dot product, and a width other
  than the declared one is `X_VECTOR_DIM_MISMATCH` before anything reaches a store.

- A budget throws `X_AI_BUDGET_EXCEEDED` **before** the provider call. Never truncate.

- Anthropic body: no `temperature`/`top_p`/`top_k`, no `budget_tokens`, `effort` inside
  `output_config`. All 400s otherwise.

- **`ModelId` is `string`, and the catalogue is an open registry — decided 2026-08.** The routing
  seam (`Provider`, `createGateway`) was always open; the VOCABULARY was not, so a company's own
  gateway serving `llama-internal-70b` could not be typed and the only way past `tsc` was to claim
  a Claude id — after which `costOf` charged list price for a model nobody ran, `BudgetLedger`
  reserved against the wrong number and the manifest recorded a model the company does not use.
  What replaces the union as the guard is `modelSpec(id)`: an unregistered id is
  `X_AI_MODEL_UNKNOWN` at the first read, naming the registered set. **The three built-ins register
  through the same `registerModel` an app calls**, at the bottom of `models.ts`, so the default
  path is the app's path and there is one way to put a model in the catalogue.

- **Re-registering an id REPLACES its spec and keeps its rung.** That is the negotiated-rate
  mechanism, and the reason there is no `overrideModel`: an app whose contract prices
  `claude-opus-5` below list registers it again with its own prices, and every `costOf`, every
  reservation and every recorded cost is that number from then on. Boot runs after this module is
  imported, so the app always wins.

- **Registration order IS the ladder within a `family`, most capable first, and `moreCapableThan`
  is its only reader.** `ModelSpec.family` is what makes that true once more than one vendor's
  list is registered: the built-ins are `anthropic` then `openai`, so without it the rung above
  `gpt-5.6-sol` was `claude-haiku-4-5` — the cheapest model in the catalogue, from a vendor the
  app's gateway may not serve, offered as an UPGRADE in `X_LLM_REFUSED`'s fix line. Absent is its
  own family, so an app that registers its whole catalogue in one order still compares across all
  of it. A refusal is worth retrying upward and nowhere else: `MODEL_IDS.find((id) => id !==
  refused)` answered a refusal on the default model with the next entry DOWN, so `X_LLM_REFUSED`'s
  fix line told an operator to buy the same refusal from a weaker model. When there is no rung
  above — including for a model nobody registered — `alternative` is `undefined` and the fix line
  drops the suggestion rather than inventing a downgrade. A model appended after the built-ins is
  the least capable rung, because that is what appending to a most-capable-first list means; an app
  wanting its own ladder registers its whole catalogue in order.

- `AnthropicProvider.models` is `ANTHROPIC_MODEL_IDS`, its OWN list, never the registry's — an
  app's internal model must not be routed to Anthropic. `EchoProvider.models` is a getter over the
  registry, because a test double has to serve whatever the test registered.

- **The reasoning half of the body is PER MODEL, and `models.ts` owns which model takes what.**
  `output_config.effort` and adaptive thinking arrived with 4.6, so one body sent to the whole
  catalogue is a guaranteed 400 on the oldest entry — which is how `claude-haiku-4-5` shipped
  blessed and uncallable. A control the caller never asked for is omitted; a control they DID
  ask for is refused locally with `X_AI_REQUEST_INVALID`, never dropped, because a declaration
  reading `effort: 'max'` that quietly runs at the default is the failure nobody can see. Adding
  a model is a row in `MODELS`, never an `if` in the request builder. Omission is literal: an
  absent `thinking` sends no block at all, where `(thinking ?? 'adaptive')` sent an adaptive one
  for every adaptive-capable model — harmless on the wire, since adaptive is the server default,
  but it made a defaulted control indistinguishable from a declared one, which is the whole
  distinction this rule draws.

- **`openAiProvider()` is a FORMAT, not a vendor — decided 2026-08.** Azure OpenAI, vLLM, Ollama,
  LiteLLM, OpenRouter, Together and most company gateways speak the OpenAI chat-completions wire
  format, so one provider plus `baseUrl` is what makes "point Ultimate at our internal gateway"
  real. Never add a second class per vendor: `baseUrl`, `auth` and `headers` are the differences.
  - **Structured output is the `respond` tool, never `response_format`.** `llm()` already projects
    `output` into one tool and reads the answer out of `toolCalls`; `json_schema` + `strict` would
    be a SECOND structured-output path (axiom 1), would need the provider to synthesise a
    `respond` call out of a content string, and is the one feature most OpenAI-*compatible* servers
    do not implement. Forcing the function is what buys the reliability instead: `tool_choice`
    names the tool when the request offers **exactly one**, which is precisely `llm()`'s shape and
    never `agent()`'s — forcing a name inside a tool loop decides the model's next step for it.
  - **`strict: true` is derived from the schema, never forwarded.** `LlmTool.strict` is `true` on
    every projection; on this wire the server CHECKS it, and one optional field (a key in
    `properties` absent from `required`) is a 400. `satisfiesStrictMode` is the gate, recursive
    because the server's check is.
    `As of 2026-11-19` it walks every `anyOf` branch too: a nullable object with an optional key
    was claimed strict and refused.
  - **The Anthropic wire claims `strict` per request, `As of 2026-11-19`** (`anthropicTools` /
    `strictSubset`, `anthropic-provider.ts`): only for a tool that asked, whose schema is inside the
    Messages API's strict subset (no `minLength`/`maxLength`, numeric bounds, `minItems` > 1,
    `maxItems`, `pattern`, open object, `anyOf` beside `type`), and while the request stays under 20
    strict tools, 24 optional parameters and 16 union parameters, granted in request order —
    otherwise the tool is sent whole without the flag. A plain `t.string` projects `minLength: 1`,
    so most tools now go without it; they were 400s with it. Rewriting the schema the way the
    provider SDKs do (bounds moved into the description) was rejected: a second schema document
    per tool. The output schema still validates, with the repair turn.
  - **A failed handle holds every tool result its last turn completed, `As of 2026-11-19`**
    (`agent.ts`, `agent-tools.ts`, `settledResults` in `agent-transcript.ts`): `at.messages` advances
    right after the tool turn and the repair turn, and a throw inside the tool batch (a throwing
    `onCheckpoint`, `X_AGENT_TOOL_LOOP`, the deadline, an abort) hands over a partial transcript. A
    completed call keeps its result; one in flight answers `Interrupted: … its outcome is unknown`
    — a third state, because "not run" for a call already sent invites a double charge; one never
    started answers `Not run`. Both `is_error`. Nothing started: the handle stays at the request.
  - `max_completion_tokens`, never `max_tokens`: the old field is rejected outright by every
    current reasoning model. No `temperature`/`top_p`, same rule as the Anthropic body.
  - **`stream_options: { include_usage: true }` on every streamed request, and an ESTIMATE when
    usage never arrives.** Usage comes once, in a trailing chunk with an empty `choices` array, and
    only when that field was sent — a compatible server that ignores it would otherwise leave the
    budget reconciling a real call against zero, refunding the whole reservation. Zero is wrong by
    all of it; an estimate is wrong by a few percent in the safe direction.
  - `prompt_tokens` INCLUDES the cached prefix here, where Anthropic's `input_tokens` excludes it.
    Subtract `prompt_tokens_details.cached_tokens` out of the input count or the cached half is
    billed twice — once at the input rate, once at the cache rate.
  - Tool-call deltas are merged by `tool_calls[].index`. The id and the name arrive on the FIRST
    fragment and on no other, so merging by array position builds one call per chunk and keeps only
    the last slice of arguments. The call is emitted whole at the finish reason — there is no
    per-block stop event in this format.
  - `isComplete()` accepts `[DONE]` **or** a finish reason: plenty of servers in the family close
    the socket straight after the finish chunk, and a finish reason is the model saying why it
    stopped, which a cut connection cannot produce. **With one exception, `As of 2026-08`:
    `[DONE]` while tool-call fragments are still pending is NOT complete.** `onFinish` is the only
    drain of `pending` and the finish reason is the only close this format has, so the sentinel
    alone cannot tell "the model finished asking" from "the connection died mid-arguments" —
    reporting complete discarded a whole tool call and answered an empty, successful `end_turn`.
    Refused rather than flushed, exactly as the Anthropic half refuses a missing `message_stop`:
    emitting the fragments would run a tool's side effects from half a JSON object.
  - `role: 'system'`, not `developer` — the newer role is OpenAI's alone and every other server in
    the family knows only `system`.
  - **Only three models are priced** (`gpt-5.6-sol` / `-terra` / `-luna`, list price read
    2026-08-16). `gpt-4o` and the `o1` family cache at 0.5x input where `costOf` assumes 0.1x, and
    the `pro` tiers publish no cached rate — a wrong price is worse than a missing one, because
    `costOf` answers confidently either way and `X_AI_MODEL_UNKNOWN` at least says so.
  - The specs register at module scope, like the Anthropic three — so a suite that calls
    `resetModels()` drops them. `registerOpenAiModels()` is exported for exactly that, and every
    `openai-*.test.ts` calls it in `beforeEach`.
  - **No new `X_*` code.** A non-2xx and an in-band `error` object are `AiTransportError`, a missing
    key is `X_AI_KEY_MISSING`, a control the endpoint has not got is `X_AI_REQUEST_INVALID` — the
    failures are the same failures, and a second code per provider would be a vocabulary that grows
    with the driver list. What DID change: `AiTransportError` now takes the provider's `envVar`,
    because the 401 fix line was a hardcoded `ANTHROPIC_API_KEY` for every provider in the package.
  - The key is revealed as late as possible, never stored on the instance, and scrubbed out of the
    error `detail` — a proxy echoing request headers into its 4xx body is the one path by which a
    key reaches an error, and an error reaches a log index, a span and a problem document.

- Model IDs are exact aliases. Never append a date suffix.

- **No fix line may name `x ai`.** That command is PLANNED and throws (`packages/cli/src/cmd-planned.ts`),
  so a fix citing `x ai reindex` sends an operator to a wall — an axiom-4 violation. Two shipped;
  both now name the app-code fix instead.

- **An eval is selected with `x test eval --filter <name>`, never `x test <name>`.** `x test`'s
  positional is a `TestType` (`unit contract live job e2e eval`), so the eval's own name there is
  `X_CLI_BAD_FLAG`. `X_EVAL_THRESHOLD` shipped that fix line until 2026-08; `eval-errors.test.ts`
  now asserts every `x test <word>` these five classes emit is one of the six types. The
  `errors` step's `fix-command.ts` resolves the *command*, not its positional, so nothing else
  would have caught it.

- The introductory price on a model is deliberately not modelled. A price that lapses on a date
  makes a recorded cost depend on when it was read, and under-reporting spend after the lapse is
  a budget that is not one. List price over-reserves, which is the safe direction.

- `generate()` above `STREAM_ONLY_MAX_TOKENS` runs the STREAMING transport and assembles the
  result, rather than refusing. The ceiling is the transport's, not the model's.

- **`llm()` streams through `.stream()`, and it is the SAME action — decided 2026-08.** The
  invocation is an ordinary one, marked with an ambient sink; policy, input parse, budget scope,
  semantic cache, span, audit and `.tool()` all still apply, because there is no second execution
  path. Before it existed, the first feature needing tokens on a screen called `aiGateway()`
  directly and lost every one of them.
  - **Output schema:** a schema cannot be checked until the last token lands, so a stream yields
    UNVALIDATED text and one final `done` carrying the value that DID satisfy `output`. **No repair
    turn** — the consumer has already read the tokens, and a second answer over the top is two
    answers to one question. One attempt, then `X_LLM_STREAM_INVALID`, whose fix is the
    non-streaming call.
  - **Budget:** unchanged and still reserved before the provider is touched. `Gateway.stream`
    debits the worst-case estimate on the first pull and reconciles at `done`, releasing in a
    `finally`. The whole stream is driven inside the handler, so reservation and reconciliation sit
    on one async chain; abandoning the iterator stops delivery, never the accounting.
  - A streamed call offers **no `respond` tool**: a tool call is emitted whole, so forcing one
    leaves nothing to stream. The answer is prose, and its JSON parse is what a non-string `output`
    validates. A semantic-cache hit yields `done` alone, with no text increments.
  - `.stream()` is LAZY. Nothing is authorised, budgeted or sent until the first pull. `named()` is
    re-narrowed for the same reason `stream` is assigned in place: `action()`'s `named` builds a
    fresh twin that would silently not stream.

- **`agent()` is a job for the tool loop, and one of the factory rule's instances** — the list is
  `PRIMITIVE_FACTORIES` in `@ultimat3/core`, never an ordinal in a header — it returns an `action`,
  never a ninth primitive. It exists because
  the alternative is a hand-rolled loop, and a hand-rolled loop is where the dangerous mistake
  lives: **taking the actor from the model's output.** `ctx.actor` is read once and is the only
  identity any tool runs as; nothing the model emits can reach it. Bounded by `maxTurns`
  (`X_AGENT_MAX_TURNS`, never a partial answer), by `budget.tokensPerRun` (the ledger's `request`
  scope, which accumulates across turns) and by `maxToolResultChars` — the transcript IS the
  request, so an untruncated tool result is re-billed once per remaining turn.
  - **`tools` takes the real `action()`, adapted at this package's edge — decided 2026-08 (issue
    #124).** It took `ProjectableAction` alone, which no `action()` structurally satisfies (an
    action is `as`/`tool`/`openapi`/`job`/`contract` and the callable, never `run`), so the shape
    the README documents was a `TS2741` and every test here hand-built a stand-in — which is why
    the suite was green over an API that did not compile. `AgentTool = AnyAction |
    ProjectableAction` and `asProjectableAction` are the fix, the same union `@ultimat3/mcp`'s
    `ListedPrimitive` already accepted. **Not** a `run` member on the action facade, which was the
    obvious alternative and is wrong three times over: it duplicates `.as()` (axiom 1), it would
    offer a tool named `''` for an action `registerActions` has not named yet, and it would NOT
    collapse `mcp`'s adapter, whose `toWireSchema` narrows to the subset that server's arg
    validator can enforce while this one publishes the Messages API's (`packages/mcp/src/
    from-action.ts` header). Two wire formats, two projections, one `invoke`.
  - Projection happens on the FIRST RUN, memoised — never at declaration. `agent()` is evaluated at
    module scope and `registerAction` stamps a name at boot, so `actionName()` at declaration would
    make the ordinary `export const publishPost = action(...)` beside it `X_ACTION_UNREGISTERED`.
  - **An `agent()` is a tool of another `agent()`** — it returns an action, and an action is what a
    tool is. That is the supervisor/sub-agent shape, with no `hive()` and no ninth primitive; the
    sub-agent runs under the same actor, through its own policy.
  - A tool listed in `agent({ tools })` that is not `mcp: { expose: true }` is
    `X_AGENT_TOOL_UNEXPOSED` **at declaration**, not filtered at the call: a silently dropped tool
    reads as offered and is not. `isMcpExposed` is the one predicate, so an in-app agent and an
    external MCP client see the same catalogue. Asked of the DECLARATION, not of the projection,
    because exposure needs no name and the name does not exist yet.
  - **`ctx.signal` is read, at three points.** `throwIfAborted` at the top of every turn and before
    every tool batch, and `GenerateRequest.signal` forwarded into `fetch` by both providers. The
    transcript IS the request, so a loop that keeps going after the caller disconnects re-sends it
    once per remaining turn, runs every remaining tool's side effect and discards the answer —
    eight provider calls for an answer nothing reads. `X_ABORTED` is core's, already shipped; no
    new code. `signal` is deliberately absent from `cacheKeyFor` and from every estimate: it says
    whether a call was ABANDONED, never what it asked for.
  - **The tools of ONE turn run concurrently**, unbounded within the turn, results paired by index
    so a fast tool cannot be matched to a slow tool's `tool_use` id. Serial cost 5x wall clock for a
    turn that asked for five tools and nothing in the types or the docs said so. No second ceiling
    here: the batch is what one model turn asked for, each entry is an action with its own `policy`
    and `rateLimit`, and a tool that calls a model still queues on the ledger's root turnstile.
    Guarantee is "no tool STARTS after the abort" — a tool already in flight unwinds through its
    own handler's reading of `ctx.signal`, which is the action's to make.
  - **`onTurn` is the per-turn observation, and `.stream()` on `agent()` is deliberately not shipped
    yet.** A 90-second multi-turn run emitted nothing until it returned. `onTurn` reports facts
    only — turn, model, tool names, stop reason, usage, that turn's cost — never the transcript and
    never the actor, and the same facts land on the span as an `agent.turn` event so a run
    declaring no hook is still readable in a trace. A throw from it FAILS the run: an observer that
    quietly stopped working reads exactly like one that is fine. Tokens on a screen is a different
    contract from turns in a loop, and half-shipping it would be the second path axiom 1 refuses.
  - **No semantic cache on `agent()`.** Similar prompts do not have similar answers once the answer
    depends on what `lookupOrder` returned this second.
  - **Every `tool_use` block the transcript replays is answered by a `tool_result` in the very next
    message** — the Messages API's own rule, and `agent-transcript.ts` owns both halves of it for
    that reason. Two paths broke it, both through `respond`, which is filtered out of the calls
    that RUN and replayed like any other block: a turn emitting a tool call AND `respond` together
    (ordinary parallel tool use), and a `respond` whose input failed the output schema, followed by
    a plain user message. Both were a 400 (`tool_use ids were found without tool_result blocks`),
    i.e. `X_AI_PROVIDER_UNAVAILABLE` in place of a completed run, and `agent.test.ts` never mixed
    the two so neither shipped visible. An unaccepted `respond` now comes back as its own
    `tool_result`, `is_error`, saying why — the answer is SUPERSEDED, not wrong: it was written
    before the results of the tools the same turn asked for existed, so the loop continues and the
    model answers again with them in hand. Discarding the block instead would have been the other
    legal fix and loses the record; USING the speculative answer would skip the tool results the
    model itself asked for, after those tools already ran.
  - **A tool result is rendered totally.** `runLlmToolCall` returns `content: string` and the loop
    TRUNCATES it, so `JSON.stringify`'s other two answers both have to be handled: `undefined` for
    an action that returns nothing (`'null'`), and a throw on a bigint, a cycle or a `toJSON` of
    the value's own — reported as "the tool ran and its result is not JSON", never as a failure,
    because a model told the tool failed calls it again and buys its side effects twice. The throw
    it catches is read with `stringField`, never `typeof error.code === 'string'`: the value is an
    app's, so the probe is a getter call or a `Proxy` trap inside the catch block.
  - `AiMessage.content` widened to `string | readonly AiContentBlock[]` for this: a `tool_result`
    has to name the `tool_use` it answers and a string has nowhere to put the id. The block field
    names are the Messages API's, so `body()` passes them through untouched.

- **`hive()` is a fan-out, and another of the factory rule's instances** (`PRIMITIVE_FACTORIES`
  again) — it returns an `action`, never a ninth primitive. It exists because
  the alternative is a hand-rolled `Promise.all` over `agent()` calls, and that loop gets four
  things wrong every time: the actor, the order, the difference between ran-and-failed and
  never-ran, and the ceiling.
  - **`HiveResult` is a SCHEMA, not an interface**, built from the member action's own `output` and
    embedded in the `ok` arm. That is what makes a hive project to OpenAPI, the typed client, the
    MCP `outputSchema` and the manifest like any other action; a hand-written interface would have
    given the type and none of the six projections, which is the whole reason it is a factory.
  - **Three arms — `ok` / `failed` / `skipped` — never two.** A member that ran and threw and a
    member that never ran are different facts, and an aborted sibling is the second. Two arms make
    "the hive stopped early" indistinguishable from "every remaining item is bad data", which is
    the difference between retrying the tail and fixing the source. `skipped` gets its own counter
    beside `ok` and `failed` for the same reason: three arms and two counters means every caller
    writes `members.length - ok - failed` once, and writes it wrong once.
  - **`members` is in SPLIT order, always**, filled by index rather than pushed on settle, with
    `index` on every arm so a caller can join a result back to its row without depending on array
    position surviving a filter.
  - **The hive never names an actor.** `split` derives member inputs from `input` and `ctx` and
    from nothing a model emitted; each member runs through its own callable, so `invoke` applies
    the member's own `policy` with `ctx.actor` untouched. There is no `as(actor)` in the factory —
    the same boundary `agent()` holds, and the reason both belong in the framework.
  - **No hive-specific budget code, deliberately.** One derived ledger for the run, `withBudget`
    around the pool, each member's `agent()` deriving again — and the ceiling holds under
    parallelism because `reserve` DEBITS on the root's turnstile before the call. Three members
    against a ceiling only one fits leave exactly one `ok`; that is asserted through the hive
    rather than asserted about the ledger, because the ledger already promised it.
  - **A member's throw is RECORDED, whatever it is.** `failureOf` reads it with `isThrownError` and
    `stringField` from core, never `error instanceof Error` and `.message`: a member is an app's
    action, so a `Proxy` makes `instanceof` run a `getPrototypeOf` trap, and a throw there takes
    down the whole hive — the one outcome the three arms exist to prevent. `skipped` has two
    reasons, because they are two facts: `SKIPPED_ABORTED` (a sibling failed under `'abort'`) and
    `SKIPPED_NO_INPUT` (the split produced nothing at that index). One string for both sent a
    caller to retry a tail that was never cut.
  - **`onMemberError` is required.** `'abort'` stops and leaves the rest `skipped`; `'collect'`
    harvests. Both are right for somebody, so neither may be inherited silently.
  - `concurrency` defaults to 4 and `minMembers` to 2, and neither number is measured off any run —
    the framework cannot know a provider's concurrency allowance. A below-floor split still runs
    every input it produced, serially: dropping one would be silent data loss.
  - An empty split is `X_HIVE_EMPTY`, never a successful run of zero members — "0 ok, 0 failed"
    cannot be told apart from a query that returned no rows and nobody noticed.
  - An aborted `ctx` unwinds the whole hive with `X_ABORTED`, which is a DIFFERENT event from
    `onMemberError: 'abort'`: the latter is a completed run with a partial harvest worth returning,
    the former has nobody left to hand it to.

- **`describeAgents()` is OFFERED, not published, `As of 2026-08-23`** — no reader exists anywhere
  in the tree, and neither does one for `registeredModels()`. Both are tier-4 exports whose only
  legal consumer is `@ultimat3/cli` (tier 5); `@ultimat3/manifest` is tier 4, so the obvious import
  is a sideways edge `bun run boundaries` refuses. Their doc comments say so now, because a comment
  claiming a consumer that does not exist is the documentation axiom 3 calls no rule at all.

- **`describeAgents()` describes what an `ActionDescriptor` cannot.** An agent projects to the same
  descriptor as any other action, and that descriptor knows nothing about turns, tools, models or
  prompt hashes — so "how far can this loop and what may it call" had no answer outside the source.
  Same shape as `describePrompts()` / `describeEvals()`, and deliberately NOT a new
  `ActionDescriptor` field: `@ultimat3/action` is tier 3 and knows nothing about models.
  The facts are a THUNK, resolved when asked: `agent()` runs at module scope beside the actions it
  lists, and every name in a row is stamped by `registerAction` at boot. An agent still carrying no
  name has no row — not a silent drop, but the absence of a capability: an action with no name
  reaches no route, no tool catalogue and no queue. `named()` builds a TWIN where registration
  names in place, so an agent renamed that way is absent for the same reason; register it instead.

- **`agentJob()` closes #125 for the agent case, by COMPOSING `job()`** — the returned value is one
  `job()` seated in that package's own registry, so `.enqueue()`, the outbox, the worker's
  cancellation, the dead-letter path, `x jobs show` and its manifest row arrive without a line here.
  Never an imitation handle: `isJobHandle` needs `kind === 'job'` plus membership of a WeakMap only
  `job()` writes, which is exactly what stops a second execution path existing.
  - `name`, `tenant` and `retry` are REQUIRED, no defaults. `name` because a job name is the durable
    queue key that queued, retrying and dead-lettered rows already carry — deriving it from the
    export name would move delivery when somebody renames a variable. `tenant` and `retry` because
    `jobs` states that every candidate default for `tenant` is a cross-tenant read waiting for the
    first job that takes an org id in its input. Both are `TS2741` when omitted AND have runtime
    backstops (`X_JOB_TENANT_REQUIRED`, the `retry.attempts` assert), for generated and JS callers.
  - **Both reads of `target.job()` are LAZY**, and that is load-bearing: `actionName()` throws
    `X_ACTION_UNREGISTERED` until boot stamps the export name, and `agentJob()` is evaluated at
    module scope right beside the `agent()` it wraps. Same rule as `agent()`'s tool projection and
    `describeAgents()`' thunk — third instance in this package.
  - **The at-least-once trap is DOCUMENTED, not enforced, and that is a decision with evidence.**
    `idempotencyKey` dedupes the ENQUEUE, never the ATTEMPT: a lost lease re-runs the agent from the
    top, as does every page `backfill()` replays. So every tool an `agentJob()`'d agent may call has
    to be idempotent. The framework cannot check it: `mutates` is not a fact an `action()` declares
    — it exists only in `@ultimat3/mcp`, whose `projectable.ts` sets it to `true` for EVERY action —
    so a read-only `lookupOrder` and a destructive `issueRefund` are indistinguishable, and
    `ActionFacade`'s `Pick<>` carries no `idempotent` either (only `describe()` does, and that needs
    a name). `isMutator` IS legible without a name, but `mutator()` is the local-first write
    primitive: refusing only those would catch almost none of the risk while reading as if it caught
    all of it. A wrong refusal is worse than a stated obligation, so the obligation is stated — in
    `AgentJobOptions.idempotencyKey`'s doc comment and in the README, both naming the second refund.

- **`configureAi({ redact })` is the one seam between `vars()` and the provider.** `vars()` is the
  one declared place a model call loads data, so it is the one place a redactor can see the row
  before it leaves the process; the redactor sees the whole RENDERED prompt and the system prompt,
  template as well as values. WHAT to remove is the app's (a PII classifier is a model choice —
  axiom 8). The framework ships the seam, the `llm.redacted` span attribute, and the one rule it
  can enforce structurally: **a `Secret` in `vars()` is `X_AI_PROMPT_SECRET`**, whether or not a
  redactor is installed. Not a leak — `Secret` renders `[redacted]` by value — but a prompt that
  reads fine, means something else, and costs full price.

- **Fallback is across PROVIDERS serving one model, never across models — decided 2026-08.** The
  wiki's LLM-gateway table claimed an ordered model list; there never was one, and building one was
  rejected: a silent model swap changes what answered, what it cost, and which eval baseline the
  answer belongs to, and `X_LLM_REFUSED` already names a more capable model for the DECLARATION to
  adopt. What was missing is the other half of the claim — "never silent" — so the gateway now
  stamps `GenerateResult.provider` with the provider that actually answered and `llm()` puts it on
  the span as `llm.provider`. Stamped by the gateway, not the provider: routing is a gateway
  concept, and an app's own `Provider` cannot report on a decision it did not make.

- A **refusal is a 200 with no answer in it**, so it becomes `X_LLM_REFUSED` at the `llm()` seam,
  before the output is parsed. Parsing it first reports a schema disagreement — wrong cause,
  inapplicable fix — and spends a repair turn buying the same refusal again. A truncated answer
  that also fails its schema is `X_LLM_TRUNCATED` for the same reason: the ceiling does not move
  between attempts. `stopDetails.category` is carried, not dropped: it is the only thing that
  says whether another model would answer.

- The gateway does not cache a refusal. Caching one keeps serving a classifier decision long
  after the prompt that provoked it was fixed.

- Server-side `fallbacks` (beta) are deliberately NOT sent. The provider speaks the stable
  `2023-06-01` surface, and a 1.0 package that promises semver cannot pin a beta wire contract;
  the typed refusal plus the gateway's own model routing is the framework's answer instead.

- `definePrompt` refuses a re-registered version whose hash moved, and the hash is taken over
  `@ultimat3/core`'s `canonicalJson` (`As of 2026-08-22`). It was a local sorted-key
  `JSON.stringify` — the framework's third copy of one canonical form — which spells `-0` as `0`
  and every non-finite number as `null`: a schema `default` the model is told about could move
  while the ref did not, and every score already filed goes on claiming to describe the new prompt.
  Ordinary JSON hashes byte-identically between the two, so **no committed baseline is
  invalidated**; `prompt.test.ts` pins one hash literally to keep it that way. An ABSENT schema
  stays the empty string rather than `canonicalJson(undefined)`'s `null`, for the same reason.

- **A caught value is read with `renderThrowable`, never `error instanceof Error ? error.message :
  String(error)`.** `instanceof` RUNS a `Proxy`'s `getPrototypeOf` trap, and a throw there escapes
  the very `catch` that exists to produce a coded refusal — proven against `RemoteEmbedder`, whose
  injected `fetch` made it reachable from app config. Five sites in this package
  (`remote-embedder.ts`, `wire.ts` x2, `openai-wire.ts` x2); `scripts/error-render.ts` cannot see
  any of them, because it reads PARAMETERS typed `unknown` and these are `catch` bindings.

- Every eval result carries the prompt hash. A score without one is not a measurement.

- An eval gates on the DROP from its recorded baseline, never on an absolute score. An absolute
  floor fails every eval at once the day a provider ships a slightly different model, which
  teaches everyone to lower thresholds until they measure nothing.

- The run mean AND every case are compared. A mean that holds while one case collapses is the
  regression an eval exists to catch.

- A baseline that has never been recorded is `X_EVAL_BASELINE_MISSING`, and a corrupt one is
  `X_EVAL_BASELINE_INVALID` — never "absent, so pass". A step that cannot fail is not running.

- `baseline` is `import.meta.resolve('./…')`. A cwd-relative path resolves to a different file
  depending on where the suite was started, which is how a gate silently stops gating.

- Every registered prompt must be named by an eval (`promptsWithoutEvals`, `X_EVAL_MISSING`).
  Coverage is by prompt ID, not ref: old versions are retained, and an eval on the current one
  evaluates that lineage.

- `ULTIMATE_EVAL_RECORD=1` writes baselines instead of gating on them. A test that deliberately
  scores a worse model calls `run`, never `assert` — `assert` would re-record during that pass.

- **Recording and the gate are mutually exclusive.** `x verify` with that variable set is
  `X_EVAL_RECORDING` and runs no eval suite at all. Recording passes by definition, so a gate run
  that inherited the flag is green over numbers it wrote itself — and rewrites every committed
  baseline on its way through, which is the half a red step would not undo. Hence refuse *before*
  the suite, never after it.

- The gate asks whether an eval has a baseline, not only whether one is declared. `defineEval`
  proves a prompt is named; it proves nothing measured it, and an eval whose numbers were never
  recorded — one no test asserts, one whose `baseline:` is a cwd-relative string — would otherwise
  satisfy `X_EVAL_MISSING` while gating on nothing.

- Retrieval is hybrid by default. Do not add a vector-only convenience path.

- **`chunk()` performs all three splits its header names — paragraph, sentence, HARD WRAP** (`As of
  2026-08`). The wrap is what bounds a unit, and an oversized unit is one the size check can never
  flush (it only fires when something is already in the buffer), so it re-seeded every following
  chunk: a ~1,000-token document indexed as nine chunks totalling ~9,000, each carrying the same
  sentence. The overlap carry stops at `buffer.length - 1` for the same reason — a flushed unit may
  never become the whole of the next buffer.

- **A caller's string is never used as an object KEY.** A `Record` lookup on one answers
  `constructor`, `toString` and `valueOf` off the prototype chain, and every read here is of a
  string a provider, a template author or a test fixture chose: the two wire tables are `Map`s,
  `prompt.render` uses `Object.hasOwn` (a `{{constructor}}` slot rendered JS source into a billed
  prompt and hashed it into the cache key), and so does `EchoProvider`'s `replies`.

- `PgVectorStore` is the ONLY production vector path — pgvector and Postgres FTS in the app's own
  Postgres, never a second datastore. `MemoryVectorStore` is the dev twin and enforces the same
  envelope; a leak that only reproduces against real Postgres is a leak nobody finds.

- **It is proved against a real pgvector, not only against a recording client.**
  `pg-vector.live.test.ts` runs the whole chain — `ddl()` -> a live server -> `upsert` -> cosine,
  FTS and the RRF fusion -> decoded hit — and REFUSES to skip when `TEST_DATABASE_URL` names a
  Postgres without the extension, because a suite that stands down reports green for the one
  store that runs in front of real traffic. CI's service container is `pgvector/pgvector:pg17`
  for that reason. Asserting statement *text* cannot catch a statement Postgres rejects, nor a
  filter that compiles cleanly and excludes nothing: that is exactly how metadata shipped bound
  `::jsonb`. A new operator, read path or scope rule is not done until it round-trips there.

- The distance ordering lives in a subquery, ascending and raw, because that is the only shape
  hnsw answers — `order by 1 - (…) desc` is a sequential scan. Both halves are pinned by a plan
  assertion in the live suite, since only a planner can say which one shipped.

- hnsw applies the scope AFTER the index scan, so an approximate index can return fewer rows
  than asked for once a tenant filter is selective. The planner takes the exact path instead
  when it has stats — which is why a bulk backfill that skips `analyze` is how a search that
  used the index yesterday scans today. Assert the rows a scoped read returns, never the node.

- Tenant and policy filters go **in SQL**, on every statement, through `conditionsSql` — and on
  BOTH halves of the fusion. Filtering after the rows are loaded is not filtering.

- `(tenant, id)` is the primary key. A cross-tenant overwrite is impossible at the storage layer
  rather than conditional on every upsert remembering to check.

- `scoped()` only ever TIGHTENS: tenants are set once, allow-lists intersect. Widening is
  `X_VECTOR_SCOPE_WIDENED`. Same rule as `budget.derive`, for the same reason.

- Metadata is bound `::text::jsonb`. A bound string cast straight to `::jsonb` is JSON-encoded
  twice, reads back correctly, and makes every `metadata ->> key` filter match nothing.

## Provider prompt caching, and the unattended-run guards (2026-10)

- **Why the loop marks the cache and an app does not.** Every turn of an `agent()` re-sends the
  whole transcript, so a 10-turn run with an 8–20k-token stable prefix paid input price for that
  prefix ten times. `openai-wire.ts` already READ `cached_tokens`; nothing sent a breakpoint. The
  mark has to be placed by whoever builds the request, and that is the loop.
- **Why a rule table (`PROMPT_CACHE_RULES`) and not a flag on the provider.** The same
  chat-completions wire needs three different things: an explicit mark for an Anthropic model on
  OpenRouter, NO mark for Gemini there (an explicit one turns the free implicit cache into a paid
  write), and nothing an unknown self-hosted server might reject. Host and model prefix decide,
  first match wins, unknown gets nothing.
- **Why `agent()` defaults on and `llm()` off.** A write costs 1.25x input on Anthropic and a read
  0.1x or less: two turns over a prefix P cost 1.35P marked against 2P unmarked, and a tool loop is
  two turns or more by construction. A one-shot `llm()` has no second request to read the cache.
- **Why the stable part is the FIRST system block and the only system block marked.** It is the
  half other runs share; the per-run half after it is covered by the transcript's own tail mark.
- **Why `prompt_tokens` has both counters subtracted.** Measured against OpenRouter on 2026-10-11:
  turn one reported `prompt_tokens: 19918` with `cache_write_tokens: 19914`, turn two
  `prompt_tokens: 19988` with `cached_tokens: 19914` and `cache_write_tokens: 72`.
- **Why the pre-flight estimate prices a hinted prompt as a write.** It is the dearest the prompt
  can be billed (turn one), and a ceiling checked against a cheaper guess is one a real call walks
  through.
- **Why the repeated-turn guard compares the RESULT too.** Polling one tool with one argument is
  legitimate while its answer changes. The same call with the same answer cannot be followed by a
  different turn. Three ceiling tests that script a model repeating itself for ever lift the guard
  (`maxRepeatedToolCalls: 100`) so the ceiling they are about is the one that stops the run.
- **Why `deadlineMs` has no default.** `GenerateRequest.signal`'s own rule: a timeout nobody
  declared is a lost answer nothing reports.
- **Why a caller abort mid-call is rethrown as `X_ABORTED`.** The aborted socket surfaced as
  `X_AI_PROVIDER_UNAVAILABLE`, the one code this package classifies retryable, so a job retried a
  run its caller had abandoned.
- Condensed out of `packages/ai/CLAUDE.md` in the same change, to stay under its ceiling: the
  default `BudgetStore` grew by one entry per caller when every call wrote its keys (hence
  `takeScope` / `meteredKeys`); budget keys are absent for an `undefined`, `null` or `''` org, the
  `orgless` case `query`'s cache uses; `RetryPolicy` / `DEFAULT_GATEWAY_RETRY` keep the field names
  an app writes; the status tables and the OpenAI `estimatedUsage` fallback are the differences
  `provider-parity.test.ts` asserts between the two wire formats.
- **Review follow-ups (same change, second commit).** The two agent stops are registered
  `terminal` because an unclassified code keeps a job's attempt count: an `agentJob` with
  `attempts: 3` bought a repeating run three times. `X_ABORTED` was deliberately NOT classified
  in core: jobs raises and reads that code itself (a fenced step write, an attempt timeout), and
  a registered `terminal` would dead-letter those on attempt one. The write-rate estimate is
  gated on `Provider.marksPromptCache` because `estimateCost` cannot see a host, and an estimate
  that rose 25% for a Gemini agent refused calls a tight `costPerCall` had allowed. The loop
  guard looks for cycles of up to three turns because A,B,A,B survived fifty turns under a
  consecutive-only comparison. OpenAI's `prompt_cache_key` maximum could not be confirmed (its
  guide and SDK types state none; the API reference answered 403), so a long key is hashed, not
  refused: a refusal on an unverified limit would fail calls the endpoint may accept.

## Per-run picks: `offerTools`, `model()`, `limits()`, `costPerRun` (2026-10)

- **Why.** Every `agent()` read its tools, model and ceilings off the declaration alone, so an app
  that stores per-tenant agent overrides (a permission rule, a model tier, a cheaper plan) had to
  declare one agent per combination, or offer every tool and refuse inside each tool's policy —
  which still shows the model a tool it may never call. Asked for by an app running its platform
  agents on `agent()` (gaps A1–A4).
- **Narrow only.** A run picks INSIDE its declaration: the declaration stays the agent's blast radius
  (`describeAgents().tools`) and its ceiling. A wider pick is refused, never clamped — clamping hides
  a wrong rule until a run needs what it was promised.
- **Functions of `{ input, ctx }`, like `vars()` / `system()`**, called once per call, before
  `vars()` and before the deadline is armed, so a refusal loads, reserves and sends nothing.
- **The handle binds the OFFERED subset and the run's model**, because `screenTranscript` refuses a
  replayed `tool_use` for a tool the binding does not list. `limits()` is not bound: it is re-asked
  per call, and the cumulative ceilings count against its answer.
- **`costPerRun` is checked by the loop, not the ledger.** A ledger's `costPerCall` is per call; a
  run total needs the run's own meter (turns, continuations priced from the handle, nested bills),
  which only the loop has. Nested calls are counted once billed, not pre-checked.
- **Not shipped: a deferred tool / resume with a tool result (A6).** It needs a third run outcome —
  neither an answer nor a failure — on an action whose contract is one `output` schema, and a handle
  that ends on an open `tool_use`, which the screen refuses by design. A run that parks answers
  through `output` and continues with a user turn instead.

## Auto-compaction (2026-10)

- **Why.** `agent()` had no context management: every turn re-sends the whole transcript, so a long
  tool loop grew until the provider answered a 400 (or cut a turn at
  `model_context_window_exceeded`) — after every earlier turn was paid for, with nothing to resume.
- **Default `'auto'`, not opt-in.** A summary changes what the model sees, and that argued for
  opt-in; but it only engages above `at` (0.8) of the window, where the alternative is a lost run,
  and a run below it is byte-identical to `'off'` (requests and signed handle — tested). It is never
  silent: `onCompact`, the `agent.compact` span event, the handle's `compacted` count.
- **Before the call, on the estimate.** `promptTokens` is the gateway's `estimateInputTokens` plus the
  tool definitions it does not count (sent on every turn). The room is `contextWindow` less
  `maxTokens`, because the completion shares the window. (This section first said "after a 400 there
  is no request left to fix" — false: the loop still holds the transcript. See the 2026-11 entry.)
- **The cache decided the shape.** A provider cache is a prefix match over tools → system → messages,
  so tools, the system prompt and its stable block are never touched. The summary call is the run's
  OWN request up to the cut plus one instruction — same tools, system and hint — so it reads the
  prefix the turn that ended at the cut already wrote, and on OpenRouter the same `x-session-id`
  routes it to the provider holding that cache. Only the messages change, once.
- **The cut is between turns.** A turn is an assistant message and the user message answering every
  `tool_use` in it, so cutting before an assistant message can never separate a call from its result.
  The summary joins the FIRST user message (after the prompt, verbatim) rather than becoming a new
  user/assistant pair: the kept turns start with an assistant message, and a synthetic assistant
  before it would break role alternation. A later compaction drops the earlier summary block — the
  model was shown it and asked to fold it in.
- **Billed like a nested call.** Its own `runMeter()` inside the run's: the bill reaches the run
  through `below()`, priced at the summary model's rates (the run's own usage is re-priced at the run's
  model, which would misprice a cheaper writer), on the same ledger (`tokensPerRun`), checked against
  `costPerRun` first. A budget refusal, a deadline or an abort is the run's own stop, thrown as itself.
- **Not a turn.** `maxTurns` bounds the loop's decisions; `onTurn` is not called for the summary.
- **Never a truncation.** A failed summary (no text, cut off, refused, unreachable, no shorter) leaves
  the transcript whole while it fits; over the room it is `X_AGENT_CONTEXT_EXHAUSTED`, registered
  `terminal` — the same input outgrows the window again on every job attempt.
- **A failure raises the trigger to the room.** Each attempt is a billed call; one that failed is tried
  again only when the run cannot go on without it, never once per turn while it still fits.
- **The handle.** It stores the compacted messages (what was sent) and a signed `compacted` count,
  ABSENT at zero so a run that never compacted writes the handle it always did; `TRANSCRIPT_VERSION`
  is unchanged and older handles verify.
- **Measured, then forced (2026-11, plan 101 slice 27).** The estimate alone failed exactly where it
  mattered: a probe at window 3,000 with dense tool results (~1.3 characters a token) reported 2,061
  tokens at call 5 on an estimate of 670, never compacted, and met `prompt is too long` at call 7 as
  `X_AI_PROVIDER_UNAVAILABLE` — the retryable transport code, so a job re-bought every turn. Now:
  `agent-compact-measure.ts` keeps `max(1, reported / estimate)` per run (input + cache read + cache
  write over `promptTokens` of the same request); a turn reporting zero keeps the last ratio, so a
  provider that never reports compacts where it always did. Per run and unsigned: a continuation's
  first turn estimates plainly. A 400/413 whose message matches `CONTEXT_OVERFLOW_PHRASES`
  (`context-overflow.ts`, both wires through `providerFailure`) is `X_AI_CONTEXT_OVERFLOW`,
  registered `terminal`, carrying a zero `meta.billed` so the meter settles it instead of counting it
  unsettled; the gateway rethrows it on the spot like every coded refusal. `agent-send.ts` catches it
  once per turn: `force` lifts the ratio so the refused request scales past the room (the refusal is
  a lower bound), compacts regardless of the trigger and re-sends; a second refusal, a compaction
  that fails, or `compact: 'off'` is `X_AGENT_CONTEXT_EXHAUSTED` with the provider's text on
  `meta.refused`. Limit then: the forced summary call is the refused request less the kept turns, so
  with small kept turns it did not fit either and the run stopped — lifted by the text fallback below.
- **The summary call's text fallback (2026-11-06).** From opencode
  [`b60984d`](https://github.com/sst/opencode/tree/b60984d68ad959524bd1036b00d6ebf8f473fd07)'s
  overflow fallback (`flattenMessage`, `clip`, `TRANSCRIPT_CLIP = 2_000`). When the messages form
  does not fit the writer's room, `agent-compact-request.ts` sends the same tools, system and first
  message, then the older turns as one text block (`agent-compact-text.ts`), shortened oldest first
  with every turn at a level before any reaches the next: whole → tool results clipped to their first
  and last 1,000 characters → tool results left out (tool inputs clipped). The least shortening that
  fits is found by bisection over the 2n+1 states, sizes monotone by construction (a level never
  longer than the one before). Taken one level shorter than opencode: no `USER_ONLY`/`OMITTED`
  level — a turn is never dropped from the summary input, so "never a truncation" still holds of what
  the summary covers; too long even then is the failure it always was. No shrink-step retries
  (0.85 → 0.35) on a refused summary call: the forced path already lifts the measured ratio from the
  refusal, so the form is chosen on a lower bound — a refusal of the summary call stays a failed
  attempt. The run's transcript is untouched (clipping is the summary call's input alone); the event
  says `summaryInput: 'messages' | 'text'` with `clipped`/`omitted` turn counts. Head and tail, not
  pi's head only: a tool result's end is where its error, its count or its last row is.
- **Evaluated, not adopted for the normal path.** Pruning old tool outputs in place (older opencode's
  `prune`, gone in `b60984d`): it rewrites the cached prefix on every prune, so each turn after one
  pays input for the whole transcript again — the opposite of a prefix cache. pi's summary input
  ([`e12dbfc`](https://github.com/badlogic/pi-mono/tree/e12dbfc9299049dc2e7a974612fec32001a7ba8a),
  `serializeConversation`, results cut to 2,000 head-only, always as text): a separate request that
  reads no cache. Ultimate sends the messages form whenever it fits and falls back only when not.
- **Known limits.** On the chat-completions wire an agent with `tools: []` offers only `respond`, which
  is then forced (`tool_choice`), so its summary call answers no text and the run falls back; and the
  estimate is ~4 characters a token until the first turn reports, which is why `at` defaults below 1. Not per run (`limits()`), not
  in `describeAgents()`.

## Evals, retrieval, fix lines

The full wording of the rules `packages/ai/CLAUDE.md` now states in brief (moved 2026-10-11, when the
page reached its size ceiling).

- **No fix line may name `x ai`** (planned). An eval is selected with `x test eval --filter <name>`;
  `eval-errors.test.ts` asserts every `x test <word>` is one of the six types.
- Every eval result carries the prompt hash. An eval gates on the DROP from its recorded baseline,
  mean AND per case, both sides rounded as the baseline is written (`X_EVAL_BASELINE_MISSING` /
  `X_EVAL_BASELINE_INVALID`). `baseline` is `import.meta.resolve('./…')`. Every prompt is named by an
  eval (`X_EVAL_MISSING`). `ULTIMATE_EVAL_RECORD=1` records; a deliberately-worse test calls `run`,
  never `assert`; `x verify` with the flag is `X_EVAL_RECORDING` and runs no eval.
- Retrieval is hybrid by default; no vector-only path. **`chunk()` hard-wraps**, the overlap
  carry stops at `buffer.length - 1` and yields to a next unit it does not fit beside (no chunk over
  `size`); `metadata.source` is written AFTER the caller's spread. `VectorStore.prune` is required.
- **A store with no tenant bound, read or written inside a request whose actor has an `orgId`, is
  `X_VECTOR_UNSCOPED`** (`assertTenantBound`, both stores, every read and every write — `upsert`,
  `prune`, `delete`; writes since audit round 2, 2026-11-17, when an unbound delete reached every
  org's rows sharing the id). `scope: UNSCOPED`
  (`crossTenant: true`) is the named opt-in; an omitted scope is `UNBOUND`.
- `postgresVectorStore()` is the only production vector path (pgvector + FTS in the app's Postgres);
  `memoryVectorStore()` enforces the same envelope. **`pg-vector.live.test.ts` refuses to skip** on a
  Postgres without the extension (CI uses `pgvector/pgvector:pg17`).
- The distance ordering lives in an ascending raw subquery (the only shape hnsw answers), pinned by a
  plan assertion. hnsw scopes after the scan — assert rows, never the node; `analyze` after a backfill.
- Tenant and policy filters are in SQL on every statement (`conditionsSql`), on BOTH fusion halves.
  `(tenant, id)` is the primary key. `scoped()` only TIGHTENS (`X_VECTOR_SCOPE_WIDENED`). Metadata is
  bound `::text::jsonb`.

## Bounds and budget

The full wording of the rules `packages/ai/CLAUDE.md` now states in brief (moved 2026-10-11).

- **Every numeric option is screened; `??` is not the screen** (`finiteOption`/`finiteCount`;
  `bun run finite-bounds` is the ratchet, blind to a required option, a default parameter and a
  cross-field product). **`maxTokens` is the worst**: it IS the budget's pre-flight estimate, and a
  `NaN` switches every ceiling off — the gateway, `registerModel` (`maxOutput`) and `llm()`/`agent()`
  (at DECLARATION) each screen theirs.
- **A bound is screened under the key the DECLARATION uses** (`budget.tokensPerRun` in `limitsOf`
  before the ledger's `request`; `retrieve()`'s own `k`; `remoteEmbedder()`'s `maxResponseBytes`).
- A per-call budget `derive`s from the ambient ledger and only TIGHTENS. **A derived ledger reports
  back up the chain** (every debit on every ancestor; `reserve` checks each `request` scope); the
  STORE is written once, by the ledger the call was made on.
- **`reserve` debits, then checks — never a read-then-write across an `await`.** The store's scopes
  go through `BudgetStore.take(key, tokens, limit)`: REQUIRED, atomic (never `spent` + `add`). A
  refusal at a later scope gives back what the earlier ones took.
- **The store is touched only for a scope whose ceiling is DECLARED** (`takeScope`, `meteredKeys`).
  `memoryBudgetStore()` has no window and no eviction (a ceiling bypass); a zero counter is deleted.
- **`llm()`, `agent()`, `hive()` root as `currentBudget() ?? gateway.callLedger(budgetKeysFor(ctx.actor))`**
  — the gateway's ceilings, keyed `actor:<kind>:<id>` / `org:<orgId>` (none for an empty org).
  `callLedger` is required on `Gateway`; `hive()` asks `installedGateway()`.
- **`BudgetStore` is where `actor` and `org` live; the default is per PROCESS**
  (`providerGateway({ budgetStore })`). `add` takes a negative `tokens` for a release — a store that
  clamps at zero leaks the ceiling.
- Cost is `Money` (integer minor units), rounded **up**. A budget throws `X_AI_BUDGET_EXCEEDED`
  **before** the provider call. Never truncate. List price over-reserves (no introductory prices).
- **`Gateway.stream` routes BEFORE it reserves**, and `settled = true` comes after
  `await ledger.record(...)`.

## Models and providers are the app's

The full wording of three rules `packages/ai/CLAUDE.md` now states in brief (moved 2026-10-11).

- **Apps bring their own models and providers (M12, 25.0.0): no vendor choice, no vendor data.** No
  default model, no catalogue row, no id list ships; the registry starts EMPTY and `resetModels()`
  empties it. A model resolves declaration → prompt → `Gateway.defaultModel` through `resolveModel`
  / `modelForCall` only; none is `X_AI_MODEL_UNRESOLVED` naming all three (with no gateway and nothing
  declared, `X_AI_GATEWAY_MISSING` — the third place does not exist yet). `vendor-neutral.test.ts`
  proves it in a fresh process; no fix line names a vendor id.
- **`ModelId` is `string`; the catalogue is an open registry** — `modelSpec(id)` refuses an
  unregistered id (`X_AI_MODEL_UNKNOWN`, fix `registerModel(…)`) at `costOf`, the budget estimate and
  the body builders, before a socket or a reservation. **Re-registering REPLACES the spec and keeps
  its rung** (negotiated rates). **Registration order is the ladder within a `family`**, read only by
  `moreCapableThan`, over the APP's rows; `X_LLM_REFUSED`'s fix names a rung ABOVE or nothing.
- **Every provider serves the app's list**: `anthropicProvider({ models })` / `openAiProvider({ models })`
  require a non-empty one (`X_AI_REQUEST_INVALID`); `echoProvider().models` reads the registry. **No
  provider has a model of its own**: a direct call naming none is `X_AI_MODEL_UNRESOLVED` from all three.

## llm() invariants

The full wording of the rules `packages/ai/CLAUDE.md` now states in brief (moved 2026-10-11).

- **`llm()` returns an `action`**, never a ninth primitive; it adds only the model half: render the
  prompt, project `output` into the one `respond` tool, reserve the budget, consult the semantic cache.
- **A non-object `output` is wrapped in `{ value }` and unwrapped** (`respond.ts`) — a tool's input is
  an object; never refused, because `.stream()` serves `output: t.string`. `parseJsonish` is two
  `indexOf` scans, never a backtracking pattern.
- `src/index.ts` re-exports `t` from `@ultimat3/schema` **verbatim** (`index.test.ts`).
- One repair turn, then `X_LLM_OUTPUT_INVALID`. A refusal (a 200 with no answer) is `X_LLM_REFUSED`
  before the parse, carrying `stopDetails.category`; a truncated turn is `X_LLM_TRUNCATED` before
  the schema AND before any tool runs (a cut `respond` reads `{}`).
  The gateway never caches a refusal.
- **Semantic scopes are separate cache INSTANCES**; the instance key carries the prompt hash AND
  `ctx.locale` (in the unconditional half). **The default scope is the calling ACTOR**
  (`JSON.stringify([actor.kind, actor.id, actor.orgId ?? null])`); `scope` receives
  `{ input, ctx }`; widening is `scope: () => 'global'`. The instance map is bounded
  (core's `MAX_CACHED_FORMATTERS`).
- `cache.invalidates` is not on `llm()`: a `SemanticCache` is not a `CacheTier`. Version bump + `ttl`
  is the invalidation.
- The gateway is ambient (`configureAi`); absent at call time is `X_AI_GATEWAY_MISSING`, never a
  default provider.
- **`llm()` forwards `ctx.signal`** onto `GenerateRequest`; `.stream()` inherits it.
- **`.stream()` is the SAME action**, marked with an ambient sink: UNVALIDATED text, then one `done`
  with the validated value; no repair turn (`X_LLM_STREAM_INVALID`), no `respond` tool; budget
  reserved before the provider, reconciled at `done`. LAZY.
- **`configureAi({ redact })` is the one seam between `vars()` and the provider**; a `Secret` in
  `vars()` is `X_AI_PROMPT_SECRET` regardless. The `llm.redacted` span attribute records it.
- **Fallback is across PROVIDERS serving one model, never across models**; `GenerateResult.provider`
  is stamped by the gateway and put on the span as `llm.provider`. *Superseded 2026-11-15:* across
  models through a declared `fallbackModels` — see
  [Model fallback and provider parameters](#model-fallback-and-provider-parameters-2026-11-15-plan-101-slice-06-a1).
- Server-side `fallbacks` (beta) are never sent — the stable `2023-06-01` surface only.
- **A slot inside a tag pair is DATA** (`prompt-fence.ts`, #689): `render` breaks, in the ASSEMBLED
  prompt, every fence closer a fenced value wrote any character of (never per value: two slots can
  each hold half) — never deletes, never touches a template-only closer. The
  fences are read once at `definePrompt`; no hash moves.
- `definePrompt` refuses a re-registered version whose hash moved; the hash is over core's
  `canonicalJson`; an absent schema hashes as `''`.

## `openAiProvider()` wire rules

Moved out of `packages/ai/CLAUDE.md` for its ceiling (2026-11):

  - `max_completion_tokens`; `role: 'system'`; `stream_options: { include_usage: true }` and an
    ESTIMATE when usage never arrives; subtract `cached_tokens` from `prompt_tokens`;
  - no code of its own (a media refusal is the shared `X_AI_CONTENT_UNSUPPORTED`);
    `AiTransportError` takes the provider's `envVar`; the key is revealed late,
    never stored, scrubbed from `detail`.

## Moved out 2026-11-03 (plan 101 wave 3, the `CLAUDE.md` ceiling)

Provider prompt caching, as the agent notes stated it:

- **`GenerateRequest.promptCache` is the one switch; what it sends is a ROW in `PROMPT_CACHE_RULES`**
  (wire, host, model prefix → marks, session carrier), never an `if`. An unnamed endpoint gets
  NOTHING. At most 3 `cache_control`, a caller's own counted first (cap 4), never on a blank text
  block; never a `provider` routing object.
- **`agent()` defaults `'auto'`, `llm()` `'off'`.** The stable system part (`prompt.system` +
  `system().stable`) is sent FIRST; the mark follows the tail. The hint is not in `promptCacheKey`.
- **Usage**: chat-completions `prompt_tokens` INCLUDES read and written tokens; both are subtracted,
  clamped. A budget debits all four counters; the estimate prices a WRITE only where a provider
  would mark (`marksPromptCache`), at the dearer rate.
- **`maxRepeatedToolCalls` compares calls AND results over cycles of 1–3 turns**; `deadlineMs` has no
  default and rides the request's AND each tool's signal; both stops are `terminal`
  (`errors-retry.ts`).

## Moved out 2026-11-03 (plan 101 wave 4c, the `CLAUDE.md` ceiling)

- **`openAiProvider()` is a FORMAT, not a vendor** — `baseUrl`, `auth`, `headers` are the
  differences; never a second class per vendor:
  - structured output is the `respond` tool, never `response_format`; `tool_choice` names the tool
    only when the request offers exactly one and the row is not `forcedToolChoice: false`;
  - `strict: true` only when `satisfiesStrictMode` says the schema qualifies;
  - tool-call deltas merge by `tool_calls[].index`, a differing `id` starting a new call; calls are
    read at `end()` (`[DONE]` or socket close), never at the finish reason; `isComplete()` accepts
    `[DONE]` or a finish reason, except `[DONE]` with pending tool fragments, which is refused;
  - the rest: [history](../../docs/history/ai.md#openaiprovider-wire-rules).
- **`hive()` is a fan-out action** (`PRIMITIVE_FACTORIES`): `HiveResult` is a SCHEMA from the
  member's `output`; three arms (`ok`/`failed`/`skipped`) and three counters; `members` in SPLIT
  order with `index`; the hive never names an actor; no hive budget code; a member's throw goes
  through `discloseFailure` (`HIDDEN_MEMBER_CAUSE`);
  `skipped` reasons `SKIPPED_ABORTED` / `SKIPPED_NO_INPUT`; `onMemberError` is required;
  `concurrency` 4, `minMembers` 2 (a below-floor split runs serially); an empty split is
  `X_HIVE_EMPTY`; an aborted `ctx` is `X_ABORTED`.
  - **A 5xx code's cause reaches the model only when core's `hasPublicCause` allows it** (status from
    `@ultimat3/http`'s `statusFor`) — else `CODE: HIDDEN_TOOL_CAUSE`, plus a branded `callerFix`. The
    same verdict a problem document and `@ultimat3/mcp` give, from `failure-disclosure.ts` — the
    rule a hive member's `reason` follows too. Never a second copy. A tool's shown fix is its
    `callerFix`, if branded (`tools.ts`). One widening, for an
    `inProcess` tool only (`discloseOwnFailure`): a branded error under a code with NO declared
    status is shown as `{ error: { code, cause, fix } }`; `discloseErrors: false` opts out.

### The agent arm of `defineEval` (2026-11, plan 101 slice 27)

`X_EVAL_MISSING` required an eval for every prompt, agents' included, and `runEval` sent the rendered prompt in one request with no tools — so an agent's template ("answer through the respond tool") was scored in a request that offered none, and the number described something the agent never ran. Three adopters had built around it (183 LOC of harness; a comment naming the limit; 30 tool-selection eval files). The agent arm runs `agent.run()` per case under an eval-private async scope that carries the gateway `assert` was handed and the tool doubles; `aiGateway` reads it, `runLlmToolCall` resolves the doubles. Decisions: one `defineEval`, never `defineAgentEval`; an undoubled call throws (scoring it 0 would let a recording accept a case that reached a real tool); any other failure scores 0 so a loop or `X_AGENT_MAX_TURNS` is a regression, not a crashed suite; no `maxTokens` on the agent arm (the agent's declared ceiling is part of what is measured); harvesting production failures stays the app's script (`transcriptOf`); no cassette (`90-deferred.md`). The baseline key stays the prompt hash, so a model change is a new prompt version.

### `onCheckpoint` (2026-11, plan 101 slice 27)

A worker that dies mid-run throws nothing, so `transcriptOf(error)` had nothing to carry and the
next attempt re-bought every turn and re-ran every tool. Two adopters built the store-and-resume half
beside the framework (310 and 776 LOC). Decisions:

- **A hook, not an option.** `onCheckpoint(event, { input, ctx })` after a turn's tool results or
  its correction land, before the next turn is bought; never after the answer (`.run()` returns
  that handle). `args` because where a handle lives is the app's row, and the event alone cannot say
  which row; no `agentJob({ checkpoint })` store.
- **The same handle.** Sealed by `sealTranscript`, so a tampered or cross-tenant copy is refused by
  the existing screen and resume is the existing `.continue()`; `maxTurns`/`tokensPerRun` count on
  from it, a compaction's rewrite and its signed count are in the next checkpoint.
- **Paid only when declared** (`sealTranscript` over 1.9M characters averages 10.6 ms). Awaited; a
  throw fails the run, as `onTurn`'s does — a checkpoint that silently stopped reads as one that works.
- **The limit, stated.** A worker dying DURING a tool batch re-asks the model for that turn, so those
  tools may run again: at-least-once still binds; the replay shrinks from the run to one turn. No
  store of open tool calls — the screen refuses an unanswered `tool_use` by design.

### Moved out 2026-11-06 (plan 101 slice 27, the `CLAUDE.md` ceiling)

- **An eval never runs a real tool.** Inside the eval scope `runLlmToolCall` answers a call with the
  eval's double, outside its `try`; no double is `X_EVAL_TOOL_UNDOUBLED`, rethrown by the eval (a
  misdeclared eval, never a 0). Any other failed agent run scores 0 and records its code. The scope
  is not exported: no public override of `agent({ tools })`. An agent eval needs a registered agent
  (`agentFactsOf`); a `named()` twin is refused (`X_INVARIANT`).

### Prompt-cache rows a provider declares (2026-11, plan 101 slice 39)

- **Why.** `PROMPT_CACHE_RULES` names four hosts; anything else gets nothing. Right as a default —
  a field a self-hosted server never heard of can be a 400 — but it left no way to state what the
  app knows: `promptCacheRule('openai', 'https://llm.internal/v1', 'family/x')` answered `none`, so
  a company gateway fronting a marking family paid full price for its prefix every turn, and a
  proxy on the Messages wire that rejects `cache_control` had only `promptCache: 'off'` per call.
- **A row on the provider, not a second switch.** `GenerateRequest.promptCache` asks WHETHER to
  cache; `anthropicProvider({ promptCache: { rules } })` / `openAiProvider(…)` say how THIS
  endpoint is told. A row is `{ model, marks, session }` — no `wire`, no `host`: the provider is
  both. Precedence: the provider's rows (first match by model prefix), then the table, then
  nothing. One lookup, `promptCacheRule(wire, baseUrl, model, rows)`, read by the body, the
  session header and `marksPromptCache` alike, so the budget reserves the write rate exactly where
  a mark is sent.
- **Screened at construction** (`prompt-cache-rows.ts`): a mark or session carrier the wire
  cannot speak (`parts` or a session on the Messages wire, `blocks` on chat-completions) is
  `X_AI_REQUEST_INVALID` at boot, never a 400 on every hinted call.
- **Out: a longer TTL.** `CACHE_MARK` is the 5-minute rate `costOf` prices; a 1-hour mark needs a
  price row first. Both reference agents below send one.

### What other agents do: caching and compaction, compared (2026-11-06)

Read from source, not run: [sst/opencode `b60984d`](https://github.com/sst/opencode/tree/b60984d68ad959524bd1036b00d6ebf8f473fd07)
(`packages/ai/src/cache-policy.ts`, `packages/core/src/session/compaction.ts`,
`packages/core/src/plugin/provider/prompt-cache-key.ts`),
[badlogic/pi-mono `e12dbfc`](https://github.com/badlogic/pi-mono/tree/e12dbfc9299049dc2e7a974612fec32001a7ba8a)
(`packages/ai/src/providers/compat-schema.ts`, `packages/coding-agent/src/core/compaction/`,
`cache-warmer.ts`), [OpenHands/software-agent-sdk `8dc712f`](https://github.com/OpenHands/software-agent-sdk/tree/8dc712f618c01d730c453a87a8a3969859c53e69)
(`openhands-sdk/openhands/sdk/context/condenser/llm_summarizing_condenser.py`).

| Question | opencode | pi | OpenHands | Ultimate |
|---|---|---|---|---|
| Who decides how an endpoint is told to cache | route allowlist + model-id heuristics; a declared `compatibility.cacheFormat` overrides both | auto-detected from provider and URL; per-model `compat` (`cacheControlFormat`, `sessionAffinityFormat`, `promptCacheKeyMode`) overrides | the LLM layer | `PROMPT_CACHE_RULES` by wire, host, model prefix; a provider's `promptCache.rules` overrides (this slice) |
| Breakpoints (Anthropic) | last tool, first and last system part, tail message (cap 4, a caller's own counted first) | system, last tool, last message | — | stable system block + last block of the last two messages (3; a caller's own counted first, cap 4) |
| Gemini / OpenAI behind a gateway | no marks (Gemini reads only the last; a tail mark is a write per step) | no marks | — | no marks (`none` rows) |
| TTL | `5m`/`1h`/`24h` per request | long retention per model | — | 5 minutes only, the rate `costOf` prices |
| Compaction trigger | reserve `max(16k, 15%)` of the window, or a configured buffer | `window − 16,384` reserve | event count or token limit | `at` 0.8 of `window − maxTokens`, on the estimate scaled by the measured ratio |
| What is kept verbatim | the newest `keep` tokens | the newest ~20k tokens, cut at a user or assistant message, never a tool result | the first `keep_first` events | the first message (the task) and `keepTurns` whole turns |
| Summary request and the cache | the whole conversation unchanged + one instruction, to read its cache | a separate summarisation request | a separate summarisation request | the run's own request up to the cut + one instruction, same tools, system and session |
| On a provider's "too long" | shrink steps 0.85 → 0.35; history re-sent as TEXT, oldest exchanges shortened first (tool outputs clipped to 2k head+tail, then removed, then user text only) | — | hard reset, context scaled 0.8, up to 5 retries | one forced compaction — its summary call as text, shortened as opencode's, when the messages do not fit — then `X_AGENT_CONTEXT_EXHAUSTED` |
| Tool output in the summary input | clipped per level | 2,000 characters, head kept | — | whole when the messages form fits; else text, clipped to 2,000 (head + tail), then left out, oldest first |
| Old tool outputs pruned in place | no (pruning would rewrite the cached prefix every turn) | no | observation masking is a separate condenser | no — the prefix stays byte-identical until a compaction |
| Cache warming | — | refresh before expiry when the expected saving is ≥ $0.05 | — | no |

- **Adopted:** the endpoint fact as a row on the provider (both opencode and pi let a declaration
  outrank detection — this slice). **Already the same:** never marking Gemini/OpenAI through a
  gateway; the summary call reusing the run's prefix (opencode's shape); a caller's own marks
  counted against the cap; no in-place pruning of old outputs.
- **Not adopted, with the reason.** A tool-definition breakpoint: tools precede the system prompt,
  so the stable-system mark already covers them, and an agent's stable system part does not change
  between runs. A 1-hour TTL: a price row first. Cache warming: a speculative billed call no
  request asked for — an app can schedule one as a job. A Qwen-on-OpenRouter row (opencode marks
  system + tail for `qwen/`): unverified against OpenRouter's page here; an app declares it as a
  provider row.
- **Adopted after (2026-11-06):** opencode `b60984d`'s overflow fallback — the summary call's
  turns re-sent as text, oldest tool outputs clipped to 2,000 characters (head + tail), then left
  out — in `agent-compact-request.ts` / `agent-compact-text.ts`; it lifts the limit that the forced
  summary call could overflow too. Record: [Auto-compaction](#auto-compaction-2026-10).

## Moved out for plan 101's wave 9 (`As of 2026-11-06`)

Verbatim from [`packages/ai/CLAUDE.md`](../../packages/ai/CLAUDE.md), which keeps each rule in one line and points here.

### `mcp` is the same tier (the tool projection)

`mcp` is the same tier, so the LLM-tool projection is restated structurally in `tools.ts`, never
imported: same contract, same *decision* (`isMcpExposed` from `@ultimat3/core`, never a local
`=== true`), same NAME (`action.name` verbatim, never derived) and the same TOOL —
`asProjectableAction` and mcp's `primitiveFromAction` are two copies the tier table forces, held
equal by `scripts/ai-mcp-tool-parity.test.ts` (name, description, exposure, the whole input schema
incl. `tool-idempotency.ts`'s reserved `idempotencyKey`, the policy verdict, the replay). A field
one adds, the other adds.

### One breaker per provider

`failed()` fires once per exhausted pass; a coded
  throw settles through the breaker's `judge` (a caller's abort gives the probe back); a
  non-retryable failure is `succeeded()`. Every settle carries the `admit()` ticket, so only the
  probe closes or frees a half-open breaker. A stream takes the first admitted provider and records
  on its first chunk or throw (`gateway-breaker.test.ts`).

### Apps bring their own models and providers (M12, 25.0.0)

- **Apps bring their own models and providers (M12, 25.0.0): no vendor choice, no vendor data.** The
  registry starts EMPTY; a model resolves declaration → prompt → `Gateway.defaultModel`
  (`resolveModel` / `modelForCall`), none is `X_AI_MODEL_UNRESOLVED` (no gateway at all:
  `X_AI_GATEWAY_MISSING`). `vendor-neutral.test.ts` proves it; no fix line names a vendor id.

### The reasoning controls are PER MODEL

Adding a model is a row the app
  registers. `disableThinkingUpTo: 'never'` refuses `thinking: 'disabled'` at every effort;
  `disabledThinking: 'between_tools'` is the wire spelling of the same declaration
  (`model-rules.test.ts`, over the fixture rows).

### `agentJob()` composes `job()`

No result is kept: wrap an ACTION that runs the
  agent and writes, target bound from its input — never a model-aimed write tool; every write
  idempotent (unenforceable). **`actor`** re-resolves who it acts FOR each attempt (a served worker:
  ANONYMOUS) via `impersonate`; off-tenant is TERMINAL `X_JOB_TENANT_MISMATCH`.

### `.run()`/`.continue()` are the SAME action

The handle is SIGNED (`sealTranscript`: the
  cursor secret, own label) and bound to agent, model, tool names and `orgId`; screened before
  anything is loaded. `maxTurns`/`tokensPerRun` are cumulative — the remainder is the ceiling,
  NEVER a ledger debit. A failure seals an updated handle onto the error (`transcriptOf`);
  `onCheckpoint` gets one between turns, sealed only when declared.

### Media blocks are screened once

—
  malformed is `X_AI_REQUEST_INVALID`, untakeable (role, the row's `input`, the wire) is
  `X_AI_CONTENT_UNSUPPORTED`; never dropped, never approximated (`provider-parity-content.test.ts`).

### `compact` (the summary call)

: the summary call is the
  run's own request up to a cut BETWEEN turns (the cached prefix, same session), billed, not a turn;
  system, tools, kept turns byte-identical; failed → whole, or `X_AGENT_CONTEXT_EXHAUSTED`, never
  truncated ([why](../../docs/history/ai.md#auto-compaction-2026-10)).

### Both wire formats answer the same question the same way

: an in-band
  `error` in a 200 throws (`throwInBandError`); a `refusal` detail forces `stopReason: 'refusal'`; a
  tool call's `input` is parsed (`parseToolArguments`); the credential is scrubbed from `detail`.

### `ModelId` is `string`

Re-registering REPLACES
  the spec and keeps its rung; registration order is the ladder within a `family`
  (`moreCapableThan`); `X_LLM_REFUSED`'s fix names a rung ABOVE or nothing.

### `temperature`/`seed`

—
  else left out (never refused; `llm.sampling.ignored`); no `seed` on the Anthropic wire; in
  `promptCacheKey` only when set.

### `embedBatched` and `remoteEmbedder()`

One `remoteEmbedder()` for every vendor; vectors L2-normalised; a wrong width is
  `X_VECTOR_DIM_MISMATCH`.

## Provider prompt caching, as it stood (moved 2026-11-12, sweep 11)

One switch (`GenerateRequest.promptCache`), `promptCacheRule`: provider rows, then `PROMPT_CACHE_RULES`, then nothing. An app's own endpoint is a row ON ITS PROVIDER (`promptCache: { rules }`, `ProviderCacheRow`, first match wins), screened at construction against the wire (`prompt-cache-rows.ts`, `X_AI_REQUEST_INVALID`); `agent()` defaults `'auto'`, `llm()` `'off'`.

## Model fallback and provider parameters (2026-11-15, plan 101 slice 06 A1)

**What changed.** The rule was "fallback is across PROVIDERS serving one model, never across
models", and the stream comment said fallback "belongs to `generate` alone". The reason was sound
for an *automatic* swap: it changes what answered, what it cost and which eval baseline the answer
belongs to, and no one asked for it. Two adopters then wrote their own routing layers (about 4,500
and 1,950 LOC) to get exactly that swap, outside the gateway, so outside its budget, breaker and
meter. The gateway refusing the job had not stopped the swap. It had only made the swap unbilled
and untraced. So the swap moved in, on terms that keep the original objection answered:

- **Declared, never automatic.** Only a request's own `fallbackModels` (on `llm()`, `agent()` or a
  raw `GenerateRequest`) is walked. Absent, nothing changed: no attempt span, nothing stamped. The
  refusal's `alternative` is still a fix line for the declaration, never a runtime swap.
- **Visible.** `GenerateResult.fallbacks` names each failed model, its class and cause. The
  caller's span is the one parent, with an `ai.model.attempt` child per model
  (`gen_ai.request.model`, `ultimate.llm.fallback.index`, `ultimate.llm.fallback.reason`).
- **Billed per attempt.** Each model reserves its own estimate and settles on its own ledger
  entry. The run meter counts a failed model as an `unsettled` attempt: it was started and its bill
  is unknown, the same rule as any transport failure. It is never counted as free. An answer from a fallback model is
  billed at **its** price, apart (`RunMeter.below`, `pricedOn`), because a run's own usage is
  re-priced as one model and summing a fallback's tokens into it charged them at the primary's
  rate. A chain whose LAST model fails outside the class still counts every model, and the error
  is thrown as it stands. Each model a chain falls over FROM is reported, as it happens, to the run
  meter of the call in flight: `RunMeter.call` takes a thunk, so the call starts inside the meter's
  async context (`withAttemptSink`). A first cut kept the earlier attempts in a `WeakMap` keyed on
  the thrown error. A concurrency audit (2026-11-15) showed one object can reject two calls at once
  (`signal.reason` under one aborted signal), and the attempts went to whichever meter caught it
  first. Ambient per call, nothing is keyed on a value the call does not own.

**The class (`MODEL_FALLBACK_ON`).** A failure falls over only when it is a fact about the model's
hosts at this moment, never about the request: `rate_limited` (429), `overloaded` (529), `timeout`
(408, 504, `ETIMEDOUT`), `unavailable` (any other 5xx, a refused, dropped or unopenable socket,
every provider's breaker open). The verdict comes after the provider retry loop for that model ran
out, and only when **every** collected failure had a class. One 400 among them means the request
is the problem, and the next model is not asked. 409 and 425 are left out on purpose. Core's
`isRetryableStatus` retries them on the SAME host, because a concurrent writer or an early-data
handshake can resolve there. Neither says anything about the model, and the next model would meet
the same conflict. Also never: a refusal or a truncation (an answer), a budget refusal, an abort,
a model no provider lists (`app.config.ts`), and running out of `retry.timeBudgetMs`. That budget
is one clock for the whole chain. It is checked before every call after the call's first (the next
provider, the next model's first call), not only before a backoff wait. The same audit found a
model whose last attempt spent the budget still handed the call to the next model. A stream
checks it before falling over. The clock is injectable (`providerGateway({ clock })`), like
`sleep` and `random`.

**Streams fall over only before the first chunk.** The old argument was that a handshake retry
"cannot be told from replaying tokens the consumer already read". That holds once a chunk is out.
A throw from the FIRST pull handed the consumer nothing, so nothing can be duplicated. After the
first chunk the failure is thrown as it stands. Provider fallback on a stream is unchanged: the
first admitted provider per model.

**`providerOptions` is keyed by WIRE, not by provider name.** A provider name is the app's string,
so a bag keyed by it cannot be typed or checked before a request. A wire (`anthropic`, `openai`) is
the framework's closed set, so each bag is a typed interface and the key table is typed against it.
A key added to one without the other is a type error. The keys are the wire's own names
(`top_p`, `service_tier`), never a translated set, the same rule as content blocks. An unknown wire,
an unknown key, a wrong type or an out-of-range number is `X_AI_REQUEST_INVALID`. It is checked at
declaration (`llm()`, `agent()`), in the gateway for a raw call, and in each body builder for a
direct provider call. Each provider sends only its own wire's bag, so one request may carry both
when its chain crosses formats. A bag for a wire no configured provider speaks is not refused for
the same reason. The bag is in the response cache key (it changes the answer); `fallbackModels` is
not (each model's answer is cached under its own model). A run's own model inside its declared
chain is left out of the chain rather than refused (`declaredFallbacks`): `agent()`'s per-run
`model()` may pick one of them. A raw request naming a model twice is refused.

