# @ultimat3/auth — history

The reasoning moved out of [`packages/auth/CLAUDE.md`](../../packages/auth/CLAUDE.md) (plan 101,
slice 17 f, `As of 2026-09-23`), verbatim and under its original headings. A record of why, never
a current fact: the rules that still hold are in that file, and where the two disagree it wins.

## Non-negotiables

- **A policy NUMBER is screened at `defineAuth`, `As of 2026-08-26`** (`policy-numbers.ts`,
  `X_CONFIG_INVALID`). `session.absoluteTtlMs`, `session.idleTtlMs`, `session.idleSlideMs`,
  `password.minLength`, the two argon2 costs and every `rateLimit` number. Measured with `NaN` —
  what `Number(process.env.SESSION_TTL_MS)` answers when the variable is unset, and not nullish, so
  the spread over the defaults keeps it: `now >= NaN` is false, so a session idle since 2000
  reported `absoluteExpired: false` AND `idleExpired: false`; `password.length < NaN` is false and
  the two-distinct-characters rule is guarded by `length > 0`, so the EMPTY password was accepted.
  A rule whose comparison is false for every input is not a loose rule, it is no rule.

- **Every RUNTIME number this package bounds anything with is screened too, `As of 2026-08-26`** —
  `assertFiniteAuthCount` in `policy-numbers.ts`, one file for both halves. `jwks.ttlMs`
  (`now >= fetchedAt + NaN` is false, so a provider's key rotation is never refetched and every
  login against the new `kid` fails until the process restarts), the three OAuth legs' `timeoutMs`
  (`AbortSignal.timeout(NaN)` THROWS, and it is screened OUTSIDE each leg's `try` — inside it, the
  catch rendered an app config typo as the identity provider being unreachable), the limiter's
  `maxKeys` (`Math.max(1, Math.floor(NaN))` is `NaN`, so the sweep bounding a table half of whose
  keys are attacker-chosen never ran) and `mfa.drift`. **`drift` is the one that hangs**: it is a
  LOOP BOUND, not a comparison — `for (offset = -Infinity; offset <= Infinity; offset += 1)` never
  terminates, measured, synchronously, on the login path — and `NaN` makes the loop never run at
  all, so every correct code is rejected as if it were wrong. Editing `verifyTotp` with the screen
  removed WEDGES `mfa.test.ts` rather than failing it; mutate with the `NaN` case.

  **That sentence was false when it was written and four more sites closed it, `As of 2026-08-26`.**
  It named the options `defineAuth` resolves and the ones a *service* call takes, and missed every
  number a **cookie** or a **mailed link** is bounded by. `oauth.handshake.ttlMs` is the one that
  matters: `openHandshake`'s `now - issuedAt > NaN` is false, so a year-old sealed handshake — the
  state, nonce and PKCE verifier that ARE the callback leg's CSRF defence — opened and returned its
  verifier, while `handshakeCookie` wrote `Max-Age=NaN`, which is not `delta-seconds`, so the
  browser dropped the attribute and kept the cookie for the whole session. One number, both ends of
  the deadline, off together and silently. `session.cookie.maxAgeSeconds` is the same shape beside
  a `policy.absoluteTtlMs` that WAS screened; `kdf.maxConcurrent`/`kdf.maxQueued` are the second
  thing that WEDGES after `mfa.drift` — core asks `active < maxConcurrent` then
  `waiters.length >= maxQueued`, both false for `NaN`, so every `hashPassword` on the box parks in
  an unbounded queue nothing releases and login stops answering rather than shedding.

- **A number is screened ABOVE the write it feeds, not beside the arithmetic** (`As of
  2026-08-26`). `issueVerification` read `input.ttlMs ?? DEFAULT_VERIFICATION_TTL_MS[purpose]`
  straight into `new Date(now + ttl)` and threw a bare `RangeError` — `toISOString()` refuses an
  Invalid Date — on the line AFTER `putVerification` had already resolved. Two faults from one
  number: an uncoded throw out of the package, and a durable row whose expiry `consumeVerification`
  compares as `now >= NaN`, false for ever, i.e. a password-reset link that never expires. The
  write also upserts on `(purpose, identifier)`, so the failing call had destroyed whatever live
  token that address held on its way out. `verify.test.ts` asserts the ordering directly (no row
  written, no mail sent, the earlier token still redeemable) — moving the screen below the store
  call fails those three and leaves the coded-refusal case green.

- **The minimum is per option, and zero is usually legitimate.** `assertFiniteAuthCount`'s `min` is
  `0 | 1` because only the call site knows what zero MEANS, and picking `1` for tidiness is how a
  screen breaks a working deployment while every test still passes. `maxAgeSeconds: 0` is how a
  cookie is expired — it is what sign-out emits — and `{ maxConcurrent: 0, maxQueued: 0 }` is a
  gate that refuses every hash, which is how `password.test.ts` proves the unreadable-hash path
  burns the same KDF a wrong password does. Both take `min: 0`. A TTL takes `min: 1`, because a
  handshake or a mailed link that is already expired when it is issued is not a configuration.

- **A stored hash Bun cannot read is the generic failure, and it burns the same KDF** (`As of
  2026-08`). `Bun.password.verify` THROWS rather than answering `false` on an unsupported algorithm
  (a Django `pbkdf2_sha256$…` row: `UnsupportedAlgorithm`) or a malformed PHC string
  (`InvalidEncoding`), so `verifyPassword` catching nothing was two faults at once: a bare `Error`
  out of `login()` — a 500 where `loginFailed()`'s `X_UNAUTHENTICATED` belongs — and an enumeration
  oracle on exactly the rows that have not migrated off the legacy scheme, which is the normal
  state of a table mid-migration. `verifyAgainst` (`password.ts`) answers `null` there, and `null`
  joins the no-user branch, `''` with it. Nothing is logged: the algorithm of an unreadable hash is
  the same oracle one layer down. An `AuthError` out of the gate (`X_OVERLOADED`) is **re-thrown**,
  never folded into the failure — a shed is load, not a verdict. Supported-but-old stays a verdict:
  bcrypt verifies natively and `needsRehash` flags it, which is the rehash-on-login lever a legacy
  migration rewrites rows with, and `password.test.ts` pins both halves.

- The limiter's table is **bounded**, and the eviction order is part of the guarantee. `ipKey`
  mints one entry per source address, so half the keys are attacker-chosen and a spray from an
  IPv6 /64 is a fresh key per attempt. Every bucket carries `forgetAtMs` — window emptied *and*
  lockout expired, the instant it answers exactly as a missing one — and the sweep drops those
  for free. `policy.maxKeys` (`DEFAULT_MAX_AUTH_LIMIT_KEYS`) is the backstop, and a **live
  lockout outranks its own deadline** in the comparator: without that rank a spray recorded a
  second later sorts ahead of the account it just locked, and filling the table becomes a way to
  buy attempts back. Never reduce that sort to recency.

- **`AuthLimiter` is async on every member, and it declares the policy it enforces.** A
  synchronous signature is one no shared implementation can satisfy — a lockout that holds across
  replicas is a network round trip — so the interface the comment always promised was unreachable
  by construction. `defineAuth` resolves the app's declaration and compares it against
  `limiter.policy`, once, in `assertAuthLimiterPolicy`: a per-process limiter under
  `scope: 'shared'` is `X_AUTH_LIMITER_NOT_SHARED`, and different `maxAttempts`/`windowMs`/
  `lockoutMs` is `X_AUTH_LIMITER_POLICY_MISMATCH` — both at boot, never at the first spray.
  `maxKeys` is **not** compared: it bounds one process' table, so a shared limiter has no opinion
  on it. The point is that `Auth.rateLimit` is what an operator reads as "what this deployment
  enforces", so an injected limiter may not quietly enforce something else. Nothing here reads the
  environment to guess a replica count.

