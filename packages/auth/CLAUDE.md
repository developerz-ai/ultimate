# @ultimat3/auth — agent notes

Tier 2. Produces the `Actor`; produces nothing else. Authorization is `@ultimat3/policy`'s job.
A rule marked `†` has its full text in [`docs/history/auth-rules.md`](../../docs/history/auth-rules.md).

| Rule | |
|---|---|
| Deps | `@ultimat3/core`, `@ultimat3/schema`, `@ultimat3/db`. No external deps. |
| Never import | `@ultimat3/policy`, `@ultimat3/http` (tier 2 consumers), `@ultimat3/mail` (tier 4, upward) |
| Policy seam | `PolicyActorFields` in `policy-bridge.ts` mirrors policy's shape structurally |
| Http seam | `RequestLike` / `CookieJar` in `session.ts` and `AuthRouteDescriptor` in `oauth-route.ts`; http binds to them, not the reverse |
| Mail seam | injected `MailSender` port in `verify.ts`; the app wires `@ultimat3/mail`'s `send` |
| Better Auth | binds through `AuthAdapter`. It is an adapter, never a dependency. |
| Errors | `AuthError` from `errors.ts`; never `throw new Error` |
| Time | take a `Clock`. No `Date.now()` anywhere in this package. |
| Secrets | compare with `timingSafeEqual` (imported from `@ultimat3/core` — never re-exported here, same implementation `@ultimat3/storage` uses); store `sha256Hex`. Never `===` on a secret. |

## Non-negotiables

- **Every number this package bounds anything with is screened** (`policy-numbers.ts`,
  `assertFiniteAuthCount`); `mfa.drift` and the KDF gate HANG if unscreened. †
- **A number is screened ABOVE the write it feeds.** `issueVerification` screens its TTL before
  `putVerification` (which upserts on `(purpose, identifier)`); `verify.test.ts` asserts no row
  written, no mail sent, the earlier token still redeemable.
- **The minimum is per option; zero is often legitimate.** `assertFiniteAuthCount`'s `min` is
  `0 | 1`: `maxAgeSeconds: 0` is sign-out, `{ maxConcurrent: 0, maxQueued: 0 }` is how
  `password.test.ts` proves an unreadable hash burns the KDF. A TTL takes `min: 1`.
- Every credential failure throws `loginFailed()` — one code, one cause, one fix. Adding a
  parameter to it re-opens account enumeration.
- **`login()` takes an email or a handle** (`login-identity.ts`, `defineAuth({ handles })`).
- **A stored hash Bun cannot read is the generic failure, and it burns the same KDF**
  (`verifyAgainst`); an `X_OVERLOADED` is re-thrown. †
- **The limiter's table is bounded, and the eviction order is the guarantee.** Every bucket carries
  `forgetAtMs`; `policy.maxKeys` (`DEFAULT_MAX_AUTH_LIMIT_KEYS`) is the backstop, and a **live
  lockout outranks its own deadline** in the comparator. Never reduce that sort to recency.
- **`AuthLimiter` is a RESERVATION** (`reserve`/`refund`/`recordSuccess`), never check-then-record;
  `assertAuthLimiterPolicy` (`X_AUTH_LIMITER_NOT_SHARED`, `X_AUTH_LIMITER_POLICY_MISMATCH`). †
- **Every credential check runs through `openLoginAttempt`**: account → ip → org reserved, in that
  order, BEFORE the KDF or the TOTP compare. †
- **`postgresAuthLimiter` is the shared limiter**: ONE `x_auth_lockouts` row per key, a sliding
  window, a one-statement take, timed by the DATABASE's clock (`timeFrom`, `store-clock.ts`); an
  instant from the future counts as now, never as missing. A live lockout is never rewritten. †
- **`installAuthLimiters` (`@ultimat3/auth/adapter`) is the HOST's install point and takes a
  FACTORY**: `config.limiter` → installed factory → `memoryAuthLimiter`. †