- **`postgresAuthLimiter` is the shared limiter, and a row per FAILURE is what makes it correct**
  (`As of 2026-08`). `assertAuthLimiterPolicy` refused a per-process limiter under
  `scope: 'shared'` and there was nothing else to pass, so the declaration was unsatisfiable while
  `x new` scaffolds `replicas: 2`. A counter column plus a window end would have been a FIXED
  window — `maxAttempts` at the end of one window and `maxAttempts` again at the start of the next,
  twice the declared allowance under the same declared numbers, on the credential path — so
  failures are rows and the count is `at_ms > now - windowMs`. The insert and the count are two
  statements, never one CTE: every CTE in a statement reads that statement's snapshot and cannot
  see the row being written beside it, so the lockout would fire one attempt late. **Two statements
  is also why the insert takes `pg_advisory_xact_lock` on the key** — `PgExecutor` accepts a
  transaction handle, so two OUTER transactions each counted committed rows plus their own, both
  read one short of `maxAttempts`, and both committed: three failures and an open account. The lock
  parks the second transaction's insert until the first commits, so its count runs against a
  snapshot that holds the first's row. Autocommit pays one no-op and no extra round trip; the
  guarantee is READ COMMITTED, because a snapshot-isolated outer transaction pins its count at
  transaction start and no lock can undo that. `auth.ts` records account → ip → org in that fixed
  order, which is what keeps two concurrent sign-ins from taking two of these locks in opposite
  ones. `greatest` on the lockout upsert EXTENDS and never shortens — two replicas do not share a
  clock, and the one that lags must not be able to bring a live lockout forward. `PgExecutor` is
  declared structurally
  even though this package already depends on `@ultimat3/db`: the connection is the HOST's, so the
  limiter takes the pool the boot opened rather than opening a second one.