- **Every installed port is read where it is USED, never captured by `defineAuth`**
  (`auth-ports.ts`): the boot installs after `runtime.ts` loads. †
- **`normaliseEmail` is the ONE normalisation, ABOVE the `AuthAdapter` seam**: trim + lowercase,
  never a `+tag` or gmail dot; no adapter folds case. †
- **`json.ts` owns `isRecord` and `decodeJwtSegment`; no second copy.** An array is not a record.
  `decodeJwtSegment` answers `null` for all three failures; each caller raises its own refusal.
- Absolute and idle expiry are two separate computations in `sessionExpiry()`. Do not fold them.
- PKCE is not provider-dependent: `OAuthProvider.usesPkce` is the literal `true`.
- **Providers are a registry, `OAuthProviderId` is `string`.** The two built-ins seed it through
  `registerOAuthProvider()`, the call an app makes. `providerFor(id)` throws
  `X_OAUTH_PROVIDER_UNKNOWN`, never `undefined`; a second claim is `X_OAUTH_PROVIDER_DUPLICATE`.
- **`oauthProviderUnknown(provider, supported)` scopes its list to its reader**: the route passes
  `BUILTIN_OAUTH_PROVIDER_IDS` (an anonymous caller), `providerFor()` passes `oauthProviderIds()`.
- **`verifyIdToken({ keys })` is required, with no default.** `'token-endpoint-tls'` is the OIDC
  Core 3.1.3.7 exemption and `exchangeOAuthCode` is its only entitled caller; it defaults to
  `providerJwks` whenever there is a `jwksUri`. `HS256` and
  `alg: none` are refused in `decodeJwtHeader`. It checks `nbf` and `azp` too.
- **`resolveGrants` is a seam, never a group-to-role table**, called on EVERY login. Absent leaves
  the row alone; leaving an org clears what it does not name (`oauth-apply-grants.ts`), as an invite
  does. A user created with no roles and no org logs a warning. Its second argument is
  `OAuthGrantContext`; never a second userinfo reader. Full rule: `docs/history/auth.md`.
- **`verifySession` writes at most once per `idleSlideMs`** (default `idleTtlMs / 20`). Never cache
  the USER row — `authenticate` re-reads it every request so a revoked role bites on the next one.
  It reads it in ONE statement with the session (`getSessionWithUser`, optional on the seam,
  `session-user.ts`); the checks are `admitSession`, one copy for both paths. Pinned at 1 by
  `authenticate-statements.test.ts`.
  In `observed`, `null` is an ANSWER (clears the stored value) and `undefined` is silence.
- A user's `scopes` column reaches `Actor.scopes`.
- Every revocation takes a `reason` and logs `auth.revocation` before it runs.
  `deleteSessionsForOrg` joins through `x_users`; `x_sessions` does **not** gain an `org_id`.
- The code flow carries `nonce` inside the id token. `assertOAuthCallback` checks an echoed one when
  present and never requires it; `verifyIdToken` is the real gate.
- `sealHandshake`/`openHandshake` (a hand-built flow's server-side store): the provider is an
  argument, expiry the server's clock. **The handshake COOKIE is `oauthLogin`'s own**:
  `handshakeCookieName` IS `identityStateCookieName` (`__Host-x_sso_<p>`) and `handshakeCookie`
  seals `encodeOidcState`, so a built-in leg and a hand-built one read each other
  (`oauth-handshake-cookie.test.ts`). The read-only `__Host-x_oauth_<p>` fallback went in 32.0.0.
- **`oauthLogin({ callbackPath })` is the one movable path** (`sign-in-callback-path.ts`): mount,
  `redirect_uri` and the checked URL from one pattern, refused if URL normalisation would rewrite
  it; the start path never moves.
- `takeVerification(purpose, identifier, tokenHash)` consumes **only on a hash match**, in one
  conditional statement (`consumed_at is null` on the UPDATE and its subselect,
  `order by created_at desc limit 1`); `consumeVerification` still compares in constant time.
  `consumed_at` is the adapter's `Clock`, bound, never `now()`.
- **Foreign text in a `cause:` goes through `renderCauseValue`, in a `fix:` through
  `renderFixLiteral`, and in a shell `fix:` through `renderFixShellArg`.** A line that would
  not run degrades to prose (core's `isFixShellSafe`); `oauth-discovery.ts` still owes it. Full rule: `docs/history/auth.md`.
- Cookies are read through `@ultimat3/core`'s `readCookie` (`readSessionCookie`, the oauth
  handshake), which never throws on a malformed value (`decodeURIComponent('%')`).
  They are WRITTEN through its `serializeSetCookie`, never a literal (`bun run set-cookie-literals`,
  `X_SET_COOKIE_HAND_BUILT`); `cookie-golden.test.ts` pins the bytes.
- A token endpoint's HTTP 200 is not success — read `error`.
- Link by address only when the provider **and** the local account both verified it
  (`link: 'verified-email'`, default; `'never'` is the only other value). **An unverified account is
  never linked, however unused it looks**: sessions and passkeys are deleted, so their absence proves
  nothing. Only an identity already linked heals one; operator steps: `wiki/Auth.md`.
- **A first provider sign-in is ONE write** (`CreateUserInput.account` + `emailVerifiedAt`).
- **`emailDomains` is what lets a registered issuer vouch for an address** (`email-domain-trust.ts`,
  shared with SAML). Without it (`oauth-link-rules.ts`) **an account it made
  opens to no other proof of the address**: a new door calls `assertNotHeld`. †
- **One sign-in route implementation** (`identity-provider-route-core.ts`) at
  `/auth/sso/:provider[/callback]` (the callback movable only by `callbackPath`); failure is coded JSON, success a 303 to `successPath`. †
- **A built-in callback hands `X_MFA_REQUIRED` on by `mfaPath` only**: 303 + the challenge in
  `__Host-x_mfa` (`mfa-handoff.ts`, the ONE challenge cookie: `mfaChallengeOf`, `mfaChallengeCookie`,
  `readMfaChallenge`, `clearMfaChallengeCookie`, `MFA_CHALLENGE_COOKIE` — all public). Never a URL, body or log
  line. No `mfaPath` → 401 with the `mfaPath` fix; a non-local path is `X_CONFIG_INVALID`.
- **`oidcLogin(auth, { issuer, toActor })` composes `oauthLogin`, never a second flow** (`oidc-*.ts`):
  discovery lazy + single-flight, failures back off to `OIDC_DISCOVERY_COOLDOWN_MS`, one `providerJwks`,
  `toActor` IS `resolveGrants`. Nothing fetched at import; empty issuer or blank `clientId` =
  `X_CONFIG_INVALID` on `assertConfigured()` and each leg. `oidcDevIdp()` (`@ultimat3/auth/oidc-dev`, off the barrel) throws outside `isLocal({ fallback: 'production' })`.
- Refresh is **not implemented**, so the framework **stores no provider token**: `accountFor`
  (`oauth-login.ts`) writes `accessToken: null, refreshToken: null`. The columns and `AuthAccount`
  fields stay; an app that stores tokens implements `linkAccount` itself.
- **`defineAuth({ providers })` defaults to `[]`** — name what you enabled.
- **A provider with no credentials answers the SAME 404 an unknown one does**: `credentialsFor`
  (`oauth-route.ts`) logs `auth.oauth.credentials_missing` and re-throws `oauthProviderUnknown`.
- **Nothing this package does not own reaches a published `cause:`** on the anonymous OAuth legs:
  an uncoded adapter throw logs `auth.oauth.uncoded_failure`, a rejecting `OAuthFetch` logs
  `auth.oauth.token_fetch_failed`, and the `POST /token` body is read as
  `providerDetail(response, 'coded-only')` (that request carries `client_secret`).
- **`x_users.mfa_secret` is SEALED** (`mfa-secret.ts`); an unsealed value is
  `X_MFA_SECRET_UNSEALED`. No plaintext fallback. †
- **`providerJwks` memoises only the DEFAULT client**; a caller supplying options gets its own.
- **A JWKS refresh is single-flighted through core's `singleFlight` with
  `deadlineMs = timeoutMs * 2`**; eviction frees the key, never the work, and a `generationFence`
  generation check (read, never `guard`) stops a superseded refresh overwriting the cache.
  `schedule` is injectable.
- **A failed JWKS refresh is rated and survivable, in `keyFor`, above the transport** (`JWKS_FAILURE_COOLDOWN_MS`,
  `JWKS_STALE_IF_ERROR_MS`; constants, no option). Full rule: `docs/history/auth.md`.
- **A success clears the ACCOUNT bucket and nothing else** — clearing the address bucket made the
  limiter inert against stuffing. A password proven with a second factor still owed clears
  NOTHING: `completeMfa` is what clears, or a repeat of the first leg wipes the wrong codes.
- **`MemoryAuthAdapter` enforces `x_users` uniqueness like Postgres and takes a `Clock`**
  (`authAdapterConformance` pins both adapters). †
- **`listUsersByOrg` orders by byte**: `collate "C"` in Postgres, a code-point compare in memory —
  never `localeCompare`, never UTF-16 `<` (`list-users-order.live.test.ts`, on an `en_US` db).
- Every `AuthAdapter` member is REQUIRED (a missing one is a compile error at `defineAuth`), except
  `getSessionWithUser`, `findUsersByIds`, `findVerification`, `replacePasswordHash`
  and `removeFromOrg`, with fallbacks; `listSessionsCreatedBefore` (without it no `ended` is announced);
  `replaceSecondFactor`, `listApiKeysByOrg`, `deleteEndedApiKeys`, `renamePasskey`, whose callers refuse (`adapter-gaps.ts`).
- **An org's keys are listed by `listOrgApiKeys`**: a page, ended keys marked, the hash never
  selected. A key's `name` is no part of token, hash or actor (`display-name.ts`).
- **An api key is its owner's credential**: `verifyApiKey` re-reads the owner after the secret
  matched, and refuses one in another org than the key (`memberOf`: an app's own membership table, only
  `true` is yes); `disableUser` and `removeFromOrg` revoke their keys. `grantsOf` gets the key's org. †
- **A new password, a disable and an authenticator end the sessions IN their write** (`endingSessions`): it raises
  `x_users.session_epoch`, and a session behind it (no stamp: 0) is none to any reader. No lock, no sweep. An app's
  adapter, a wrapper of ours too, sweeps after its COMMIT (`writeEndingSessions`). A challenge seals the hash digest.
- **Session events of a transaction wait for its COMMIT** (`tellOf`; `watched` asks the write, never the adapter); a
  revocation tells first. One person's are told one at a time (`inTurn`), and `rotated` after the claim, by its winner.
  Only `told` awaits a listener: past `TURN_MS` the session ends without it. Told after the end, or again,
  `listSessionIds` says who stands, and keeps what is theirs.
- **Every credential read is the primary's** (`primary-client.ts`); `findUsersByIds` alone is routed.
- **A session sweep runs twice** (`sweptTwice`): one DELETE misses what an open transaction rotated.
- **`verifyApiKey` refuses a relabelled `env`; `lastUsedAt` moves once per `API_KEY_TOUCH_MS`.** †
- **An authorization code is checked on `getCode`, spent by `takeCode` only after client, PKCE,
  redirect and resource held**; replay revocation needs the verifier. `pollDevice` takes the
  `clientId` and stamps nothing for another client's poll.
- **A key's scopes only ever shrink** (`apiKeyScopes`): wildcards refused, an owned key keeps only
  what its owner's grants cover. Never union with the owner's roles. †
- **`apiKeyResolver(() => store)` is the ONE token → caller mapping**; `X_API_KEY_INVALID` →
  `null`, all else rethrown. No second in-memory key store. †
- **`jwtBearerResolver` is its twin for an external JWT**: `checkWorkloadToken`'s checks, then
  scope, then `accept(raw)`. Every refusal — a throwing key source too — is `null` plus one
  `auth.jwt_bearer.refused` line naming the check, never a claim. `keys` is a thunk.
- Rotate the session id on any privilege change (`rotateSession`); **a new id, never a new
  lifetime**. A `passwordHash` change ends every other session. †
- **Every argon2 call goes through `kdfGate()`** (width 8, queue 64, `X_OVERLOADED`);
  `installKdfGate()` on `./adapter` is the ONE install point. †
- **MFA's second leg is `completeMfa(auth, challenge, code)`**; `X_MFA_REQUIRED`'s challenge is a
  `seal()` value. †
- **`mfa.required: true` is refused; `mfa.requiredFor(user)` is the rule.** Every door mints through `openSignIn`,
  which reads the account again AFTER the session; what mints a credential asks `refuseHeldActor()`.
- **`mfaSatisfied` says nothing was owed then**, never that a code was shown: `proveSecondFactor` asks.
- **A TOTP secret that decodes to zero bytes is NO key** (`X_MFA_SECRET_INVALID`), and the secret
  never reaches `cause:`/`fix:`. †
- **`TotpReplayGuard` is one atomic `claim(subject, step, at)`** (`claimBoth`: two or neither, never two `claim`s with the
  current phone's first); a rejection is none. **`memoryTotpReplayGuard`'s
  eviction ORDER is the guarantee.** Full rule: `docs/history/auth.md`.
- **Passkeys are verified by hand** (`passkey-*.ts`, `cbor.ts`, `cose-key.ts`): UV required, exact
  origin, compare-and-set counter, single-use challenges. †
- **Every client registration is screened in `storeClient`**, the route's and `registerClient`'s
  alike: a list value that is empty or holds whitespace is `X_AUTH_CLIENT_INVALID` (the Postgres
  store space-joins each list). The route answers RFC 7591 JSON first.
- **An anonymous registration is bounded, and reaped**: `purge` deletes an idle `d_` client nothing
  names, never an app-registered `c_` one. †
- **SAML = `samlIdentityProvider`**, no dependency: assertion signature required, one assertion,
  metadata keys only, replay via `auth.totpReplay`, `trustEmail: true` needs `emailDomains`;
  `honourSessionEnd` rides the MFA challenge too.

## Files

| File | Job |
|---|---|
| `auth.ts` | `defineAuth`, entity schemas, `login`/`register`/`authenticate`/`logout` |
| `policy-bridge.ts` | the one funnel: identity → `Actor`, all four `ActorKind`s |
| `session.ts` | two expiries, rotation, revocation, the cookie |
| `adapter.ts` | the seam; `builtin-adapter.ts` (Postgres, rows in `builtin-adapter-rows.ts`, keys in `api-key-postgres.ts`) + `memory-adapter.ts` |
| `users-by-ids.ts` | `findUsersByIds(adapter, ids)`: bounded, no duplicates, first-appearance order |
| `session-user.ts` | token → admitted session + its user: one join when the adapter has `getSessionWithUser`, else two reads |
| `tables.ts` (`./schema`) | every auth table the boot applies — `AUTH_TABLES`, the limiter and TOTP DDL, and `authorization-server-schema.ts` re-exported. `x_auth_lockouts` renders through db's `tableDdl`. A LEAF: it imports nothing else but `@ultimat3/db` (`schema-subpath.test.ts`), so `FRAMEWORK_SCHEMA` keeps the barrel off `ROLE=migrate` (`MIGRATE_CEILING`). Also on `.` |
| `adapter-subpath.ts` | `@ultimat3/auth/adapter`: the `authLimiter`/`totpReplay`/`authServerStore` port types, their installers and resets, and `installKdfGate` |
| `authorization-server-installed.ts` | the `authServerStore` slot: `authorizationServer()` with no `store` reads it per CALL (never captured: `runtime.ts` may build the server first); empty, Postgres over the ambient pool |
| `builtin-adapter-violation.ts` | a Postgres unique violation on an auth table → `authUniqueViolation` |
| `rate-limit.ts` | per-ip, per-account and per-org buckets as reservations, lockout, scope check, `loginFailed()` |
| `login-attempt.ts` | one attempt's reservations across the three buckets |
| `limiter-install.ts` | the host's install point: the limiter factory, what it built, its purge; the TOTP guard's |
| `oauth.ts` | `OAuthProvider`, PKCE, `beginOAuth`, the callback gate. No I/O, no env |
| `oauth-builtins.ts` | the two shipped IdPs (`github`, `google`), as data |
| `oauth-registry.ts` | the registry: `registerOAuthProvider`, `providerFor`, `oauthProviderIds`; test-only `registeredOAuthProviders` / `restoreOAuthProviders` (re-seals) |
| `oauth-discovery.ts` | `/.well-known/openid-configuration` → an `OAuthProvider` |
| `jwks.ts` | `crypto.subtle` signature verification, cached by `kid`, one shared in-flight refresh |
| `workload.ts` | a workload JWT (K8s SA / SPIFFE / IMDS / RFC 8693) → a `ServiceIdentity`; `checkWorkloadToken`, the verdict form |
| `jwt-bearer-resolver.ts` | an external bearer JWT → `{ actor, scopes } \| null` |
| `revocation.ts` | per-user, per-org and before-an-instant sweeps; `disableUser` (sessions and api keys) |
| `member-invite.ts` / `member-invite-marks.ts` | `defineMemberInvite`: a verification purpose keyed on (tenant, address), accept into `orgId` via `updatePrivileges`; revoke = link, plus membership + sessions only where a `joined` mark proves an invite granted it. The marks make a racing revoke win. `accept` names a state to the link's holder only |
| `unverified-account.ts` | does an unverified account have a live way in; `accept` asks |
| `link-login.ts` | `signInWithLink`: a consumed link → `LoginResult`, or `X_MFA_REQUIRED` and no session. Refuses a purpose not declared `signIn: true` (the built-ins never are) and an unverified account |
| `mfa-challenge.ts` | the sealed challenge `X_MFA_REQUIRED` carries, and `completeMfa` |
| `mfa-handoff.ts` | `mfaPath`: the challenge from a built-in callback to the app's page |
| `mfa-replay-postgres.ts` | the shared replay guard: the claim and the sweep. Its DDL is in `tables.ts` |
| `mfa-secret.ts` | the TOTP secret at rest: seal on write, open on read, the one-shot that seals older rows |
| `directory.ts` | `describeUser` (allow-list projection), `listOrgUsers`, external-id lookup |
| `privileges.ts` | `updatePrivileges` — the grant, the rotation, the sessions a changed password ends |
| `oauth-cookie.ts` | the handshake's server-side codec: seal, open, secret, TTL |
| `oauth-handshake-cookie.ts` | the handshake as a cookie: the sign-in routes' own name and seal |
| `sign-in-callback-path.ts` | the callback pattern: default or `callbackPath`, validated; mount, `redirect_uri`, provider segment |
| `oauth-exchange.ts` | `oauthCredentials` + the one POST to the token endpoint |
| `id-token.ts` | id token → claims this handshake may believe |
| `*-fixture.ts` | test-only, off `index.ts` |
| `oauth-profile.ts` | claims or userinfo → one `OAuthProfile`; `userinfoBody`, the one userinfo reader |
| `oauth-grant-context.ts` | `resolveGrants`' second argument: tokens, every id-token claim, a lazy subject-checked `userinfo()` |
| `oauth-login.ts` / `oauth-link-rules.ts` | profile → account link → session (`completeOAuthLogin`); what an issuer with no `emailDomains` may link |
| `email-domain-trust.ts` | `emailDomains`: screened once, for OIDC and SAML |
| `errors.ts` | the codes this package owns and borrows, their titles, the one `registerErrorCodes()` call, `AuthError`, and every non-OAuth factory |
| `oauth-errors.ts` | the OAuth refusals more than one OAuth module raises, and `restartAt`. A refusal with one thrower lives beside it |
| `oauth-route.ts` | `oauthLogin(auth)`, the OAuth policy over the sign-in route core |
| `oidc-discovery.ts` / `oidc-login.ts` / `oidc-dev-idp.ts` / `oidc-dev-store.ts` | one issuer discovered once on first use; `oidcLogin`, the wiring over `oauthLogin`; the in-process dev/test issuer; its capped, expiring memory |
| `oidc-dev-idp-caller.ts` | the dev issuer's authorize leg answers this machine alone, else 403 `X_FORBIDDEN` |
| `sign-out.ts` | `signOutHeaders({ session? })` — the expired session cookie plus `Clear-Site-Data: "cache", "storage"` (`SIGN_OUT_CLEAR_SITE_DATA`), never `"cookies"`. Secure contexts only |
| `subject-target.ts` | `authSubjectTarget({ executor, user })`: the identity tables as a `defineSubject({ targets })` entry, structural. Export = `AUTH_SUBJECT_COLUMNS` (never `password_hash`, `mfa_secret`, a recovery digest); erase = api keys, pending verifications, then the user (sessions, accounts cascade). |
| `passkey-login.ts` / `passkey-step-up.ts` / `passkey-evidence.ts` | the factories; the offline re-check. `passkey-verify.ts`, `passkey-assertion.ts`: every check; `*-postgres`/`*-memory` the store; `soft-authenticator.ts` (`./soft-authenticator`) the WebCrypto one tests sign with |
| `client-scope.ts` | `clientScopeOf(actor)`, the OPAQUE id for `<meta name="ultimate-scope">`: keyed SHA-256 (`SESSION_SECRET`, else a per-process key and one warning) over kind, id, impersonator; `''` anonymous |
| `identity-provider*.ts` | SSO port, `signInWithIdentity`, OIDC adapter, route core, state cookie, status table |
| `saml-*.ts` | SAML adapter: strict XML reader, exc-c14n, XML-DSig, response checks, metadata, AuthnRequest |
| `saml-test-idp.ts` / `saml-test-signer.ts` (`./saml-test-idp`) | the test IdP and signer, SHIPPED. Never on `.` |
| `mfa-enrolment.ts` / `totp-enrolment.ts` | `requiredFor` and whom it holds back; one set, and removed |
| `second-factor.ts` | a metered guess |

```bash
bun test ./packages/auth/
bun run --filter @ultimat3/auth typecheck
```

Gotchas:
- `errors.ts` registers only the codes this package **owns**, unconditionally; borrowed ones
  (`X_FORBIDDEN`, `X_NOT_IMPLEMENTED`, …) sit untitled in `AUTH_BORROWED_ERROR_CODES`. Never a
  `hasErrorCode()` guard.
- Tests run against `MemoryAuthAdapter`; `authAdapterConformance` and `authServerStoreConformance`
  (`@ultimat3/testing/conformance`) run memory and Postgres through one suite each. The two
  Postgres guards pair a scripted twin with a `*.live.test.ts` (skips without `TEST_DATABASE_URL`).

Why each rule above is shaped the way it is: [`docs/history/auth.md`](../../docs/history/auth.md).