- **`configureAuthLimiters` is the HOST's install point and it takes a FACTORY, not a limiter**
  (`As of 2026-08`). `defineAuth({ limiter })` is still the app's, and it still wins; what was
  missing is that `postgresAuthLimiter` shipped with **nowhere a host could install it from**.
  `defineAuth` is the APP's call and the app does not know which pool this process opened —
  `@ultimat3/cli`'s `startServices` resolves that long before `loadApp` imports a single app
  module — so a scaffolded app got a per-POD lockout while `x new` scaffolds `replicas: 2` and
  `docker/helm` runs three: `maxAttempts × N` guesses per account, and a lockout one replica
  established invisible to the rest.

  A **factory** because the boot cannot know the app's numbers. `assertAuthLimiterPolicy` compares
  what a limiter enforces against what the app declared, so a limiter built at boot on
  `DEFAULT_AUTH_RATE_LIMIT` is `X_AUTH_LIMITER_POLICY_MISMATCH` for every app that tuned one. The
  factory is called with the RESOLVED policy, once per bucket, so the two halves cannot disagree —
  and the comparison still runs on what comes back, so a factory that ignores its argument is
  refused exactly as an injected limiter is. Precedence: `config.limiter` → the installed factory →
  `createAuthLimiter`. `installedAuthLimiter` is deliberately NOT in `src/index.ts`, for the reason
  `registerJob` is not in `@ultimat3/jobs`': a second caller building limiters out of band is a
  second answer to where failures are counted.

  `purgeAuthLimits()` is the other half, and it exists because `PostgresAuthLimiter.purgeExpired()`
  had **no caller anywhere** — every failure row and every dead lockout was kept forever. It sweeps
  only the **widest** window among the limiters the factory built: they all write the same two
  tables, so a sweep measured on a narrower window deletes failures a wider limiter is still
  counting, which is a sprayer buying attempts back from the cleanup job. No `nowMs` argument —
  a limiter built through the seam holds the clock its host handed it, and that is the clock every
  `at_ms` in those tables was written from. `AuthLimiter.purgeExpired` is OPTIONAL so
  `createAuthLimiter` can keep bounding itself; a limiter with no table declares nothing.
  **What the seam RETAINS is one limiter per window, `As of 2026-08-23`** — a `Map` keyed by
  `windowMs`, because the widest window is the only thing a purge reads. It was a list appended to
  on every `installedAuthLimiter` call, two per `defineAuth`, trimmed by nothing: a process that
  redefines auth (`x dev`'s reload, a test file, a host building one `Auth` per app) held every
  limiter it ever built and the store behind each. `installedLimiterCount()` is the only
  observation of that growth — a purge sweeps exactly one limiter however many are held — and it
  is not exported from `src/index.ts`.

- **`normaliseEmail` is the ONE normalisation, it lives ABOVE the `AuthAdapter` seam, and no
  adapter may fold case** (`As of 2026-08`). `MemoryAdapter` lowercased and trimmed on both
  `findUserByEmail` and `createUser`; `BuiltinAdapter` issues `where email = $1` against a plain
  case-sensitive `text ... unique`. Two adapters, two answers to "does this account exist" — and
  `oauth-login.ts`'s `resolveUser` normalised nothing at all, carrying the provider's display
  casing straight through. So a provider sending `Ada@Example.com` linked the existing account
  under `x dev` and minted a SECOND one in production, at an address `login()` (which lowercases)
  could then never reach; a later `register()` at the lowercase spelling made a third. Every door
  now normalises before the adapter sees the address — `register`, `login`, `profileEmail` in
  `oauth-login.ts`, and `accountKey`, which must key the same way or one address buys a fresh
  lockout budget per spelling. `adapter-parity.test.ts` (31.0.0: `authAdapterConformance`, `@ultimat3/testing/conformance`) pins both adapters in one test, the shape
  `jobs/driver-parity.test.ts` established; `MemoryAdapter` normalising again is a failing test.
  Trim and lowercase only: stripping a `+tag` or a gmail dot MERGES two addresses a person kept
  apart, which is takeover between colleagues at one domain.

- **`json.ts` owns `isRecord` and `decodeJwtSegment`, and this package holds no second copy.**
  `isRecord` was declared six times here and the base64url-JSON-payload decode three
  (`jwks.decodeJwtHeader`, `id-token.decodeSegment`, `workload.verifyWorkloadToken`). All six
  agreed that an array is not a record, which is the fact that matters: on a decoded JWT payload
  the check is what gates every claim read after it, and `JSON.parse('[]')` narrows to
  `Record<string, unknown>` without it. One declaration means one place for that to be true.
  `decodeJwtSegment` answers `null` for all three failures — not base64url, not JSON, not an
  object — because each caller has its own coded refusal to raise.

- PKCE is not provider-dependent. `OAuthProvider.usesPkce` is the literal `true`, not `boolean`,
  so `usesPkce: false` is a type error rather than a comment — and there is no
  `if (provider.usesPkce)` branch left anywhere for it to have been false in. It stays the literal
  now that `registerOAuthProvider` is open to any app: the mechanism has to survive the opening.

- **Providers are a registry, `OAuthProviderId` is `string`.** A closed union of three consumer
  IdPs made an enterprise OP *unrepresentable* — a type constraint has no runtime escape, so the
  only ways out were forking the package or bypassing OAuth entirely and losing PKCE, the sealed
  handshake, issuer pinning and account linking with it. The three built-ins seed the registry
  through the same `registerOAuthProvider()` an app calls, so there is still one way to do it.
  `providerFor(id)` throws `X_OAUTH_PROVIDER_UNKNOWN` and never answers `undefined`; a second claim
  on one id is `X_OAUTH_PROVIDER_DUPLICATE` at boot, never a silent replacement.

- **`oauthProviderUnknown(provider, supported)` scopes its list to its reader.** The route passes
  `BUILTIN_OAUTH_PROVIDER_IDS` — an anonymous stranger typed that URL, and the registry now holds
  whatever internal OP this deployment registered. `providerFor()` passes `oauthProviderIds()` —
  its reader is a developer with a stack trace, and the full list is what makes the fix runnable.
  Neither ever passes `defineAuth({ providers })`. One code, two audiences, one sentence that stays
  executable either way because it names `registerOAuthProvider` before it names the list.

- **`verifyIdToken({ keys })` is required, with no default.** `'token-endpoint-tls'` is the OIDC
  Core 3.1.3.7 exemption stated out loud, and `exchangeOAuthCode` is the only shipped caller
  entitled to it. Anything else — IdP-initiated login, `form_post`, back-channel logout, token
  exchange — passes a `JwksKeySource` and gets the signature checked. A default is exactly what
  would let a second door inherit "unverified" from the first. `HS256` and `alg: none` are refused
  in `decodeJwtHeader` before a key is ever looked up.

- **`resolveGrants` is a seam, never a group-to-role table.** It is called on EVERY login, not only
  at creation, or "remove them from the group in the IdP" is a no-op forever. Absent means the app
  has no opinion and the stored row is left alone; a seam returning the stored answer writes
  nothing. Creating a user with no roles and no org logs a warning — that account can do nothing.

- **`verifySession` writes at most once per `idleSlideMs`** (default `idleTtlMs / 20`). Throttling
  the SESSION write is safe; caching the USER row is not — `authenticate` re-reads it on every
  request, and that is what makes a revoked role take effect on the next one with no token-expiry
  lag. Do not cache it.

  **In `verifySession`'s `observed`, `null` is an ANSWER and `undefined` is silence**
  (`As of 2026-09-06`). `observed?.ip ?? session.ip` collapsed the two, so an explicit
  `{ ip: null }` — this request had no client address — could not clear a stale stored one: the
  address from an earlier request was written forward on every verify, and the device list a user
  checks for a session they do not recognise showed it as current. An observation that names
  neither field still costs no write, because a change nobody reported would turn every
  authenticated request back into a write on the hottest table there is.

- A user's `scopes` column reaches `Actor.scopes`. Hardcoding `[]` there made a scope something no
  human could hold, so `hasScope(actor, 'tenancy:cross')` was satisfiable only by minting a
  `serviceActor` inside the handler — which discards the operator's identity and makes the sweep
  unattributable, the exact property the required reason string exists to preserve.

- Every revocation takes a `reason` and logs `auth.revocation` before it runs.
  `deleteSessionsForOrg` joins through `x_users`; `x_sessions` does **not** gain an `org_id`,
  because a denormalised membership goes stale the moment somebody moves org and the 03:00 sweep
  then leaves live exactly the sessions it was run to kill.

- The code flow carries `nonce` inside the id token, not on the redirect. `assertOAuthCallback`
  checks an echoed one when present and never requires it; `verifyIdToken` is the real gate.

- The handshake crosses two requests, so it is sealed (`sealHandshake`), never handed over in a
  variable. `openHandshake` takes the provider as an argument for the reason `decodeCursor` takes
  a scope: an optional check is one a call site forgets. Expiry is the server's clock, not `Max-Age`.

- One handshake cookie **per provider** (`handshakeCookieName`), never one shared slot. Two tabs
  are two handshakes in one jar, and a shared name makes the second redirect overwrite the first.
  `clearHandshakeCookie(provider)` for the same reason: clearing all of them cancels the other tab.

- `takeVerification(purpose, identifier, tokenHash)` consumes the row **only on a hash match**,
  in one conditional statement. The hash is an argument to the consume, not a comparison after it:
  a store that consumes first lets `{identifier:'victim@…', token:'x'}` kill the victim's live
  link, one request per address, unauthenticated. `consumeVerification` still compares in constant
  time on the row it gets back — the seam is an app's to implement, and one that ignores the
  argument would otherwise redeem any token. The Postgres statement carries `consumed_at is null`
  on the UPDATE **and** in its subselect (single-use under two racing redemptions), and
  `order by created_at desc limit 1` so it can only ever consume one row.

- **Foreign text reaching a `cause:` goes through `renderCauseValue`, and a `fix:` through
  `renderFixLiteral`.** Not for throw-safety — these values are `string` by type, so
  `bun run error-render` (which only sees `unknown`/`any`) will never catch one — but because a
  newline writes a second log line an operator reads as genuine. Three values in this package are
  foreign and all three are rendered at their source: `providerDetail()`'s return (a REMOTE
  server's bytes, rendered there rather than at `oauthExchangeFailed` so the prose details this
  package authors stay unquoted), `claims.iss` in `id-token.ts` (a field of the JWT the caller
  presented), and `accountLocked`'s `key` (built by `ipKey` from a caller-supplied address).
  `${provider}` is NOT in that set — it is registry-validated on every shipped path, so it is boot
  config like `clientIdEnv`, not request data. Swept whole `As of 2026-08`.
  **`UltimateError`'s constructor now escapes every line-bearing field as well** (`As of
  2026-08-20`), so a line break cannot leave this package whether or not a call site remembers.
  These three renders stay and are not a second path: `renderCauseValue` also QUOTES, which is what
  makes a forged `iss` legible as a value rather than as prose — the constructor is a floor under
  every field, not a replacement for saying which value is foreign.

  **A `fix:` a SHELL reads takes `renderFixShellArg` instead, `As of 2026-09`.**
  `oauth-discovery.ts` composed `curl -sS -m 5 ${url}` from `discoveryUrl(input.issuer)` at four
  sites, and `new URL()` keeps `$`, `(`, `)` and backticks in a path — so an issuer one boot
  mistake away from hostile wrote the command substitution into the line a reader pastes.
  `renderFixLiteral` cannot stand in for it: it answers DOUBLE quotes, in which `$(…)` is still
  live. The two are used side by side in that file — the shell renderer for the four `curl`/prose
  lines, `renderFixLiteral` for the one that is a `registerOAuthProvider({ id: … })` call, where
  quoting IS the escape and a bare `'${id}'` broke on an apostrophe.

  **Every OAuth endpoint in a command position is screened, not just the discovery URL** (`As of
  2026-09-06`). `jwks.ts` (three lines, one `probe` const), `oauth-profile.ts`'s userinfo probe and
  `oauth-exchange.ts`'s token probe each composed `curl … ${url}` from `providerFor(id)`, and that
  registry is filled by `discoverOAuthProvider` — the ISSUER's own document — as well as by the
  app. `oauth-exchange.ts`'s own comment claimed `url` was "a framework constant"; it has not been
  one since `registerOAuthProvider` opened, and the comment says so now. The value still rides in
  the `cause` on the two legs whose detail names the host; `X_OAUTH_EXCHANGE_FAILED` carries no
  `meta` passthrough.

  **A screened value is half the contract; the LINE has to run** (`As of 2026-09-06`). A
  placeholder is honest text and is not a command — `curl -sS -m 5 <the provider jwks_uri>` is read
  by a shell as a redirection from a file called `the`, so the one instruction the reader was
  handed fails, which is axiom 4 inverted. `jwks.ts`'s three lines share one `readTheKeySet(tail)`:
  `isFixShellSafe` (core, the predicate `renderFixShellArg` is itself built on) decides, and the
  whole fix degrades to PROSE naming the discovery document when the URI does not travel.
  `oauth-discovery.ts` still owes the same repair and is what keeps `auth` on
  `FIX_SHELL_ARG_PINS`.

- `readCookie` never throws on a malformed value. The `Cookie:` header is attacker-controlled and
  `decodeURIComponent('%')` is a bare `URIError`, which would escape every coded path in this
  package — the raw value goes to the signature or hash check, which is the readable refusal.

- A token endpoint's HTTP 200 is not success — GitHub reports a dead code that way. Read `error`.

- Link by address only when the provider **and** the local account both verified it. That is
  `link: 'verified-email'`, the default; `'never'` is the only other value and there is
  deliberately no "link on any provider address" — it is account takeover at a sloppy
  provider, so it is unrepresentable rather than discouraged. An app that wants it wraps
  `signInWithOAuth`.

- **The OAuth start path is not configurable (fix lines quote it); the callback pattern moves only
  via `oauthLogin({ callbackPath })`, which no `fix:` quotes.** `oauth-paths.ts` imports nothing and is
  read by both `oauth-errors.ts` and `oauth-route.ts`, so a `fix:` line naming
  `GET /auth/oauth/<provider>` cannot outlive the route again — which is exactly what it did
  through 1.2.0, when the library functions shipped with no route to mount them in. Every
  "start over" fix is built from `restartAt(provider)`.

- The routes are **descriptors** (`mcpHttpRoute()`'s category), never mounted handlers:
  `@ultimat3/http` is tier 2 like this package and `defineRoute` is tier 4 and renders a
  page, so neither is importable here. A bare `Request` in, a `Response` out.

- The callback answers failure as **coded JSON**, and the success hop redirects to a fixed
  `successPath` — never `?next=`. `nextAfterSignIn` in `@ultimat3/http` is the one
  implementation of the open-redirect check and a second copy is one that drifts.

- The handshake cookie is cleared on **every** callback outcome, success and failure alike:
  the code it authorised is spent either way.

- Refresh is **not implemented**, and the framework therefore **stores no provider token** (`As of
  2026-08-23`). `accountFor` (`oauth-login.ts`) writes `accessToken: null, refreshToken: null`:
  nothing in this package ever read either column back — `oauth-profile.ts` uses the token from the
  exchange, in flight — while `tables.ts`'s header promised "no column holds a plaintext secret".
  Declared and never wired, the deletion this repo already ran for `jobs.driver`, except this one
  turned a database dump into a set of usable third-party credentials. The COLUMNS and the
  `AuthAccount` fields both stay: the type is the documented adapter seam, and an app that
  deliberately stores tokens implements `linkAccount` itself. `expiresAt` is still written.

- **`defineAuth({ providers })` defaults to `[]`**, never the live registry (`As of 2026-08-23`,
  BREAKING). It was `oauthProviderIds()`, so nothing was ever "left out" and the uniform-404 the
  option exists for could not fire — while a registry any dependency writes into decided which
  login endpoints the app served. Name what you enabled.

- **A provider with no credentials answers the SAME 404 an unknown one does.** Past `assertEnabled`,
  `oauthCredentials` threw `X_ENV_MISSING` and the route published a 500 carrying the app's own env
  var names, so `500 = registered here, 404 = not` re-opened the oracle one request later.
  `credentialsFor` (`oauth-route.ts`) catches it on BOTH legs, logs the real cause under
  `auth.oauth.credentials_missing`, and re-throws `oauthProviderUnknown`.

- **Nothing this package does not own reaches a published `cause:`.** Both legs of the OAuth flow
  are anonymous by definition and `publicBody` serialises `cause`. Two paths carried an internal
  message into it and both now log instead: an uncoded throw from an adapter (`uncoded()` in
  `oauth-route.ts` → `auth.oauth.uncoded_failure`) and a rejecting `OAuthFetch`
  (`postForm` → `auth.oauth.token_fetch_failed`). The `POST /token` leg also reads its response
  body as `providerDetail(response, 'coded-only')` — that request carries `client_secret`, and an
  echoing endpoint put 38 of 42 characters of it into a 502 body. `error`/`error_description` still
  come through; userinfo, discovery and jwks keep the raw fallback, because their requests carry
  no secret.

- **`x_users.mfa_secret` is a PLAINTEXT secret and `tables.ts` now says so, column by column.** A
  TOTP seed is symmetric, so a digest cannot verify a code; encrypting it needs a key-management
  seam this package does not have. **Deferred deliberately** — `mfa.ts`'s "a database dump is not a
  permanent MFA bypass" is true of the recovery CODES and not of the seed.

- **`issueVerification`/`consumeVerification` normalise too** — the fourth identity door.
  `putVerification` upserts on `(purpose, identifier)` and `adapter.ts` promises a new token
  invalidates the previous one; that promise was per SPELLING, so N live reset tokens for one
  address could be held at once by varying the case, and each is a password.

- **`providerJwks` memoises only the DEFAULT client.** The memo was keyed on the provider id alone
  and silently discarded a later caller's options, so an app pinning a corporate egress proxy got
  it only if it called first — the `jobs.driver` shape, with a network path as the substituted
  value. A caller that supplies options gets its own client.

- **A wedged JWKS refresh no longer holds the shared slot for ever** (`As of 2026-08-23`).
  `createJwksClient` single-flights its refresh through `@ultimat3/core`'s `createSingleFlight`,
  with `deadlineMs = timeoutMs * 2` — derived, never a second invented number: `timeoutMs` bounds
  the network leg (`AbortSignal.timeout`) and everything after it is local work on the same budget,
  so doubling never evicts a slow-but-healthy refresh. It matters because `AbortSignal.timeout`
  bounds only the DEFAULT transport and `options.fetch` is the app's — a `fetch` that ignores its
  signal used to pin the slot for the life of the process, and every later `keyFor` joined a
  promise nothing would resolve. **Eviction frees the KEY, never the work**: the wedged refresh
  runs on and its own callers keep their promise, so the worst case is one duplicate JWKS fetch and
  never a failed verification. `schedule` is injectable so no test waits a deadline out.
  Its consequence is the second half and is not optional: two refreshes can now overlap and both
  end by installing what they read, so a `createFence` generation check is what stops the one the
  client gave up on from dropping a pre-rotation key set on top of the live one. Read
  (`fence.generation() === issued`), never `guard` — a superseded refresh is still the honest
  answer for the callers holding it, and only the shared cache is fenced.

- **`verifyIdToken` checks `nbf` and `azp`.** `workload.ts` imports `ID_TOKEN_CLOCK_SKEW_MS` from
  `id-token.ts` and then enforced a bound `id-token.ts` did not: an `nbf` ten years out verified.
  `azp` is OIDC Core 3.1.3.7 step 5 — with more than one audience, `aud` naming this client says
  only that the token MENTIONS it. Both only narrow what is accepted.

- **A success clears the ACCOUNT bucket and nothing else.** `recordSuccess(ipKey(ip))` used to run
  on every login and deleted the whole address bucket, which made it inert against the attack it
  exists for: a stuffing run never spends `maxAttempts` guesses on one account, so
  `4 wrong + 1 login to an account the attacker owns, repeat` never locked. Measured: 5 guesses to
  `X_ACCOUNT_LOCKED` without the reset, 160 and unlocked with it. The cost is a shared NAT
  accumulating failures, which is what `windowMs` bounds and what `X_ACCOUNT_LOCKED`'s `fix:`
  already names the manual escape for.

- **`MemoryAdapter.createUser` enforces the two UNIQUE constraints `BuiltinAdapter` leans on** —
  `x_users.email` and `x_users.external_id`, `authUniqueViolation` (`X_AUTH_WRITE_FAILED`). It is
  what `x new` scaffolds and what every test runs against, so the duplicate path was only ever
  exercised against the permissive half of the seam: two `register()` calls at one address made two
  rows, and the second was unreachable forever. `adapter-parity.test.ts` (31.0.0: `authAdapterConformance`, `@ultimat3/testing/conformance`) pins both halves.
  **A NULL is not a value to either index, `As of 2026-08-23`**: a Postgres unique index is NULLS
  DISTINCT, so `external_id` constrains only the rows that carry one — the check was
  `!== undefined`, and `oauth-login.ts` binds `grants.externalId ?? null` for every first-time
  OAuth user, so the SECOND such signup on a `MemoryAdapter` app failed with `X_AUTH_WRITE_FAILED`
  against a constraint production does not have.

- **`MemoryAdapter` takes a `Clock`, and every instant it stamps comes from it** —
  `new MemoryAdapter(clock)`, defaulting to `systemClock`, so the no-argument construction every
  test already writes is unchanged. `takeVerification` stamped `consumedAt` with the record's
  own `createdAt` — the moment the link was ISSUED — where `BuiltinAdapter` wrote
  `consumed_at = now()`, the moment it was REDEEMED: a redemption an hour later and one a second
  later recorded the identical instant, and a frozen test clock could not move either. Since
  2026-10-02 `BuiltinAdapter` binds its own `Clock` there too (below).

- `findUserByExternalId`, `listUsersByOrg`, `deleteSessionsForUser`, `deleteSessionsForOrg` and
  `deleteSessionsCreatedBefore` were OPTIONAL until 2026-10-02, with callers throwing
  `X_NOT_IMPLEMENTED`. They are required now (below).

- Rotate the session id on any privilege change (`rotateSession`), never patch the row.
  `updatePrivileges` in `privileges.ts` is the caller that makes that rule exist — it had none
  until 1.3.0, and `SessionPolicy.rotateOnPrivilegeChange` was a flag nothing read.

- **Every argon2 call goes through `kdfGate()`, and that is the only thing bounding its memory.**
  19 MiB of arena per hash at the OWASP floor, and both existing gates are per-SOURCE (`ipKey(ip)`,
  5 attempts; `@ultimat3/http`'s `auth` bucket, 10 per `route|ip:`) so a spray rotating an IPv6 /64
  mints a fresh key every attempt — and both cap ATTEMPTS, not concurrent WORK. The only backstop
  left was `http.maxInflight` (1000), about 19 GB of arenas queued. `kdf-gate.ts` bounds the width
  (8) and the waiting queue (64) and refuses past it with `X_OVERLOADED`, borrowed from http and
  listed in `AUTH_BORROWED_ERROR_CODES` — this package cannot import http, and a shed is a shed
  whichever layer performs it. **The pool itself is `@ultimat3/core`'s `createFlightGate` since
  2026-08-23** — the same hand-over-on-release rule, the same numbers — and the refusal stays this
  package's through core's `overflow:` seam, so `kdfOverloaded` is still what a caller catches and
  core's `X_FLIGHT_GATE_OVERLOADED` never leaves auth. No `subject:` is passed: it feeds only
  `gateOverloaded`'s prose, which this gate never reaches. `configureKdfGate()` is the ONE install
  point and is deliberately not a `defineAuth` key: the ceiling is a property of the machine, not
  of the app's auth policy.

- **MFA has a first leg and no second one, and the second one is not a route you can just add.**
  `login()` and `completeOAuthLogin()` throw `X_MFA_REQUIRED` before any session exists; nothing is
  written, so the only value handed over is a user id in `meta`. A `POST /auth/mfa/verify
  { userId, code }` built on that is **unauthenticated by construction** — nothing binds it to a
  completed first factor, so it converts MFA from a second factor into the only factor. That is why
  the `fix:` now tells an app author to finish the flow itself (`verifyTotp` → `createSession({
  mfaSatisfied: true })`) rather than naming a route, and why no route was added under a bug fix.
  The framework's own second leg needs three things landing together, and fewer is worse than none:
  a **sealed pending-MFA credential** built like `sealHandshake` (`oauth-cookie.ts`) — server-clock
  expiry, one cookie, bound to the user id the first factor proved and to nothing the client says;
  the completion shipped as an `AuthRouteDescriptor` the way `oauthLogin()` was (`oauth-route.ts`),
  with its path declared in `oauth-paths.ts`'s style so the `fix:` and the mount cannot drift; and
  `auth.limiter` around `verifyTotp` — today it is wired only into `login`, so a six-digit code
  would be the one credential in this package with no lockout. `TotpReplayGuard` is already built
  and must be the completion's, not a second one.

- **`mfa.required` is the literal `false`, and `defineAuth` refuses a `true` that reaches it
  anyway** (`X_CONFIG_INVALID`, borrowed from core), `As of 2026-08`. It resolved onto the frozen
  `Auth` and **nothing read it** — `login()` and `signInWithOAuth()` branch on `user.mfaSecret`
  alone and mint `mfaSatisfied: true` otherwise, so `required: true` handed a user who had never
  enrolled a fully-privileged session while reading as "this deployment requires a second factor".
  Enforcing it was the tempting fix and is a **lockout**: `actorFromUser` degrades a session only
  when `mfaSecret !== null`, so an un-enrolled user has no half-authenticated actor to enrol
  through, this package ships no enrolment route to send them to, and `mfaRequired()`'s own `fix:`
  (`verifyTotp({ secret: user.mfaSecret, … })`) cannot be followed with a null secret — a dead
  `fix:`, the defect `oauth-paths.ts` exists to stop. So the unenforceable declaration is refused
  where it is written, exactly as `assertAuthLimiterPolicy` refuses a per-process limiter under a
  fleet-wide lockout. The literal type is the build error and the runtime check is for the JS
  caller and the JSON config the type cannot reach, the split `invariantColumns()`'s Proxy keeps.
  `mfa.issuer` is the half that stayed, and it now has a reader: `enrolTotp(auth, { account })`
  takes the `Auth` every other entry point takes, so the product name an authenticator app shows
  is declared once at `defineAuth` instead of restated at every enrolment.

- **A TOTP secret that decodes to zero bytes is not a weak key, it is NO key** (`As of 2026-08`).
  `base32Decode` answers `new Uint8Array(0)` for any character outside the alphabet and for `''`,
  and `new Bun.CryptoHasher('sha1', new Uint8Array(0))` is a perfectly valid HMAC — so `totpCode`
  returned a six-digit code derived from nothing, every malformed secret in the table shared that
  one stream, and `verifyTotp` accepted a code an attacker computes without knowing any secret.
  Reachable: `enrolTotp(auth, { account, secret })` takes an imported secret, `builtin-adapter.ts`
  maps the column straight through, and a `mfa_secret text not null default ''` column is not
  `null`, so `login()` still demanded a second factor and then accepted the empty-key code. The
  file's own header comment asserted the opposite ("fails the decode closed") for as long as it was
  wrong. Three answers now, one per caller: `verifyTotp` returns `{ ok: false, step: null }` — the
  **generic failure**, the same rule `verifyAgainst` follows for a stored hash Bun cannot read, so
  a broken row is neither a 500 nor an oracle; `totpCode` throws `X_MFA_SECRET_INVALID`, because
  there is no code an unreadable secret is entitled to; `enrolTotp` throws it too, so the value
  never reaches the table. The secret never reaches `cause:` or `fix:` — it is a credential and
  both are logged. No minimum LENGTH is enforced beyond one byte: 10-byte secrets are what several
  authenticator apps issue, so a 16-byte floor would refuse real enrolments to close nothing the
  zero-byte rule leaves open.

- **`createTotpReplayGuard`'s table is bounded, and the eviction ORDER is the guarantee.** It
  pruned steps inside one subject's `Set` and never revisited a subject who stopped signing in, so
  the map carried one permanent entry per user for the life of the process. Evicting a subject
  makes a step they have already spent replayable again, so the order cannot be recency of
  insertion: a subject whose every step has fallen below the drift floor is **forgotten** (nothing
  outside ±drift is ever offered to `verifyTotp`, so that entry answers exactly as a missing one),
  and only if that is not enough does `DEFAULT_MAX_TOTP_SUBJECTS` evict live state, sorted by
  newest spent step ascending with a least-recently-seen tie-break — the subject who just proved a
  code is always the last one out. Same shape as the limiter's "a live lockout outranks its own
  deadline". `remember` re-files its subject so the map's iteration order IS that tie-break.
  `maxSubjects` is **normalised before any of that arithmetic runs** (`boundedSubjects`): the cap
  ran on the caller's number unchecked, so `Infinity` left the table exactly as unbounded as it was
  before it was capped, and `NaN` — every comparison against which is false — made the eviction
  loop's `used.size <= evictTo` never true, emptying the table on the first sweep and handing back
  a replay of the code the subject had just spent. Anything that is not a positive finite integer
  takes `DEFAULT_MAX_TOTP_SUBJECTS`; a fraction still floors.

- SAML is out of scope permanently: XML-DSig canonicalisation has no Bun native and would need a
  real dependency. Put an OIDC-speaking bridge in front and register that.


## Files

| File | Job |
|---|---|
| `auth.ts` | `defineAuth`, entity schemas, `login`/`register`/`authenticate`/`logout`. Three suites, split at the line ceiling along the three subjects: `auth.test.ts` (the credential flow), `auth-config.test.ts` (`defineAuth`'s defaults and refusals) and `auth-lockout.test.ts` (the tenant and address buckets) |
| `policy-bridge.ts` | the one funnel: identity → `Actor`, all four `ActorKind`s |
| `session.ts` | two expiries, rotation, revocation, device list, the cookie |
| `adapter.ts` | the seam; `builtin-adapter.ts` (Postgres) + `memory-adapter.ts` |
| `rate-limit.ts` | per-ip, per-account and per-org buckets, lockout, scope check, `loginFailed()` |
| `rate-limit-postgres.ts` | the SHARED limiter: two tables, a row per failure, over a structural `PgExecutor` |
| `limiter-install.ts` | the host's one install point for that limiter — the factory, what it built, and the purge over it |
| `oauth.ts` | `OAuthProvider`, PKCE, `beginOAuth`, the callback gate. No I/O, no env |
| `oauth-builtins.ts` | the three shipped IdPs, as data. Imports only the type, so no cycle |
| `oauth-registry.ts` | the registry: `registerOAuthProvider`, `providerFor`, `oauthProviderIds` |
| `oauth-discovery.ts` | `/.well-known/openid-configuration` → an `OAuthProvider`. One `fetch` |
| `jwks.ts` | `crypto.subtle` signature verification, cached by `kid`, one shared in-flight refresh. No dependency |
| `workload.ts` | a workload JWT (K8s SA / SPIFFE / IMDS / RFC 8693) → a `ServiceIdentity` |
| `revocation.ts` | per-user, per-org and before-an-instant sweeps; `disableUser` |
| `directory.ts` | `describeUser` (allow-list projection), `listOrgUsers`, external-id lookup |
| `privileges.ts` | `updatePrivileges` — the grant, and the rotation it requires |
| `oauth-cookie.ts` | the handshake's home between the two legs: seal, open, the cookie |
| `oauth-exchange.ts` | `oauthCredentials` + the one POST to the token endpoint |
| `id-token.ts` | id token → claims this handshake may believe |
| `id-token-fixture.ts` | the one string-input JWT builder the OAuth tests share. Off `index.ts` |
| `auth-fixture.ts` | the KDF parameters, the password and the `AuthError` catcher the three `auth*.test.ts` suites share. Off `index.ts` |
| `oauth-profile.ts` | claims or userinfo → one `OAuthProfile` |
| `oauth-login.ts` | profile → account link → session. `completeOAuthLogin` is the entry point |
| `oauth-login-fixture.ts` | the adapter, clock and profile the three `oauth-login*` suites share. Off `index.ts` |
| `oauth-paths.ts` | the one declaration of where the two routes live. Imports nothing |
| `errors.ts` | the codes this package owns and borrows, their titles, the one `registerErrorCodes()` call, `AuthError`, and every non-OAuth factory |
| `oauth-errors.ts` | the OAuth half of those factories, and `restartAt`. Split off at the 500-line ceiling; declares no code and registers nothing |
| `oauth-route.ts` | `oauthLogin(auth)` — the redirect out and the callback back |
| `kdf-gate.ts` | the one bound on concurrent argon2 work, and the `X_OVERLOADED` past it — core's `createFlightGate` with auth's own refusal injected |
| `email.ts` | `normaliseEmail` — the one normalisation an address gets before it is an identity key |
| `json.ts` | reading untrusted JSON: `isRecord`, and a base64url JWT segment as an object or `null` |
| `sign-out.ts` | `signOutHeaders({ session? })` — what a sign-out RESPONSE appends: the framework session cookie expired (when `session` is given) and `Clear-Site-Data: "cache", "storage"` (`SIGN_OUT_CLEAR_SITE_DATA`), so the browser drops the previous principal's IndexedDB (the page store's `ultimate-client`), local storage, service worker and Cache Storage. Never `"cookies"`: the response sets the signed-out cookie itself. THE TRADE-OFF, decided 2026-09-22: a PWA's offline cache does not survive a sign-out — the worker is unregistered and the next load reinstalls and re-precaches it — because a cached private page IS the previous principal's data. The page boot's rescope wipe stays as the second line, for a sign-out with no navigation. Browsers honour the header only in a secure context (HTTPS, or localhost) |
| `client-scope.ts` | `clientScopeOf(actor)` — the OPAQUE per-principal id a private document hands the page's client store (`<meta name="ultimate-scope">`, plan 101). Keyed SHA-256 (`SESSION_SECRET`) over kind, id and the impersonator, 32 hex; `''` for anonymous. Never the raw id: the HTML is readable by every script on the page. `SESSION_SECRET` is optional in the env schema, so its absence falls back to a random PER-PROCESS key with one `auth.client_scope.process_key` warning — the id then changes across replicas and restarts, which rescopes (clears) a page's store and never leaks one |

## 2026-10-02 — the adapter, OAuth and JWKS half of plan 101 slice 05

- **Every `AuthAdapter` member is required.** The five above were optional "so a 1.2 adapter still
  compiles", twenty majors later; the cost was a refusal at the first SCIM lookup or the first
  03:00 sweep instead of at `defineAuth({ adapter })`. A contract an adapter must meet is a compile
  error. `directory.ts` calls them directly.
- **An `x_users` unique violation is `X_AUTH_WRITE_FAILED` on both adapters**
  (`builtin-adapter-violation.ts`). Postgres answered `X_DB_UNIQUE_VIOLATION` where memory answered
  auth's code, so an app branching on the code passed its tests and missed in production. The
  SQLSTATE is read through db's `sqlState` (provenance, not shape) and the column from a CLOSED
  table of the three constraint names `tables.ts` produces; an index the app added travels on as
  the database error it is. `MemoryAdapter` gained the two neighbours it lacked: `external_id` on
  `updateUser`, and a second row at one `id`, which used to replace the first.
- **`BuiltinAdapter` takes a `Clock`** (`new BuiltinAdapter(client, clock)`) and binds
  `consumed_at` from it. A constructor argument, not an `at` on `takeVerification`, because that
  is the shape `MemoryAdapter` already has. The default is `systemClock`: an app with its own
  clock hands the same one to both.
- **`discoverOAuthProvider` compares the document's `issuer` to the one asked for** (OIDC
  Discovery §4.3) and refuses a mismatch. Trailing slashes are the one tolerated difference,
  because the input's are already stripped to build the URL; `issuers` keeps the document's
  spelling, which is what `iss` carries.
- **Both OAuth legs answer one fixed body**: `code`, `title`, `docs`, one `cause` sentence and
  `x errors explain <CODE> --json`. The authored cause and fix are the `auth.oauth.refused` log
  line. The earlier rule judged per field what was safe to publish; this one publishes nothing
  authored. `redirect_uri` needs `baseUrl` or `APP_URL` and never reads `Host`; the check runs
  before the provider is resolved so a missing origin is not a 404-versus-500 oracle. No cause
  states a configured secret's length (`oauth-cookie.ts`, `client-scope.ts`).
- **A JWKS answer with no importable key is a failed fetch.** Adopted, it replaced a working cache
  with an empty one stamped fresh for a TTL. Now `X_OAUTH_EXCHANGE_FAILED`, cache and stamp
  untouched.
- **Remote text is cut and rendered on every branch of the token leg** (`remoteText` in
  `oauth-exchange.ts`), the 200-with-`error` one included.
- **`APPLE_PROVIDER` is marked unproven**; ship-or-remove is an open decision.

## Credentials, 2026-10-02 (plan 101 slice 05)

- **An api key is its owner's credential.** `verifyApiKey` never looked at the owning user, so a
  disabled user's key went on resolving on every bearer mount and MCP endpoint while the session
  surface refused them. It now re-reads the owner after the secret matches and refuses a missing
  or disabled one; `disableUser` revokes the keys outright. A key with no `userId` has no owner.
- **A key's scopes only shrink.** They became `permissions` verbatim, wildcards included, and were
  never compared with what the owner may do. Wildcards are refused at issue and dropped from a
  stored row. The intersection uses the grants this tier can read (`permissions`, `scopes`); roles
  are policy's to expand and policy is the same tier, so the expansion is a seam (`grantsOf`) and
  the default fails closed.
- **The limiter is a reservation.** `assertAllowed` → KDF → `recordFailure` let every guess of a
  concurrent burst pass the check before any was recorded. `reserve` counts in the step that
  admits; `refund` gives one back. The two old members are gone rather than kept beside it: a
  check-then-record pair is the defect, so it is not a second way to do it.
- **The Postgres limiter keeps its window in the row it locks.** A count over a second table reads
  the statement's snapshot, which predates any wait, so the old insert-then-count needed two
  statements and an advisory lock and was still check-then-act across the KDF. One
  `insert … on conflict do update` over `x_auth_lockouts`, the attempts in a `bigint[]`.
  `x_auth_failures` is no longer created or read. The table NAME and its first two columns were
  kept, and the two new columns arrive by `add column if not exists`, so a replica still on the
  previous release keeps working — and keeps honouring lockouts — through a rolling deploy. A new
  table name was the cleaner shape and was rejected for that reason.
- **`completeMfa` ships, over a sealed challenge.** The first leg handed back a user id and
  cleared the account's failures, so any second leg an app built was keyed by an id and unmetered.
  The challenge is core's `seal()` (purpose `auth:mfa-challenge`), not the HMAC `sealHandshake`
  uses: it needs no second secret and it hides the user id. A proven password with a factor still
  owed REFUNDS its reservations and clears nothing.
- **A password change ends the other sessions**, and `disableUser` logs before its first write.
- **`X_ACCOUNT_LOCKED` names no org.** The id was looked up from the address the caller typed.
- **`x_users.mfa_secret` is sealed, with no plaintext read.** The sealed-column work shipped no
  legacy path (`.sealed({ legacy })` was planned, never built) and `x_users` is boot DDL, not an
  `entity()`, so there was nothing to reuse. What shipped instead has a hard end: one writer
  (`saveTotpSecret`), one reader that refuses an unsealed value (`X_MFA_SECRET_UNSEALED`), a
  required `listUsersWithMfaSecret` on the seam, and the one-shot `x auth seal-mfa`. A reader that
  fell back to plaintext "until migrated" was rejected: nothing would ever force the migration.
  `x doctor` counts unsealed rows so the operator hears it at deploy.
- **Recovery codes are consumed by the adapter** (`consumeRecoveryCode`, one conditional UPDATE).
  `redeemRecoveryCode` — a pure read-then-write — is deleted: two requests carrying one code both
  redeemed it. `completeMfa` takes a recovery code where it takes six digits.
- **`x_auth_failures` is reported, not dropped.** `x doctor` raises `X_FRAMEWORK_TABLE_ORPHANED`
  with the `drop table` to run once every replica is on this release.
- **Narrative moved out of `packages/auth/CLAUDE.md` for its size ceiling, `As of 2026-11-02`.**
  `Clear-Site-Data`: a PWA's offline cache does not survive a sign-out, by decision (a cached private
  page IS the previous principal's data); the page boot's rescope wipe is the second line. Tests:
  a limiter whose statements were never executed is a credential control nobody has run, the
  pairing `@ultimat3/http`'s rate-limit store and `@ultimat3/realtime`'s Postgres files use too.
  `mfa.required`: enforcing it would lock out every un-enrolled user. `errors.ts`: a `hasErrorCode()`
  guard would suppress the `X_ERROR_CODE_DUPLICATE` that fires when two packages claim one code.
  `NaN` makes every comparison false: no expiry, the empty password accepted, a year-old handshake
  opened. Nothing in the package reads the environment to guess a replica count.
- **`TotpReplayGuard` became one atomic `claim`, `As of 2026-11-02`.** `isUsed` + `remember` were
  synchronous and could not be made atomic across a network: a guard with async methods answered a
  truthy `Promise`, locking every account out, and the default memory guard let one code sign in
  once per replica. A boot now installs `postgresTotpReplayGuard` (`x_totp_steps`).

## Moved out for plan 101's wave 9 (`As of 2026-11-06`)

Verbatim from [`packages/auth/CLAUDE.md`](../../packages/auth/CLAUDE.md), which keeps each rule in one line and points here.

### Foreign text in a `cause:` / `fix:`

Foreign here:
  `providerDetail()`'s return, `claims.iss`, `accountLocked`'s `key` (an `org:` key is never
  rendered at all — it was looked up from the caller's address), and every OAuth endpoint URL
  in a command position (`jwks.ts`, `oauth-profile.ts`, `oauth-exchange.ts`,
  `oauth-discovery.ts`) — the registry is filled by an issuer's own discovery document. A LINE
  that would not run degrades to prose: `jwks.ts`'s `readTheKeySet(tail)` decides with core's
  `isFixShellSafe`. `oauth-discovery.ts` still owes that repair (it keeps `auth` on
  `FIX_SHELL_ARG_PINS`). `${provider}` is registry-validated boot config, not foreign.

### MFA's second leg

`login()`
  ends in `X_MFA_REQUIRED` whose `meta.challenge` is a `seal()` value (purpose
  `auth:mfa-challenge`: user id, nonce, expiry on the server's clock, `MFA_CHALLENGE_TTL_MS`) —
  `meta`, never `cause`, and never a bare user id: a second leg keyed by one is unauthenticated by
  construction. The code is reserved against the same three buckets before it is compared, and a
  spent step is refused through `auth.totpReplay.claim`, called only after the code verified. It
  needs the app's master key (`X_SEAL_KEY_MISSING`). No route ships: the handler decides how the
  challenge travels. Anything that is not six digits is a RECOVERY CODE: hashed
  (`recoveryCodeHash`) and consumed by `adapter.consumeRecoveryCode` — one conditional UPDATE, so
  single-use is storage's guarantee. There is no read-then-write redemption helper.

### `x_users.mfa_secret` is SEALED

No plaintext fallback, ever —
  `sealMfaSecrets` is the one-shot — each write a compare-and-set (`replaceMfaSecret`), a row that
  changed underneath is `skipped` — and `x doctor` counts what is left. Whether a value is sealed is
  `isSealed`'s to say, never a `like` in an adapter (`listUsersWithMfaSecret` returns them all).

### A failed JWKS refresh is rated and survivable

: no fetch
  inside `JWKS_FAILURE_COOLDOWN_MS` of a failure, on either path; a key held answers until
  `fetchedAt + ttl + JWKS_STALE_IF_ERROR_MS` (the set's age, so failing again never extends it),
  logged `auth.jwks.stale_served` once per failed fetch; everything else is the last failure
  rethrown. Constants, no option (`jwks-outage.test.ts`).

### `verifyIdToken({ keys })` (since 26.0.0)

— and since 26.0.0
  it defaults to the provider's `providerJwks` whenever there is a `jwksUri`, using the exemption
  only for a provider with none or when the caller names it (`idTokenKeys`).

### `postgresAuthLimiter` (the take)

`admitted`
  is a column because `returning` cannot see the old row; no row back is never an admission. A
  live lockout is never rewritten.

### `resolveGrants`' second argument

Its second argument (`OAuthGrantContext`, `oauth-grant-context.ts`, #670) is the token set, the
  whole verified id-token payload and a LAZY, once-per-login, `sub`-checked `userinfo()` — read
  through `oauth-profile.ts`'s `userinfoBody`, never a second userinfo reader.

## Passkeys, 2026-11-06 (issue #990)

**Built, not wrapped.** `docs/idea/18-build-vs-wrap.md` points the other way for a wire protocol,
so the verdict is stated: WebAuthn verification here is a fixed, small parse (the CBOR subset of an
attestation object and a COSE key, DER `r || s`, authenticator data's 37-byte header) feeding
WebCrypto, which IS the cryptography — there is no reconnect state machine or framing to harden.
`@simplewebauthn/server` would add a dependency tree whose own CBOR/ASN.1 libraries do the same
parse, and its API (its own option bags, its own errors) would become vocabulary a caller writes
against, which the criterion forbids. What it hardens beyond this — attestation-statement formats
(packed, TPM, Android) — is deliberately not used: registration asks `attestation: 'none'`.

| Decision | Why |
|---|---|
| UV required, never `preferred` | a step-up proves "a person approved", and a sign-in mints an MFA-satisfied session; presence alone proves neither |
| challenges in `x_passkey_challenges`, sha256-keyed, `DELETE … RETURNING` | single-use across replicas; the hash means a table read cannot answer a live ceremony; a take leaves nothing to sweep, and `putPasskeyChallenge` drops expired rows so the table stays bounded without a job |
| the step-up challenge derived, `SHA-256(tag ‖ nonce ‖ len ‖ digest ‖ userId)` | a caller can never choose what is signed; the user id in the hash makes the evidence row's `userId` part of the signed bytes |
| evidence keeps its own public key | `verifyPasskeyEvidence` runs in another process with the row alone, and deleting a passkey does not un-prove what it approved |
| `PasskeyStore` on `AuthAdapter`, not a separate seam | every member of the seam is required; a second store to wire would be a second way to configure persistence (BREAKING for an out-of-tree adapter) |
| functions, not actions | tier 2 cannot construct an `action`; the app wraps them, as it wraps `login` and `completeMfa` |
| the digest option is `digest`, not the issue's `challenge` | `challenge` invited an app to hand WebAuthn its own challenge, which drops the nonce and single use |
| the software authenticator is `@ultimat3/auth/soft-authenticator`, not re-exported by `@ultimat3/testing` | auth's own tests cannot import tier 5, so the one implementation sits at tier 2; a re-export from testing was a second import path for one value, refused by `flight-copies` (`X_HELPER_COPY`) |
| the browser half is `newPasskey` / `getPasskey` | `createPasskey` was refused by the factory-names rule (`X_FACTORY_NAME_SPELLING`) before it shipped |

## Moved out 2026-11-09 (plan 101 v31, the CLAUDE.md ceiling)

- **`memoryTotpReplayGuard`'s table is bounded and the eviction ORDER is the guarantee**: subjects
  whose steps are all below the drift floor are forgotten first; past `DEFAULT_MAX_TOTP_SUBJECTS`,
  evict by newest spent step ascending, least-recently-seen tie-break. `maxSubjects` is normalised
  first (`boundedSubjects`): anything not a positive finite integer takes the default.
- **`TotpReplayGuard` is one atomic `claim(subject, step, at): Promise<boolean>`**; a rejection is
  no verdict (`attempt.release()`, rethrown). Precedence: `config.totpReplay` →
  `installTotpReplay`'s factory → memory. `postgresTotpReplayGuard`: `x_totp_steps`, one
  `on conflict do nothing`; `purgeExpired(nowMs)` keeps slack past the drift.

## The cookie before a renewed session, good for seconds (2027-01, `rotationGraceMs`)

A grant renews the caller's session under a new id and ends the old one. A request already on its way carries
the old cookie: the other tab, an island's fetch, the second press of a button. It was refused as a stranger's.

**What others do.**

| Where | What it says |
|---|---|
| [PHP, `session_regenerate_id`](https://www.php.net/manual/en/function.session-regenerate-id.php) | do not destroy the old session at once: stamp it, let it answer for a while (300 s in the example), and switch such a request to the new id, cookie included |
| [OWASP, Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html), renewal timeout | the previous id "would still be valid for some time, accommodating a safety interval"; whoever is first with the old id gets the new one, an attacker too |
| the same page, privilege change | "any previous session IDs must be ignored" on sensitive pages, and the old one destroyed |
| [Auth0](https://auth0.com/docs/secure/tokens/refresh-tokens/configure-refresh-token-rotation), [Okta](https://developer.okta.com/docs/guides/refresh-tokens/main/), [Supabase](https://supabase.com/docs/guides/auth/sessions) | a rotated refresh token is taken again for a few seconds (off unless set, 30 and 10), and answers a new one |
| [Rails](https://guides.rubyonrails.org/security.html#session-fixation) | `reset_session` at sign-in, the old one gone at once |

Two camps: a grace that hands the next credential to whoever asks with the last, or none. Rotation here answers
a *grant*, which is OWASP's second row, so neither fits: a grace that hands out the new cookie gives a copied old
one the grant for thirty days, which is what the renewal is there to stop.

**What is built: the old cookie is let in and given nothing.**

| Rule | Held by |
|---|---|
| It opens the session that goes on, with both halves checked, for `rotationGraceMs`, at most a minute | `heirOf`, `MAX_ROTATION_GRACE_MS` |
| It gets no new cookie and renews nothing, so no chain of graces: `rotateSession` refuses it, `updatePrivileges` stores the patch and answers no `session` | `byOldCookie` |
| It makes nothing that outlasts it: no passkey, api key, consent or authenticator (`X_FORBIDDEN`, "try again") | `refuseHeldActor`, `confirmTotpEnrolment` |
| Both hold for the whole request, not for the object that was marked: an app that reads the session again by `actor.sessionId`, or answers an actor of its own, got a new cookie out of the first draft | `letIn`, by the context the request began in |
| It moves neither clock of the session, nor the address and browser its device list shows | `admitHeir` |
| Only a change of roles, permissions, scopes or org gives one. A password, an authenticator, recovery codes or a disable in the patch gives none, and neither does `rotateSession` called by an app, which does not say why | `CREDENTIAL_FIELDS` |
| A password change, a disable, an authenticator or a revocation afterwards ends it in the same write | below |
| A cookie from before a password change never gets one, also where a grant renews its session in the very moment of that change | `renewed_until = '-infinity'` |

Somebody with a copy of the old cookie had the account until the renewal. With the grace they have it for those
seconds more, the grant included, and then not at all. That is the whole cost, it is why the option is off unless
set, and it is not paid where the renewal answers a suspicion.

**Why columns of the new row and no row of the old.** A server of 33.5 reads `x_sessions` by id. A row under the
old id, or a column on it saying "until", is a session to that server: good for thirty days, renewable, in the
device list. Four nullable columns on the session that goes on are nothing to it. And the grace then needs no
sweep and no code to end it: whatever deletes that session deletes it, and whatever raises the account's
`session_epoch` leaves it behind (`STANDS`). `renewed_epoch` is the same question asked once more, for one case: a
server of 33.5 that changes the password keeps the session it was changed in, stamps it anew and knows of no grace.

**Why one statement.** Delete, then mark: between the two the old cookie is a stranger's, and that gap is where the
second tab lands. Store the new row, then mark both: two rows of one person locked in an order a sign-out
everywhere does not follow, which is a deadlock. The `DELETE … RETURNING` is the claim, as it is in `rotateSession`,
and the `INSERT` of the new row reads it.

**Two servers.** The database's clock dates the grace and ends it, never a server's. The live suite runs two with
clocks two hours apart, the statements of 33.5 beside this release, and a grant against an open password change and
against a sign-out everywhere (`session-grace.live.test.ts`).

**What it does not do.**

- *A double click with no script still signs the person out*, now when the grace ends and not at once. Measured in
  Chrome (2027-01): the second press ends the first request, and with the answer goes its `Set-Cookie`, unless it
  had arrived. The browser never has the new cookie. Sending it again would mean sending it to whoever holds the old
  one. What could tell the two apart is the form: its second copy carries the same single-use key, which the form
  gate of `@ultimat3/action` compares already.
- A server of 33.5 that answers "sign out everywhere else" within the grace does not end it: it keeps the row that
  carries it. It ends with its seconds.
- A live socket opened with the old cookie is asked again every 30 s (`DEFAULT_REAUTH_INTERVAL_MS`), and ends there.
- Outside a request (a server of an app's own that opens no context) the mark is on the session and the actor alone:
  hand `updatePrivileges` the session `verifySession` answered, never one read again by its id.
- A session an app mints by itself, `createSession` for the actor of the request, is the app's: nothing here sees it.
- An adapter of an app's own, or a wrapper that replaces a member of ours, has no such step: `defineAuth` refuses
  the option rather than let it do nothing.

Why it is not the default: a cookie that was refused would be let in, and an app may have a test, or an auditor, that
says otherwise. The next major may turn it on.

## Session events wait for the COMMIT (2027-01)

Inside an app's transaction a listener was told as the write was sent. Rolled back, the sessions stood and the push
devices were gone, or hung on a session that never was: the listener keeps its rows on the boot's own client, outside
that transaction. So what a password change, a disable, an enrolment or a renewal says there waits for the COMMIT
(`tellOnceCommitted`), in the order it was written: told `rotated` before `ended-for-user`, a listener moved the
device to the new id and then took it off for not having the old. The price: a listener that throws there cannot
fail the call any more, and is told again instead, as an enrolment's always was. A revocation still says it first and
deletes after: too many told is the safe side there, and the retry needs the session still to be there.
