# @ultimat3/auth 🔐

**The output of authentication is an `Actor` from `@ultimat3/core`.** Nothing downstream
authorizes on a session row, a user row or an api key — http, actions, jobs and MCP all read
`ctx.actor` and hand it to `@ultimat3/policy`. One authz system, never two.

`bun add @ultimat3/auth` · guide: [Auth](https://github.com/developerz-ai/ultimate/wiki/Auth)

```ts
import { defineAuth, login, oauthLogin, postgresAuthAdapter } from '@ultimat3/auth';

declare const email: string;
declare const password: string;
declare const ip: string;

export const auth = defineAuth({
  adapter: postgresAuthAdapter(),          // or memoryAuthAdapter(), or your Better Auth binding
  session: { absoluteTtlMs: 30 * 864e5, idleTtlMs: 7 * 864e5 },
  password: { minLength: 12 },
  mfa: { issuer: 'Acme' },                // the authenticator app's name; `required` only as `false`
  providers: ['github', 'google'],       // REQUIRED to serve any OAuth route — the default is []
  link: 'verified-email',                 // the default; `'never'` is the only other value
});

const { actor, token, cookie } = await login(auth, { email, password, ip });

// Or by handle, for an app whose users are `@ada`: `defineAuth({ handles })` names the lookup from
// a normalised handle to the auth user's id, and `register(auth, { id, ... })` links the two rows.
const byHandle = await login(auth, { handle: 'ada', password, ip });

// "Log in with GitHub" is a link to /auth/sso/github. These two routes are what serves it.
const { start, callback } = oauthLogin(auth);
```

## Rules

- Every login failure throws `loginFailed()` from `rate-limit.ts`. Never a specific message.
- Session ids are opaque random tokens; only `sha256(secret)` reaches the database.
- Absolute and idle expiry are evaluated **independently**. Activity never moves the ceiling.
- PKCE is mandatory on every provider — `OAuthProvider.usesPkce` is the literal `true`, so
  `usesPkce: false` does not typecheck and there is no branch that skips the verifier.
- Recovery codes, verification tokens and api keys are hashed at rest and single-use.
- A verification token is consumed **only when its hash matches**, in the same statement — the
  store takes `(purpose, identifier, tokenHash)`. Consuming first and comparing afterwards made an
  unauthenticated wrong guess destroy the victim's live reset link.
- Guards assert on the actor. They never evaluate a policy.
- A user's `scopes` column reaches `Actor.scopes`, so a human can hold a scope. `permissions` is a
  different field and `hasScope()` does not read it.
- `verifySession` writes at most once per `idleSlideMs`, not once per request.
- The lockout counts attempts against one identity, so it has to be **one** count. `AuthLimiter`
  is async on every member and declares the policy it enforces; `defineAuth` refuses a limiter
  that disagrees with the app's declaration.
- An attempt is **reserved** before the KDF, never checked and recorded after it: `reserve(key)`
  counts the guess in the step that admits it, so a concurrent burst spends the allowance as it
  arrives. `refund(reservation)` gives one back on success; a failure calls nothing.

## The lockout across replicas

`memoryAuthLimiter` keeps its table in the process, so `maxAttempts: 5` at `replicas: 3` lets an
account survive 15 guesses and hides each replica's lockout from the other two. An app that runs
more than one process says so and brings a limiter that says the same:

```ts
import { type AuthAdapter, type AuthLimiter, defineAuth } from '@ultimat3/auth';

declare const adapter: AuthAdapter;
declare const myLimiter: AuthLimiter;

defineAuth({
  adapter,
  rateLimit: { maxAttempts: 5, scope: 'shared' },  // the whole fleet's allowance
  limiter: myLimiter,                              // whose policy says exactly the same
});
```

`Auth.rateLimit` is what an operator reads as "what this deployment enforces", so `defineAuth`
refuses any pairing that would make it a lie:

| Declared | Limiter's own `policy` | Result |
|---|---|---|
| `scope: 'process'` (default) | anything, same numbers | boots; the lockout is per replica |
| `scope: 'shared'` | `scope: 'shared'`, same numbers | boots; one count for the fleet |
| `scope: 'shared'` | `scope: 'process'` | `X_AUTH_LIMITER_NOT_SHARED` |
| `maxAttempts`/`windowMs`/`lockoutMs` | any of the three different | `X_AUTH_LIMITER_POLICY_MISMATCH` |

### The third bucket: one tenant

`account:<email>` and `ip:<addr>` were the only key shapes, so one tenant's misconfigured
integration hammering login from 400 addresses was capped by neither — each IP bucket allowed its
own quota, the account buckets protected individuals, and the shared limiter saturated behind
them. `orgKey(orgId)` is the third shape, reserved in `login()` once the address resolves to an org
and still before the KDF runs. A locked tenant answers `X_ACCOUNT_LOCKED` with no org id in it —
the id was looked up from the address the caller typed — and an attempt the tenant cap turns away
is not counted against the account or the address.

`rateLimit.orgMaxAttempts` is its own number, defaulting to `maxAttempts * 20`: a whole tenant
sharing five attempts is a denial of service against that tenant. A success on one member's
account clears the **account** window and deliberately not the tenant one — otherwise the traffic
that proves the tenant is alive is also the traffic that resets its cap. Pass `orgLimiter` to
`defineAuth` to share those counters across replicas; unlike `limiter`, it is not required under
`scope: 'shared'`, because a tenant cap is a throughput ceiling and not a guessing allowance.

## Service-to-service

`verifyWorkloadToken` is the one function, and it reads all three shapes because they are all the
same JWT: a Kubernetes projected service-account token, a SPIFFE JWT-SVID, and a cloud IMDS token.
It is also the shape RFC 8693's `subject_token` takes.

```ts
import { actorFromService, jwksClient, verifyWorkloadToken } from '@ultimat3/auth';
import { type Clock } from '@ultimat3/core';

declare const clock: Clock;
declare const token: string;

const { identity } = await verifyWorkloadToken({
  token,
  issuers: ['https://kubernetes.default.svc'],
  audience: 'https://ledger.internal',
  keys: jwksClient({ provider: 'k8s', jwksUri: 'https://kubernetes.default.svc/openid/v1/jwks' }),
  clock,
});
const actor = actorFromService(identity);   // kind: 'service', id: the caller's own sub
```

Signature first, then issuer, audience, `exp` and `nbf`. `scope` (space-delimited) or `scp` (an
array) become the actor's scopes; a token with neither carries none. There is no trusted-channel
exemption here — the token arrived in a header. The `WorkloadToken` also carries `raw`, the whole
decoded payload, read only after every check held — an issuer's own claim (`tid`, `groups`) is the
app's to judge. `checkWorkloadToken` is the same checks as a verdict naming the one that refused.

### An external issuer's bearer, as a `resolveToken`

`jwtBearerResolver` is `apiKeyResolver`'s twin for a JWT some other issuer minted — an IdP's token
an agent presents to the app's MCP endpoint or a bearer mount:

```ts
import { actorFromService, jwksClient, jwtBearerResolver } from '@ultimat3/auth';

const ISSUER = 'https://login.example.com/tenant-a/v2.0';
const keys = jwksClient({ provider: 'idp', jwksUri: `${ISSUER}/discovery/v2.0/keys` });

/** `resolveToken: resolveAgent` — on the mount, and on `defineAppMcp()`. */
export const resolveAgent = jwtBearerResolver({
  keys: () => keys,
  issuers: [ISSUER],
  audience: 'api://ledger',
  requiredScope: 'ledger.agent',
  accept: (raw) => raw['tid'] === 'tenant-a',
  actorOf: (token) => actorFromService(token.identity),
});
```

| Presented | Answer |
|---|---|
| a token every check accepts | `{ actor: actorOf(token), scopes }` — the token's `scope`/`scp` as a `Set` |
| bad signature or `alg: none`, wrong issuer or audience, expired, not yet valid, without `requiredScope`, refused by `accept` | `null`, plus one `auth.jwt_bearer.refused` log line naming the check — never a claim's value, never the token |
| a key set that cannot be read, or an unknown `kid` | `null` (`check: 'key-set'`): fail closed, and the two look the same |
| an `accept` or `actorOf` that throws | the throw — the app's bug, not a verdict |

`keys` is a THUNK read when a token arrives, so discovery opens no network at import; hold the
client and return it. The mount answers `null` as `401 X_UNAUTHENTICATED`.

**mTLS is out of scope.** TLS termination is the mesh's job ([axiom
7](../../docs/idea/README.md)); the framework's part is reading a trusted
`x-forwarded-client-cert` through `@ultimat3/http`'s trusted-proxy seam, which that package owns —
and only once the app declares `configureHttp({ trustClientCertHeader: true })`: trusting the
proxy's `x-forwarded-for` is not a promise that it strips a certificate header the client sent.

`maxKeys` is not compared — it bounds one process' table, not a limit. A custom limiter therefore
does **not** own its own configuration: the policy stays the app's single statement of the limits,
and the boot check is what keeps it true.

**A shared limiter ships, `As of 2026-10`** — `postgresAuthLimiter({ executor, clock, policy })`,
one table (`x_auth_lockouts`), one row per key holding the instants still inside the window, so
the window still SLIDES across replicas and a take is ONE statement: forty concurrent guesses
against `maxAttempts: 5` are admitted five times. Until it landed,
`scope: 'shared'` was a declaration nothing in the framework could satisfy while `x new` scaffolded
`replicas: 2` — `maxAttempts × 2` guesses per account. `executor` is a `PgExecutor`, anything
speaking `query(text, values)`; **never `Bun.sql`**, whose `.query` is `undefined`.

```ts
import {
  type AuthAdapter,
  type AuthRateLimitPolicy,
  DEFAULT_AUTH_RATE_LIMIT,
  defineAuth,
  orgRateLimit,
  type PgExecutor,
  postgresAuthLimiter,
} from '@ultimat3/auth';
import { type Clock, systemClock } from '@ultimat3/core';
import { db, type SqlFragment } from '@ultimat3/db';

declare const adapter: AuthAdapter;
const clock: Clock = systemClock;

// The client this process already opened, wrapped in one line.
const client = db();
const executor: PgExecutor = {
  query: <R>(text: string, values: readonly unknown[]): Promise<readonly R[]> =>
    client.query<R>({ text, values } satisfies SqlFragment),
};

const rateLimit: AuthRateLimitPolicy = { ...DEFAULT_AUTH_RATE_LIMIT, scope: 'shared' };

defineAuth({
  adapter,
  clock,
  rateLimit,
  limiter: postgresAuthLimiter({ executor, clock, policy: rateLimit }),
  orgLimiter: postgresAuthLimiter({ executor, clock, policy: orgRateLimit(rateLimit) }),
});
```

Both limiters share one table: the keys are prefixed (`account:`, `ip:`, `org:`) and every limit
travels as a statement parameter, so the tenant bucket's wider allowance cannot leak into the
account bucket's. It reports `maxKeys: undefined` — there is no in-process table to bound — and
the table does not forget on its own.

**The database's clock times it** (`As of 2026-12`): replicas share the row and no clock, so one an hour
ahead locked an account for 75 minutes instead of 15, and one an hour behind gave whoever is guessing a
second allowance. Under `test` it is `clock`, the one a suite freezes (`timeFrom: 'store' | 'caller'`
says it by hand). An instant more than a minute ahead was stamped by a wrong clock and counts as made
now: the lockout ends one `lockoutMs` from the next try, which is refused, and the attempts still count.
`memoryAuthLimiter` does the same in a process whose clock is set back.

A limiter of your own implements the same five members:

| Member | Contract |
|---|---|
| `reserve(key)` | count one attempt atomically; `X_ACCOUNT_LOCKED`, counting nothing, while the key is locked; the attempt that fills the window is admitted and starts the lockout. Answers `{ key, atMs }` |
| `refund(reservation)` | remove that ONE attempt, and lift a lockout the window no longer justifies |
| `recordSuccess(key)` | clear the key — its window and its lockout |
| `lockedUntil(key)` / `reset()` | the live deadline or `null`; drop everything |
| `purgeExpired?()` | only for a limiter backed by a table |

**An app does not have to write any of that, `As of 2026-08-22`.** The boot fills a seam and every
`defineAuth` in the process picks it up:

```ts
// The HOST's code, not an app's: `@ultimat3/cli`'s boot does exactly this. The installer is on
// `@ultimat3/auth/adapter` only (31.0.0) — the `.` barrel carries no setter.
import { type PgExecutor, postgresAuthLimiter } from '@ultimat3/auth';
import { installAuthLimiters } from '@ultimat3/auth/adapter';
import type { Clock } from '@ultimat3/core';

declare const bootExecutor: PgExecutor;
declare const bootClock: Clock;

// In the HOST, before the app's modules import.
installAuthLimiters((policy) =>
  postgresAuthLimiter({ executor: bootExecutor, clock: bootClock, policy }),
);
```

A **factory** and not a limiter, because the host runs before the app: `defineAuth` compares what a
limiter enforces against what the app declared, so a limiter built at boot on the framework
defaults would be `X_AUTH_LIMITER_POLICY_MISMATCH` for every app that tuned its numbers. The
factory is called once per bucket, with the resolved policy, so the two halves cannot disagree.
Precedence is `defineAuth({ limiter })` → the installed factory → `memoryAuthLimiter`, and
`resetAuthLimiters()` (also `@ultimat3/auth/adapter`) puts the per-process default back. `@ultimat3/cli`'s `startServices` calls it
on every boot, so a scaffolded app gets a fleet-wide lockout with nothing to remember.

The table does not forget on its own, and `purgeAuthLimits()` is the framework's reader for that:
it drops every key whose window has emptied and whose lockout has expired, measured against the
clock the attempts were timed by, and it sweeps only the WIDEST window installed — a sweep on a
narrower one deletes attempts another limiter is still counting, which hands a sprayer them back.
`@ultimat3/jobs`' `purge()` job is what calls it hourly; `x dev` and every role container declare
that sweep at boot.

## Providers are a registry, not a union

`OAuthProviderId` is `string`, and `registerOAuthProvider()` is the one way a provider gets in —
the two built-ins go through the same call. Before 1.3.0 the id was `keyof typeof
OAUTH_PROVIDERS` over `github | google | apple`, so an enterprise OP was **unrepresentable**: the
constraint was a type, there was no runtime escape, and the only ways out were forking the package
or bypassing OAuth entirely and losing PKCE, the sealed handshake, issuer pinning and account
linking with it. There is still no unregister: `registeredOAuthProviders()` /
`restoreOAuthProviders(providers)` are test-only, the pair `@ultimat3/testing`'s rerun seam uses.

```ts
import { discoverOAuthProvider, registerOAuthProvider } from '@ultimat3/auth';

// By hand, when you know the four endpoints:
registerOAuthProvider({
  id: 'bigco-sso',
  authorizeUrl: 'https://sso.bigco.test/oauth2/v1/authorize',
  tokenUrl: 'https://sso.bigco.test/oauth2/v1/token',
  userInfoUrl: 'https://sso.bigco.test/oauth2/v1/userinfo',
  userEmailsUrl: null,
  issuers: ['https://sso.bigco.test'],
  jwksUri: 'https://sso.bigco.test/oauth2/v1/keys',
  scopes: ['openid', 'email', 'profile'],
  usesPkce: true,          // the literal `true`; `false` does not typecheck, for anyone
  usesNonce: true,
  clientIdEnv: 'BIGCO_SSO_CLIENT_ID',
  clientSecretEnv: 'BIGCO_SSO_CLIENT_SECRET',
});

// Or read them once at boot, from the issuer's own discovery document:
registerOAuthProvider(await discoverOAuthProvider({ id: 'bigco-sso', issuer: 'https://sso.bigco.test' }));
```

| Call | Answers |
|---|---|
| `registerOAuthProvider(provider)` | the frozen provider; `X_OAUTH_PROVIDER_DUPLICATE` on a second claim of one id |
| `providerFor(id)` | the provider, or throws `X_OAUTH_PROVIDER_UNKNOWN` — never `undefined` |
| `hasOAuthProvider(id)` | whether the id is registered |
| `BUILTIN_OAUTH_PROVIDER_IDS` | the two shipped ids — the only list an **anonymous** refusal is built from, and it is named in the `auth.oauth.refused` log line, never in the response body |
| `oauthProviderIds()` | every registered id, live. **NOT** what `defineAuth({ providers })` defaults to — that is `[]`, so an app names what it enabled |

`discoverOAuthProvider` refuses a document with no `jwks_uri`: without a key set there is nothing
to check an id token's signature against, and the token-endpoint TLS exemption below is a thing a
caller declares, not one a provider inherits by omission. It refuses a document whose `issuer` is
not the one asked for, too (OIDC Discovery §4.3).

**`emailDomains`** (`As of 2026-12`), on `oidcLogin(auth, { … })`, `discoverOAuthProvider` and
`oidcIdentityProvider`: the exact domains this issuer may vouch for, the statement
`samlIdentityProvider` already asks for. An address outside them is read as unverified, so it
neither links nor creates an account; an empty list or anything but a plain domain is
`X_CONFIG_INVALID`. State it for every issuer one customer or company runs: its admin can assert any
address. Left out, an issuer the app registered links only to an account of the org the sign-in's
grants name, one it already signs in, or, when the grants name no org, one with no org and no other
provider. The last is logged (`auth.oauth.linked_without_email_domains`); any other account at that
address is
`X_UNAUTHENTICATED`, its `fix:` naming the option. The two built-ins need none. An account such an
issuer makes is created unstamped, the address recorded on its link (`AuthAccount.unprovenEmail`):
its own people sign in to it, and any other proof of the address (another provider,
`signInWithLink`, `updatePrivileges` with a `passwordHash` and no session of theirs, an invite
accepted with no session) is `X_UNAUTHENTICATED` until `emailDomains` cover it. An `AuthAdapter` of
your own stores the field with the link and overwrites it on every `linkAccount`, absent included.

**Public clients** (`As of 2026-10-18`). `tokenEndpointAuth` on the provider — or on
`discoverOAuthProvider({ tokenEndpointAuth })`, or per exchange on `credentials` — says how the
client authenticates at the token endpoint:

| `tokenEndpointAuth` | Secret read from `clientSecretEnv` | Sent |
|---|---|---|
| absent / `'client_secret_post'` | required (`X_ENV_MISSING`) | `client_secret` in the form body — the behaviour before the option |
| `'client_secret_basic'` | required | `Authorization: Basic base64(urlencode(id):urlencode(secret))`; no `client_secret` in the body |
| `'none'` | not read; a leftover value is ignored | no secret at all — `client_id` and the PKCE `code_verifier` only |

```ts
import { discoverOAuthProvider, registerOAuthProvider } from '@ultimat3/auth';

registerOAuthProvider(
  await discoverOAuthProvider({
    id: 'equipo',
    issuer: 'https://sso.example.test',
    tokenEndpointAuth: 'none', // needs EQUIPO_CLIENT_ID only
  }),
);
```

PKCE stays mandatory for all three: for a public client it is the only thing binding the code to
the browser that started the flow.

**SAML 2.0 is supported natively since 31.0.0** — see [SSO: one IdentityProvider port, OIDC and
SAML](#sso-one-identityprovider-port-oidc-and-saml). No dependency: the XML reader, exclusive c14n
and XML-DSig verification are this package's own, held to xmlsec-signed vectors.

## Id token signatures

`verifyIdToken({ keys })` is **required** to say where its trust comes from. There is no default,
because a default is what silently makes a second door as trusting as the first.

| `keys` | Means |
|---|---|
| `'token-endpoint-tls'` | this token came off a TLS response from the provider's own token endpoint — the one case OIDC Core 3.1.3.7 exempts. Since 26.0.0 the login flow uses it only for a provider with no `jwksUri`, or when the app names it |
| a `JwksKeySource` | the signature is checked. `providerJwks(providerFor(id))`, or `jwksClient({ provider, jwksUri })` |

**The login flow verifies the signature by default** (26.0.0). `exchangeOAuthCode`, and with it
`completeOAuthLogin` and `oauthLogin`'s callback, checks the id token against the provider's
published key set (`providerJwks`, cached per provider, one fetch per TTL) whenever the provider has
a `jwksUri` — Google and every discovered provider do; GitHub issues no id token. The token-endpoint
exemption trusts every hop the response crossed (a TLS-inspecting proxy, a bad DNS answer); a
signature trusts only the provider. A bad signature is `X_OAUTH_TOKEN_INVALID` (400) and no session.

**An IdP outage does not end every login.** A failed refresh leaves a key already held answering for
one more hour past its TTL (`JWKS_STALE_IF_ERROR_MS`), logged `auth.jwks.stale_served`; past it,
`X_OAUTH_EXCHANGE_FAILED`. No fetch runs within 30 s of a failed one (`JWKS_FAILURE_COOLDOWN_MS`),
so a forged `kid` costs no request during an outage. Both are constants, not options.

| Where | Option | Default |
|---|---|---|
| `exchangeOAuthCode(handshake, callback, { keys })` | `keys?: IdTokenKeys` | the provider's key set, else `'token-endpoint-tls'` |
| `completeOAuthLogin(auth, { idTokenKeys })` | `idTokenKeys?: IdTokenKeys` | same |
| `oauthLogin(auth, { idTokenKeys })` | `idTokenKeys?: (provider) => IdTokenKeys \| undefined` — asked per callback; `undefined` = the default | same |

```ts
import { type Auth, oauthLogin } from '@ultimat3/auth';

declare const auth: Auth;

// An egress that cannot reach one provider's jwks_uri: name the exemption for that provider only.
// `undefined` keeps every other provider on the default — never `providerJwks(providerFor(id))`
// here, which throws for GitHub: it publishes no jwks_uri.
export const login = oauthLogin(auth, {
  idTokenKeys: (provider) => (provider === 'bigco-sso' ? 'token-endpoint-tls' : undefined),
});
```

```ts
import { providerFor, providerJwks, verifyIdToken } from '@ultimat3/auth';
import { type Clock } from '@ultimat3/core';

declare const clock: Clock;
declare const clientId: string;
declare const idToken: string;
declare const nonce: string;

const keys = providerJwks(providerFor('bigco-sso'));
const claims = await verifyIdToken({ provider: 'bigco-sso', idToken, clientId, nonce, clock, keys });
```

`crypto.subtle` covers RS256 and ES256, so this costs no dependency. `HS256` and `alg: none` are
refused before a key is even looked up — a symmetric algorithm verified against a *public* key set
is the classic algorithm-confusion forgery. Keys are cached by `kid` with a TTL and one unknown
`kid` triggers exactly one refetch, so a rotation heals itself.

Wire an unsolicited token — IdP-initiated login, `response_mode=form_post`, back-channel logout,
token exchange — to anything that does **not** check the signature and an attacker posts a
self-minted JWT with the right `iss`, your `aud`, a VP's `sub` and tomorrow's `exp`, and gets a
session. That is account takeover with no credential, and it is what this exists to stop.

## What an SSO user is allowed to do

`oauthLogin(auth, { resolveGrants })`. **Omit it and a first-time SSO user is created with
`roles: []` and `orgId: null`** — an actor every `can()` denies, and a tenant-scoped read that
throws before the query is built. SSO "works" and the person can do nothing until somebody runs
SQL, so the omission logs `auth.oauth.user_created_without_grants` rather than passing silently.

```ts
import { type Auth, oauthLogin } from '@ultimat3/auth';

declare const auth: Auth;
declare const directory: {
  lookup(email: string | null): Promise<{ orgId: string; groups: readonly string[] }>;
};
declare function toRole(group: string): string;

oauthLogin(auth, {
  resolveGrants: async (profile) => {
    const member = await directory.lookup(profile.email);
    return { orgId: member.orgId, roles: member.groups.map(toRole), scopes: [] };
  },
});
```

It is a **seam and not a group-to-role table**: which IdP group means which role is business
convention and business convention never ships ([axiom
8](../../docs/idea/19-mechanism-not-convention.md)). What the framework owns is calling it on
**every** login — so removing somebody from a group in the IdP takes effect at their next sign-in,
rather than never. A seam that returns the stored answer writes nothing.

**A sign-in that takes the account out of its org leaves behind what was held there** (`As of 2026-12`).
When the seam names another `orgId` than the row has, or `null`, then `roles` and `scopes` it does not
name are cleared, and so are the direct `permissions`, which it cannot name: the owner of one org is not
the owner of the next. `auth.oauth.org_change_cleared_grants` logs which, never what. `null` also revokes
the person's API keys that name an org. Name the `roles`
whenever you name the `orgId`. An account in no org that joins its first keeps what it has.

**The profile is not all the IdP said.** `resolveGrants(profile, context)` takes a second argument
(`OAuthGrantContext`) for an IdP that keeps authorization facts off the id token — groups,
entitlements, an `allowed_oauth_apps` claim served on `/userinfo` only:

```ts
import { defineAuth, memoryAuthAdapter, oauthLogin } from '@ultimat3/auth';

const auth = defineAuth({ adapter: memoryAuthAdapter(), providers: ['google'] });

export const { start, callback } = oauthLogin(auth, {
  resolveGrants: async (_profile, context) => {
    const claims = await context.userinfo();
    const apps = Array.isArray(claims['allowed_oauth_apps']) ? claims['allowed_oauth_apps'] : [];
    return apps.includes('ledger') ? { roles: ['member'] } : { roles: [] };
  },
});
```

| `context.` | What it is |
|---|---|
| `provider` | the provider id this login came through |
| `tokens` | the exchange's `OAuthTokens`, in flight — the framework stores none of them; keeping one is the app storing a credential |
| `idTokenClaims` | every claim of the VERIFIED id token, the ones `OAuthProfile` drops included (`hd`, `groups`); `null` without one |
| `userinfo()` | the provider's userinfo body, every claim, read with the access token — lazily (no call, no request) and at most once per login; none at all when the profile was already read off userinfo (GitHub), whose body it hands back. A body naming another `sub` is `X_OAUTH_EXCHANGE_FAILED`; so is a provider with no userinfo endpoint, and a failed read, which is not remembered |

## MFA — TOTP and recovery codes

TOTP is pure functions over a secret and a clock; what is STORED goes through two writers and one
reader, `As of 2026-10`: the secret is sealed at rest, and a recovery code is consumed atomically.

Two requests, and **the secret of the first is the one the second needs**: a new one never matches the code
on the phone. Hand it to the page sealed, under a purpose that names the session, and it is good for nobody
else: a form somebody else forged cannot bring a secret of theirs.

```ts
import { type Auth, confirmTotpEnrolment, enrolTotp } from '@ultimat3/auth';
import { type Actor, isUltimateError, openText, seal } from '@ultimat3/core';

declare const auth: Auth;     // the `defineAuth` at the top — `enrolTotp` reads `auth.mfa.issuer`
const setupOf = (actor: Actor) => ({ purpose: `totp-setup:${actor.sessionId}` });

/** The page with the QR code. `setup` goes in a hidden field of its form, never in a URL. */
export async function startEnrolment(actor: Actor, email: string) {
  const { secret, uri } = enrolTotp(auth, { account: email });   // uri: otpauth://…  the QR code
  return { uri, setup: await seal(secret, setupOf(actor)) };
}

interface Posted {
  readonly setup: string;
  readonly code: string;               // what the phone shows
  readonly currentCode?: string;       // the two a page shows only once it is asked for them
  readonly currentPassword?: string;
}

/** That form, posted. `actor` is `ctx.actor`, never an id it carried; `ip` is the caller's. */
export async function finishEnrolment(actor: Actor, ip: string | null, posted: Posted) {
  const secret = await openText(posted.setup, setupOf(actor));   // X_SEAL_INVALID: not this session's, start again
  try {
    // Field by field: spread, a posted `secret` or `actor` would take the place of these.
    const enrolled = await confirmTotpEnrolment(auth, {
      actor,
      secret,
      ip,
      code: posted.code,
      currentCode: posted.currentCode,
      currentPassword: posted.currentPassword,
    });
    if (enrolled === null) return { again: 'code' };   // wrong or spent, nothing changed: same `setup`, next code
    // Send the cookie: the session id was rotated, the old one is dead. Show the codes ONCE.
    return { cookie: enrolled.cookie, recoveryCodes: enrolled.recoveryCodes };
  } catch (error) {
    if (!isUltimateError(error) || error.code !== 'X_MFA_REQUIRED') throw error;
    // 'currentCode' or 'currentPassword': show that field. `null`: send them to sign in, and back here.
    return { ask: error.meta?.['field'] ?? null };
  }
}
```

`confirmTotpEnrolment` stores the secret sealed with ten new recovery codes, keeps the session that showed
the code (rotated, same end) and **ends every other session of the account**, in one write: a process that
dies there leaves nothing changed, or that one session alone. A sign-in stored in that same moment is over with the
others ([in full](../../wiki/Auth.md#requiring-an-authenticator-what-it-protects-and-what-it-does-not)).
It refuses a caller with no sign-in session of their own (an API key, somebody impersonating:
`X_UNAUTHENTICATED`).

**The first authenticator takes a recent sign-in**, or a lifted cookie could add the thief's phone and lock the
owner out. Within 15 minutes of signing in (`RECENT_SIGN_IN_MS`) nothing more is asked. Later it is `X_MFA_REQUIRED`: show a password
field and pass it as `currentPassword`, or, for somebody who has no password, send them to sign in and back.
A wrong password counts with the sign-in's.

**Replacing an authenticator takes a code of the one in use**, or a password alone could swap the owner's
phone: pass `currentCode`. Without it, or with a wrong or spent one, the call is `X_MFA_REQUIRED` and nothing
changed: show the field and ask again. Guesses count with the sign-in's (`X_ACCOUNT_LOCKED`); hand over `ip`
as you do to `completeMfa`. **Of two calls at once the first to write counts**, and the other hears the same
`X_MFA_REQUIRED`: whoever is told it worked holds the phone the account has. `null` costs no recovery code.
In a `repeatable read` transaction of yours the later one is `X_DB_SERIALIZATION_FAILURE`: run it again.

| The person | `currentCode` |
|---|---|
| has the old phone | the six digits it shows now |
| lost it, and is signed in | one recovery code |
| lost it, and is signed out | two recovery codes: one signs them in (`completeMfa`), another replaces the phone. Say so where you show the codes |
| has neither | not theirs to do alone: you check who they are, then [give the account back](../../wiki/Auth.md#giving-an-account-back) |

**Turning it off is `removeTotpEnrolment(auth, { actor, currentCode, ip })`**, `As of 2027-01`. It asks for the same
code, clears the secret and the recovery codes, keeps this session (rotated: send `cookie`) and ends every other one,
in one write. It answers what `login()` does, or `null` where there was no authenticator. Never clear `mfaSecret`
with `updateUser`, and never after `completeMfa`: that ends the session the page is on, or leaves the others live.
Somebody `mfa.requiredFor` names is held back again from then on. An account that changes before each of its four
writes keeps its authenticator, its codes and its sessions: `X_MFA_REQUIRED`, and they try again.

Checking a code at sign-in is `completeMfa` (below) — it opens the secret, meters the guess and
refuses a spent code; an app does not call `verifyTotp` on a stored secret itself.

**The secret at rest is sealed** under the app's master key (`purpose: 'auth:x_users.mfa_secret'`).
A TOTP seed is symmetric, so it cannot be a digest — and in the clear, a dump of `x_users` was
every enrolled user's second factor.

| | |
|---|---|
| write | `confirmTotpEnrolment` on the page a person enrols on. `saveTotpSecret(auth, userId, secret)` is the bare write, for an import or a script: it asks for no code, so for somebody `mfa.requiredFor` names who has **no authenticator yet** it ends every session and drops the recovery codes, in one write, or is `X_MFA_REQUIRED` with nothing written where they enrolled themselves meanwhile. Anybody else, one who already has an authenticator included, keeps both. Both refuse a secret nothing can derive a code from (`X_MFA_SECRET_INVALID`) and need the master key (`X_SEAL_KEY_MISSING`) |
| read | `openTotpSecret(stored)` — **refuses a value that is not sealed** (`X_MFA_SECRET_UNSEALED`, fix `x auth seal-mfa --json`). There is no plaintext fallback, by decision: a fallback kept "for now" is a plaintext column forever |
| rows from before sealing | `x auth seal-mfa` once, or `sealMfaSecrets({ adapter })` on an adapter of your own — idempotent, answers `{ sealed, alreadySealed, skipped }`; each write is a compare-and-set (`adapter.replaceMfaSecret`), so a re-enrolment mid-run is `skipped`, never overwritten. `x doctor` reports how many are left |

| Call | Answers |
|---|---|
| `enrolTotp(auth, { account, issuer?, secret? })` | `{ secret, uri, digits, periodSeconds }` — `issuer` omitted is `auth.mfa.issuer`, `secret` omitted mints one |
| `verifyTotp({ secret, code, at, drift?, usedSteps? })` | `{ ok, step }`. `step` is the window the code belonged to, `null` on no match |
| `TotpReplayGuard` | one atomic method, `claim(subject, step, at): Promise<boolean>`: `true` the first time, `false` for a replay. A store that cannot answer rejects: a down database is a fault, never a wrong code. And `claimBoth?(subject, [one, other], at): Promise<readonly number[]>`, optional until the next major: two different steps spent in one atomic step, or neither; answers those that were spent already, `[]` when both are now. Replacing an authenticator takes a code of each phone, and a refused one costs the other nothing. Without it the new phone's step is claimed first: the current code is never spent for a refused replacement, and the new one is where the current one was spent before |
| `memoryTotpReplayGuard(drift?, maxSubjects?)` | the in-process guard, `{ claim, claimBoth, isUsed, size }`. The default only where no host installed one |
| `postgresTotpReplayGuard({ executor })` | the shared guard: `x_totp_steps` (`SQL_TOTP_REPLAY_TABLE`), one `insert … on conflict do nothing` per claim, one all-or-nothing `insert` for two (on a savepoint inside a transaction of yours, which a code already spent leaves usable), `purgeExpired(nowMs)` for the sweep. A framework boot installs it |
| `installTotpReplay(() => guard)` (`@ultimat3/auth/adapter`) / `resetTotpReplay()` (both `@ultimat3/auth/adapter`) | the host's install point, beside `installAuthLimiters`. Precedence: `defineAuth({ totpReplay })` → the installed factory → memory |
| `generateRecoveryCodes(count = 10)` | `{ codes, hashes }`. `codes` is shown once and is never re-derivable |
| `recoveryCodeHash(code)` | what a code is stored and looked up as — dashes, spaces and case removed first. `auth.adapter.consumeRecoveryCode(userId, hash)` removes it in ONE statement and answers whether it was there, so two requests carrying one code cannot both redeem it |
| `totpStep(at, stepSeconds?)` / `totpCode(secret, step, digits?)` | the RFC 6238 halves, for a test that has to mint a valid code. `totpCode` throws `X_MFA_SECRET_INVALID` on a secret that decodes to zero bytes |

**A secret the decoder cannot read verifies nothing, `As of 2026-08`.** `base32Decode` answers
zero bytes for any character outside the alphabet and for `''`, and an HMAC keyed with zero bytes
is a valid HMAC — so `totpCode` used to hand back a six-digit code derived from no secret at all,
one stream *every* malformed row in the table verified against, computable by anyone. Three
answers now, and they differ because their callers do: `verifyTotp` returns `{ ok: false, step:
null }` (a broken stored credential is the generic failure, the rule `verifyAgainst` follows for a
hash Bun cannot read — never a throw into the login path, never an oracle); `totpCode` throws
`X_MFA_SECRET_INVALID`, because there is no code an unreadable secret is entitled to; and
`enrolTotp` throws the same code on an imported `secret`, so a value nothing can ever check never
reaches the table. A minted secret is readable by construction. Note the direction of the failure:
a `mfa_secret text not null default ''` column now locks that account out of its second factor
instead of accepting a code nobody had to know — re-enrol it with `enrolTotp(auth, { account })`.

`TOTP_DIGITS` (6), `TOTP_STEP_SECONDS` (30) and `TOTP_DRIFT_STEPS` (±1 window) are exported so an
app's own copy of the parameters cannot disagree with the verifier's.

A step is remembered per **subject**, not globally: a code is valid for `drift` windows either
side of now, so without the guard the same six digits log in twice inside a minute. `verifyTotp`
answers `{ ok: false, step }` — the step still named — when `usedSteps` already holds it, which is
how a replay is told apart from a wrong code.

The guard's table is **bounded** (`DEFAULT_MAX_TOTP_SUBJECTS`, 10,000), because a per-subject map
that only ever grows is one process' lifetime away from an OOM. A subject whose every remembered
step has fallen below the drift floor is *forgotten* — `verifyTotp` can never offer that step
again, so the entry answers exactly as a missing one — and only if that is not enough does the cap
evict live state, furthest from the live window first. The order is the guarantee: evicting a
subject makes a step they have already spent replayable, so the subject who just authenticated is
always the last one out.

**Who must have an authenticator: `mfa.requiredFor`, `As of 2026-12`.** Your app says who, everybody,
whoever holds a role, whoever's org switched it on, and auth holds them to it:

```ts
import { type AuthUser, defineAuth, memoryAuthAdapter, owesMfaEnrolment } from '@ultimat3/auth';
import type { Actor } from '@ultimat3/core';

declare function orgRequiresMfa(orgId: string | null): Promise<boolean>; // your own switch, cached

export const auth = defineAuth({
  adapter: memoryAuthAdapter(),
  mfa: { requiredFor: (user: AuthUser) => orgRequiresMfa(user.orgId) },
});

/** At the top of your signed-in pages: where this person must go first, if anywhere. */
export const mustVisit = (actor: Actor | null): string | null =>
  owesMfaEnrolment(actor) ? '/account/security?required=1' : null;
```

| Somebody it names | |
|---|---|
| who has no authenticator | is signed in, at every door (password, mailed link, provider, passkey), with **no role, permission or scope**: every `can()` denies them. `id`, `orgId` and `sessionId` are there, for the enrolment page. `owesMfaEnrolment(actor)` is `true` |
| who is held back that way | adds no other way in: registering a passkey, `issueApiKey` and approving an OAuth or device grant are `X_FORBIDDEN` until they have enrolled |
| who enrols (`confirmTotpEnrolment`) | goes on in the one session that showed the code. Every other one ends, those opened before you switched the rule on included |
| who has one | is never asked about; `X_MFA_REQUIRED` and `completeMfa` as below |

It is asked at each sign-in and on **every request** of somebody without an authenticator, so a switch
counts at the next request: answer from the row or from something cached. Only `false` lets them past. A
**live socket** hears of the switch when it next re-checks its credential: within five and a half minutes,
sooner with `configureAuthenticator(resolve, { credentialTtlMs })`. A rule that throws fails the request, but an open
socket keeps what it had and asks again, until `reauthFailureLimitMs` if you set it there too.

The action they enrol with takes `policy: signedIn()` from `@ultimat3/policy`: any person signed in,
whatever they hold. `can()` and `canActor()` refuse exactly these people, and `allow()` lets strangers in.
A page that checks nothing but "signed in" still opens for them: send them away from it with
`owesMfaEnrolment`. A passkey does not count as the authenticator: answer `false` for whom it is enough.

**What it protects, and what it does not.** Once the owner has enrolled, whoever knows the password has
nothing: no session, passkey, key or grant made while held back. Until then the password is all the account
has:

| Not covered | What to do |
|---|---|
| **The first to enrol wins.** Whoever has the password and enrols before the owner has the account; the owner is signed out, or told so if both were at it, and asked for a code they never set up | mail a link and enrol from there, so it takes the inbox too; mail the owner when an authenticator is added. It happened: [give the account back](../../wiki/Auth.md#giving-an-account-back) |
| Passkeys, API keys, grants and linked providers made **before** they enrolled, by a session the rule did not hold back | show them on the enrolment page (`listPasskeys`, `listApiKeys`) and let the owner remove what they do not know |
| Sessions of people who **already** had an authenticator when you switched the rule on | they are asked for nothing. End older ones once: `revokeSessionsCreatedBefore`, `revokeOrgSessions` |
| Your own actions that write a credential, a role or an email address | give them a `can()`, or refuse `owesMfaEnrolment(actor)`. So does an app that reads roles from a table of its own, before it adds them |
| Your own page that **turns the authenticator off** or makes **new recovery codes** (`updateUser`): a session older than the authenticator may press it, and a new recovery code replaces the phone | have them sign in again first, and go on only in the session `completeMfa` answers: it checks, spends and throttles the code |
| Somebody nobody requires who enrols through `saveTotpSecret` | their other sessions stand with full power, one opened by whoever knows the password too: use `confirmTotpEnrolment`, which ends them |

`mfa.required` accepts only `false`. A `true`, from JavaScript or JSON where the type cannot stop it, is
`X_CONFIG_INVALID` at boot: refusing the sign-in itself would lock out for good whoever has none yet.

**The second leg of login is `completeMfa`, `As of 2026-10`.** `login()` and
`completeOAuthLogin()` throw `X_MFA_REQUIRED` before any session exists, and the error's
`meta.challenge` is what carries the proven first leg to the second: a value sealed under the
app's master key (`x secrets init`; `X_SEAL_KEY_MISSING` without one), naming the user, good for
`MFA_CHALLENGE_TTL_MS` (five minutes) on the server's clock. It is `meta`, never `cause` — the
problem document publishes `cause` — so the sign-in handler decides how it travels.

```ts
import { type Auth, completeMfa, login } from '@ultimat3/auth';
import { isUltimateError } from '@ultimat3/core';

declare const auth: Auth;

export async function signIn(email: string, password: string, ip: string) {
  try {
    return { session: await login(auth, { email, password, ip }) };
  } catch (error) {
    if (!isUltimateError(error) || error.code !== 'X_MFA_REQUIRED') throw error;
    return { challenge: String(error.meta?.['challenge']) };   // a cookie, or your own body
  }
}

export const secondFactor = (challenge: string, code: string, ip: string) =>
  completeMfa(auth, challenge, code, { ip });   // what `login()` answers: actor, session, cookie
```

**The built-in sign-in routes carry it for you: `mfaPath`, `As of 2026-11`.** `oauthLogin(auth)`
and `identityProviderRoutes(auth, …)` own the callback, so there is no handler of yours to catch
`X_MFA_REQUIRED` in. Give them the path of your second-factor page:

```ts
import {
  type Auth,
  clearMfaChallengeCookie,
  completeMfa,
  oauthLogin,
  readMfaChallenge,
} from '@ultimat3/auth';

declare const auth: Auth;

export const sso = oauthLogin(auth, { successPath: '/app', mfaPath: '/sign-in/mfa' });

/** The POST behind `/sign-in/mfa`: the challenge arrives in the cookie the callback set. */
export async function finishSso(request: Request, code: string): Promise<Response> {
  const result = await completeMfa(auth, readMfaChallenge(request) ?? '', code);
  const headers = new Headers({ location: '/app' });
  headers.append('set-cookie', result.cookie);
  headers.append('set-cookie', clearMfaChallengeCookie());
  return new Response(null, { status: 303, headers });
}
```

| `mfaPath` | An enrolled user's callback (OIDC redirect or SAML ACS) answers |
|---|---|
| set | `303` to `mfaPath`, `Set-Cookie: __Host-x_mfa=<sealed challenge>` — `HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=300` — and the state cookie cleared. No session yet |
| omitted | `401 X_MFA_REQUIRED`, no challenge anywhere; the `auth.<oauth\|sso>.refused` log line's `fix` is the `mfaPath` call above. That user cannot finish through these routes |
| not one normalised absolute path on this origin (`//host`, a scheme, `?`, `#`, `\`, `..`) | `X_CONFIG_INVALID`, at the call |

The challenge travels in that cookie and nowhere else: never the redirect URL, a response body or a
log line. Only an absent cookie is `readMfaChallenge(request) === null`: the reader opens nothing,
so an expired or tampered challenge comes back as the string it is, and `completeMfa` refuses it
(and `null ?? ''`) like any other bad challenge.

**One challenge cookie, both halves public, `As of 2026-11-19`.** A sign-in handler of your own
(a password form over `login()`) carries its challenge in the same cookie the built-in callbacks
write, so one second-factor page serves every first leg:

| Export | What it is |
|---|---|
| `mfaChallengeOf(error)` | the sealed challenge of an `X_MFA_REQUIRED`, `null` for every other throw |
| `mfaChallengeCookie(challenge)` | the `Set-Cookie` line that holds it: `__Host-x_mfa`, `HttpOnly; Secure; Path=/; SameSite=Lax`, `Max-Age` the challenge's own five minutes |
| `readMfaChallenge(request)` | the held challenge as sent, unverified (expiry is `completeMfa`'s), or `null` when no cookie came |
| `clearMfaChallengeCookie()` | the `Set-Cookie` line that drops it, sent with the response that finishes the second leg |
| `MFA_CHALLENGE_COOKIE` | the cookie's name, for a test that builds a `cookie:` header or asserts a `Set-Cookie` |

```ts
import { type Auth, login, mfaChallengeCookie, mfaChallengeOf } from '@ultimat3/auth';

declare const auth: Auth;

/** The first leg: a session, or the challenge held for `/sign-in/mfa`. */
export async function signIn(email: string, password: string, ip: string): Promise<Response> {
  const headers = new Headers();
  try {
    headers.append('set-cookie', (await login(auth, { email, password, ip })).cookie);
    headers.set('location', '/app');
  } catch (error) {
    const challenge = mfaChallengeOf(error);
    if (challenge === null) throw error;
    headers.append('set-cookie', mfaChallengeCookie(challenge));
    headers.set('location', '/sign-in/mfa');
  }
  return new Response(null, { status: 303, headers });
}
```

| `completeMfa` is given | Answer |
|---|---|
| a live challenge and the current code, or an unused recovery code | `{ actor, session, token, cookie }`, `mfaSatisfied: true` |
| a wrong code, or one already spent | `X_UNAUTHENTICATED`; the guess stays counted |
| a value this app did not seal, an expired one, or one for an account now disabled, un-enrolled or, `As of 2026-12`, with another password than when it was opened | `X_UNAUTHENTICATED`, one refusal for all of them |
| a guess past `rateLimit.maxAttempts` | `X_ACCOUNT_LOCKED` — the same account, address and tenant buckets a password guess spends |

A code guess is reserved before it is compared, so six digits are worth `maxAttempts` tries per
window. Repeating the first leg does not buy them back: a proven password with a second factor
still owed clears nothing — `completeMfa` is what clears the account's window. A spent step is
claimed through `auth.totpReplay`, once the code has verified, so a wrong guess never writes and a
lost claim is the same refusal. A booted process holds `postgresTotpReplayGuard`, so a code is good
once across every replica; with no host, the default is one process' memory. A guard that rejects is
a fault: it propagates, and the guess is not counted. `defineAuth` refuses a `totpReplay` with no
`claim` (`X_CONFIG_INVALID`). No route ships.

`code` is either the six digits or a **recovery code**: anything that is not six digits is hashed
and consumed through the adapter, metered exactly as a wrong digit string is, and gone after one
use. A stored secret that is not sealed is `X_MFA_SECRET_UNSEALED` (HTTP 500) before any guess is
counted — the deployment's fault, never the caller's.

## Email verification and password reset

One issue/consume pair, two purposes. The token is mailed and only its `sha256` is stored, and
consuming it is a single conditional statement — the hash is an **argument to** the consume, never
a comparison after one.

```ts
import {
  consumeVerification,
  issueVerification,
  type MailSender,
  memoryAuthAdapter,
  type VerificationRuntime,
} from '@ultimat3/auth';
import { systemClock } from '@ultimat3/core';

declare const mail: MailSender;   // the app wires @ultimat3/mail's `send` here

const runtime: VerificationRuntime = { store: memoryAuthAdapter(), clock: systemClock, mail };

const issued = await issueVerification(runtime, {
  purpose: 'password-reset',
  identifier: 'ada@example.com',       // the address; also the store key
  locale: 'en',
  link: (token) => `https://acme.test/reset?token=${token}`,
});

const verification = await consumeVerification(runtime, {
  purpose: 'password-reset',
  identifier: 'ada@example.com',
  token: issued.token,                 // in production this arrives off the link
});
```

| Name | Is |
|---|---|
| `VERIFICATION_PURPOSES` | `['email-verify', 'password-reset']` — the two built in. `VerificationPurpose` is `string` (`As of 2026-11`): any declared name |
| `defineVerificationPurpose({ name, template, ttlMs, identifier?, signIn? })` | `{ name, issue, consume }` on the same code path — an invite, an email change, an account deletion. `signIn: true` declares the one purpose whose link signs its holder in (`signInWithLink`); absent, it never does. Twice or with no template: `X_VERIFICATION_PURPOSE_INVALID`. `emailVerification` and `passwordReset` are the built-in instances |
| `defineMemberInvite({ name?, template, ttlMs })` | `{ purpose, invite, accept, revoke }`: a single-use invite keyed on (tenant, address). `accept` consumes it under the signed-in account's own address, sets `orgId`/`roles` and rotates the session. With the live link, a request signed in to no account is refused one that never verified its address and can already be signed in to: the person signs in and opens the same link. A job, a task or a script joins it and logs a warning. `revoke` kills the link and, only where this flow granted it, the membership with what was held in it (roles, permissions, scopes, their own API keys of that org) and that account's sessions; a revoke racing an accept wins. Every bad link is `X_UNAUTHENTICATED`; a member of another tenant is `X_FORBIDDEN`. Functions, not actions (tier 2): the app wraps each in its own `action()` — `x g invite` writes them |
| `VERIFICATION_TEMPLATES` | purpose → **catalog key** (`auth.email-verify`, `auth.password-reset`), never copy: the body lives in the app's i18n catalog |
| `DEFAULT_VERIFICATION_TTL_MS` | 24 h for `email-verify`, 1 h for `password-reset` — a reset link is a password |
| `MailSender` | the injected port: `send(template, to, data, locale)`. `@ultimat3/mail` is tier 4 and this package is tier 2, so the app wires it |
| `issueVerification(runtime, input)` | `{ token, expiresAt }`. The token comes back for a test or a CLI; production only ever mails it. `to?` names the recipient, and only on a purpose declared `recipient: 'explicit'` (the member invite: its identifier is tenant + address, not an address): mail goes to that `to`, never normalised, and it is required. On any other purpose, `passwordReset` and every sign-in purpose included, a `to` is `X_CONFIG_INVALID` before any row is written, so a request body spread into `issue` cannot redirect a reset link |
| `consumeVerification(runtime, input)` | the `AuthVerification` row, or `X_UNAUTHENTICATED`. Unknown, spent, expired and mismatched are one answer. Reads only `{ store, clock }` of the runtime. An undeclared purpose on either door is `X_VERIFICATION_PURPOSE_UNKNOWN` |

What a reset ends beyond the password, and what it leaves for you to end:
[wiki](../../wiki/Auth.md#what-a-password-reset-ends-and-what-it-leaves).

One live token per `(purpose, identifier)`. A wrong guess destroys nothing: the store's
`takeVerification(purpose, identifier, tokenHash)` matches before it consumes, so an
unauthenticated POST with any token cannot kill the victim's live link.

### Signing in with a mailed link

`As of 2026-11`. `signInWithLink(auth, { purpose, identifier, token, ip?, userAgent?, signUp? })`
consumes a link issued under a purpose declared `signIn: true` and answers what `login()` answers.
With TOTP enrolled it answers `X_MFA_REQUIRED` and writes no session:
`completeMfa(auth, challenge, code, { ip, userAgent })` finishes it, as after a password. `ip` and
`userAgent` go on the session the call writes: the link's, or with TOTP the second leg's.

Redemption needs the address as well as the token. The mailed URL carries the token only, so the
page it opens asks for the address (prefilled where the same browser asked for the link) and posts
both: an address in the URL lands in every log and referrer the link passes through.

| Case | Answer |
|---|---|
| valid link, no second factor | `LoginResult`, the session `mfaSatisfied` |
| valid link, TOTP enrolled | `X_MFA_REQUIRED` with `meta.challenge`; no session row. A fresh link never clears the count of wrong codes |
| a link already consumed (its own address and token), whatever that attempt ended in | `X_UNAUTHENTICATED`: the link is spent before anything else is read. A try with the wrong address consumes nothing, so the link stays live for the right one |
| unknown, expired, mismatched or another purpose's token | `X_UNAUTHENTICATED`, and a wrong guess leaves the mailed link live |
| no account at the address | `X_UNAUTHENTICATED`, and the link is spent: enabling `signUp` takes a freshly mailed one. With `signUp: { id?, orgId?, roles?, scopes?, externalId? }` a passwordless account is created verified: in the creating write on an adapter that stores `CreateUserInput.emailVerifiedAt` (both built-in ones do). An app adapter that drops it gets a second `updateUser` stamp; if that write fails the call is `X_AUTH_WRITE_FAILED`, the account exists unverified, and the next link is refused as one that never verified its address. `signUp` never changes an account that exists |
| a disabled account | `X_UNAUTHENTICATED`, naming nothing |
| an account that never verified its address | `X_UNAUTHENTICATED`, named: whoever registered it chose its password. A verification stamp alone leaves their credentials intact. Recovery requires an app-owned flow: consume a `passwordReset` to prove the inbox, keep the account disabled while clearing every credential and session, and atomically verify recovery still owns the disable before stamping and reopening. Coordinate every administrative disable with that ownership check; `updateUser` and `enableUser` do not provide it. If ownership is lost or cleanup fails, leave the account disabled |
| `purpose` is `'email-verify'` or `'password-reset'`, is not declared `signIn: true`, or declares an `identifier` other than the exported `normaliseEmail` | `X_CONFIG_INVALID`, before the store is asked: the token stays live for its own job |
| `purpose` names nothing `defineVerificationPurpose` declared | `X_VERIFICATION_PURPOSE_UNKNOWN`, before the store is asked |

## Passkeys — WebAuthn sign-in and digest-bound step-up

`As of 2026-11`. Verified by hand on Bun's WebCrypto — CBOR, COSE (ES256, RS256) and DER parsed in
this package, no WebAuthn dependency. Declared once: `defineAuth({ passkeys: { rpId, origins } })`
(`X_CONFIG_INVALID` at definition for an rp id that is not a bare host, or an origin not on it).

```ts
import { defineAuth, memoryAuthAdapter, passkeyLogin, passkeyStepUp } from '@ultimat3/auth';
import { newPasskey, getPasskey } from '@ultimat3/auth/client';

const auth = defineAuth({
  adapter: memoryAuthAdapter(),
  passkeys: { rpId: 'localhost', origins: ['http://localhost:3000'] },
});
const passkeys = passkeyLogin(auth);
declare const userId: string;

// Each server call sits in one of the app's own actions; its options travel to the browser as
// JSON, where the browser half (`@ultimat3/auth/client`, in an island) answers them.
const created = await newPasskey(await passkeys.registerOptions({ userId }));
if (created.status === 'ok') await passkeys.register({ userId, response: created.response });
const asserted = await getPasskey(await passkeys.loginOptions());
if (asserted.status === 'ok') {
  const { actor, cookie } = await passkeys.login({ response: asserted.response });
}

// Step-up: the WebAuthn challenge is derived from a nonce, the user and a digest the SERVER
// computes from the action's input — a caller can only present what was asked for.
const erase = passkeyStepUp<{ readonly memberId: string }>(auth, {
  ttlMs: 60_000,
  digest: ({ input }) => `erase-member:v1:${input.memberId}`,
});
```

| Export | What |
|---|---|
| `passkeyLogin(auth)` | `{ registerOptions({ userId }), register({ userId, response }), loginOptions(), login({ response, ip?, userAgent? }) }` — `login` answers `login()`'s `LoginResult`, MFA-satisfied |
| `renamePasskey(auth, { userId, id, label })` | the owner's passkey renamed (`label: null` clears it): the updated `PasskeyCredential`, or `null` when `userId` holds no passkey with that id. A label is 1-`PASSKEY_LABEL_MAX` (64) characters after trimming, then no control character or lone surrogate, else `X_PASSKEY_LABEL_INVALID` (422). Named right after `register`, or any time later An adapter with no `renamePasskey` member is `X_PASSKEY_RENAME_UNSUPPORTED` (501) |
| `passkeyStepUp(auth, { digest, ttlMs? })` | `{ options({ userId, input }), verify({ userId, input, response }) }`; `verify` answers the stored `PasskeyEvidence` or throws `X_PASSKEY_STEP_UP_REQUIRED` (no proof, a proof for other bytes, no passkey registered) |
| `verifyPasskeyEvidence(evidence, { rpId, origins })` | `true` only when the row is a user-verified signature, by its own key, over the challenge its nonce, digest and user derive — no adapter, no clock: a separate process re-checks it |
| `@ultimat3/auth/client` | `newPasskey`, `getPasskey`, `passkeysSupported`: outcomes `ok` / `cancelled` / `unsupported` / `failed`, never a throw. Two modules, ~2.3 kB minified (`client-bundle.test.ts`) |
| testing a ceremony | `softAuthenticator({ origin })` from `@ultimat3/auth/soft-authenticator`: real WebCrypto keys answering `create` / `get` — this package's own suites and an app's share the one implementation and the one path |
| `PasskeyStore` | the nine `AuthAdapter` members, and the optional `renamePasskey`, over `x_passkeys` (its `label` column added at every boot), `x_passkey_challenges` (sha256 of the challenge, TTL, taken by `DELETE … RETURNING`) and `x_passkey_evidence`; both adapters, one suite (`passkey-store.test.ts`, PGlite) |

Every ceremony checks `clientDataJSON`'s type, the origin exactly, `rpIdHash`, UP **and** UV, the
signature under the stored key's algorithm, and a counter that must move forward unless both are
zero. Registration asks `attestation: 'none'` and trusts no statement. Which check failed is the
`auth.passkey.refused` log line; the code is `X_PASSKEY_INVALID`, `X_PASSKEY_CHALLENGE_EXPIRED`
(unknown, spent or late — one answer) or `X_PASSKEY_STEP_UP_REQUIRED`.

## Authorization server

`authorizationServer({ issuer, store, consentPath, lifetimes, scopes, … })` (`As of 2026-11`) — an
OAuth 2.1 server: authorization code + PKCE (S256 only), refresh rotation with replay revocation,
`client_credentials`, the device grant, RFC 7009/7662/7591/8414/8707/9207. `routes` go in
`runtime.routes`; the consent and device pages are the app's (`readRequest`/`approve`/`deny`,
`readDevice`/`approveDevice`/`denyDevice`); the consent page reads with
`readRequest(url, { callerKey })` — every metadata-document fetch is metered, and an absent
`callerKey` shares one bucket with every other unkeyed read. `oauthBearerResolver(server, { actor, resource? })` is
the `resolveToken`. `resolve` answers the token's `grantId` (the grant it was issued under — a user's consent, or a
`client_credentials` client's own — kept across refresh rotation); `grants({ subject, clientId? })`
lists a subject's unrevoked grants holding at least one stored token neither expired nor retired,
and `revokeGrant({ subject, grantId })` ends one of them alone — counted once under racing calls
when the store implements `revokeLiveGrant` (the memory and Postgres stores do). Stores: `memoryAuthServerStore()`, `postgresAuthServerStore({ executor })`
over `SQL_AUTH_SERVER_TABLES`, which the boot applies. A code is spent only by a request that could
redeem it: client, PKCE verifier, `redirect_uri` and `resource` are checked on `getCode` before
`takeCode` marks it used, so a request without the verifier neither burns a login nor trips the
replay revocation. `pollDevice(hash, clientId, at)` stamps only the issuing client's poll. A client
authenticates only with its registered `token_endpoint_auth_method` (the other is `invalid_client`),
and gets refresh tokens only if its `grantTypes` list `refresh_token` (else refreshing is
`unauthorized_client`). `registerClient` — the app's own path — refuses a redirect URI, grant,
scope or resource that is empty or holds whitespace (`X_AUTH_CLIENT_INVALID`, naming the field):
the Postgres store keeps each list space-joined, so such a value would read back as a different
list. `/oauth/register` (`registration: 'dynamic'`) is anonymous, so it is bounded: at most 10
`redirect_uris` of at most 2,048 characters each (else `invalid_client_metadata`, nothing stored),
`scope` deduplicated, and every bucket of this server keyed by network (`ipKey`: an IPv6 /64 is
one caller), registrations and metadata fetches alike. The client it writes has a `d_` id
(`registerClient`'s are `c_`), and `purge` deletes a `d_` client created before the refresh idle
window that no grant, code or device code names; a `c_` client is never purged. A metadata-document client carries
`host`, its `client_id`'s host — the one thing on the consent page its author does not choose:
show it beside `name`. It is public when `none` is in its document's
`token_endpoint_auth_methods_supported`, whichever method of that list it prefers; one that offers
only others, or prefers a `client_secret_*` even beside `none`, is `invalid_client`, naming them, and
one that prefers a method its list lacks is an unknown client. A `client_assertion`, which nothing
here verifies, is `invalid_client` in a well-formed form to `/oauth/token`, `/oauth/revoke`,
`/oauth/introspect` and `/oauth/device`. Full table and the rule each test holds:
[wiki Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#authorization-server).

| File | Job |
|---|---|
| `authorization-server.ts` | the factory and the consent calls |
| `authorization-server-config.ts` | options, screened once (`X_AUTH_SERVER_INVALID`) |
| `authorization-server-request.ts` | screening an authorize request, the `redirect_uri` match (exact, or `http` on `127.0.0.1`, `[::1]` or `localhost` on any port) — pure |
| `authorization-server-clients.ts` · `-register.ts` | metadata-document and registered clients, secrets · RFC 7591 |
| `authorization-server-tokens.ts` | opaque hashed tokens, PKCE, `resolve` |
| `grant-authorization-code.ts` · `grant-client-credentials.ts` · `grant-device.ts` | the grants |
| `token-endpoints.ts` | revocation, introspection |
| `authorization-server-routes.ts` · `-wire.ts` | the routes · the structural `Route` shape, forms, client auth, RFC 6749 JSON |
| `authorization-server-store.ts` · `-postgres*.ts` · `-schema.ts` | the contract + memory · Postgres · DDL |
| `oauth-bearer-resolver.ts` | grant → `{ actor, scopes }`, per call |

## Revocation, offboarding and access review

| Call | Blast radius |
|---|---|
| `revokeSession(runtime, id)` | one session |
| `revokeOtherSessions(runtime, userId, keep)` | every session but the caller's |
| `revokeUserSessions(auth, userId, reason)` | one person, their current session included |
| `revokeOrgSessions(auth, orgId, reason)` | one tenant, at 03:00, without touching another |
| `revokeSessionsCreatedBefore(auth, at, reason)` | everything minted under a rotated secret. Take `at` from the database (`select now()`): a session is dated by its clock, and a machine that is behind spares the newest |
| `disableUser(auth, userId, reason)` | stamps `disabledAt` and ends the sessions in one write, **then** revokes the user's live api keys — `{ user, sessionsRevoked, apiKeysRevoked }`. Re-enabling restores neither |
| `listOrgUsers(auth, orgId, { role })` | the quarterly access review, as safe summaries — in byte (code-point) order of `email` on both adapters, whatever the database collation |
| `findUsersByIds(auth.adapter, ids)` | none: a read. The people a screen found elsewhere (a membership list, an audit trail), in one statement on `postgresAuthAdapter` (`where id = any($1::uuid[])`). Ordered by each id's first appearance in `ids`; an unknown id is absent, a repeated one answered once, `[]` reads nothing. More than `MAX_USERS_BY_IDS` (1000) ids, repeats counted, is `X_AUTH_USER_IDS_TOO_MANY` before any read (`As of 2026-11`) |
| `onSessionEvent(listener)` | none: a hook, process-wide. Hears every session ended or re-id'd above (`ended`, `ended-for-user`, `rotated`, `ended-for-org` with its members' ids, `ended-before`; `revokeSessionsCreatedBefore` first announces each session it deletes as `ended` when the adapter can list them), BEFORE the delete; what a password change, a disable or an added authenticator ends, right after their one write. For an end event a throw fails the call and leaves the session (after such a write it is over all the same; an enrolment tells the listener again and then logs); inside a transaction of yours those and `rotated` wait for its COMMIT, in the order written, and a rollback says nothing (`As of 2027-01`; for an adapter that does not write through `postgresAuthAdapter()` they are told at once). One person's events are told one after the other, within one process. Nobody waits for a listener longer than five seconds, the events before it included: the session ends without its answer, `auth.session.listener_slow` is logged, and it is waited for again once it has answered everything it was told; one that fails after that, or has not answered within a minute, is told again, six times at most (not of a `rotated`), then logged. Its second argument, `listSessionIds`, reads the sessions of that person that stand: with an `ended`, and with an `ended-for-user` or `ended-for-org` only once those sessions are over, so whoever it names then signed in since and keeps what is theirs (`As of 2027-01`). `rotated` is told once the old id is deleted, and of two renewals of one session at once only by the one that stands; for it a throwing cleanup listener is reported through the core log sink and does not undo the rotation: the replacement session is returned and the old id is deleted. Every listener still runs. Answers its release. `@ultimat3/pwa` registers one so a push device ends with its sign-in; a cookie sign-in's actor carries `sessionId` for what an app hangs off it |
| `updatePrivileges(auth, userId, patch, session?)` | the grant, plus the session rotation it requires. A `passwordHash` change ends every OTHER session of that user in the same write (`sessionsRevoked`) — all of them when no session of theirs was passed, as in a reset |

Rotation (`rotateSession`, and `updatePrivileges` through it) mints a new **id**, never a new
lifetime: `createdAt` and `absoluteExpiresAt` carry over, so repeated grants cannot outlive the
original ceiling and `revokeSessionsCreatedBefore` still catches a rotated session. The rotated
cookie's `Max-Age` counts down to that ceiling. `createSession` accepts the same two instants and
clamps them — `createdAt` to now, the ceiling to `createdAt + absoluteTtlMs` — so they only shorten.

`reason` is a required argument on every revocation, for the reason `crossTenant()` requires one:
an incident review asks who killed these sessions and why, and a `delete` with no line answers
neither. Each one logs `auth.revocation` before it runs.

`deleteSessionsForOrg` joins through `x_users` and `x_sessions` deliberately does **not** gain an
`org_id`: a denormalised copy of the membership goes stale the moment somebody moves org, and a
stale row means the sweep leaves live exactly the sessions it was run to kill.

`describeUser` is an allow-list, never a delete-list — a column added to `AuthUser` later must not
appear in an admin response by default. No password hash, no TOTP secret, no recovery-code hash.

## Adapter seam

`AuthAdapter` (`adapter.ts`) is the only persistence interface. Better Auth binds here — it is
an adapter implementation, not a dependency of this package.

| Driver | Use |
|---|---|
| `postgresAuthAdapter(client?, clock?)` | Postgres via `@ultimat3/db` (the `PostgresAuthAdapter` type) — the process client and `systemClock` by default; the clock stamps `x_verifications.consumed_at` |
| `memoryAuthAdapter(clock?)` | `x new` before a database exists, and every test in this package (the `MemoryAuthAdapter` type). Its clock — `systemClock` by default — stamps every instant it writes |
| your own | implement `AuthAdapter`; DDL in `tables.ts` shows what the columns mean |

**An adapter stores and matches the address it is handed — it never folds case.** `x_users.email`
is a plain case-sensitive `text ... unique`, so an adapter that lowercased found accounts Postgres
would not. Normalisation happens once, above the seam, in `normaliseEmail` (`email.ts`): trim and
lowercase, nothing else. Call it before `findUserByEmail`/`createUser` in any login route of your
own, and key any bucket of your own with it — `accountKey` does.

Every member of the seam is required — an adapter missing one is a compile error, never a runtime
refusal — except those `adapter.ts` declares with a `?`. Five of them have a fallback:
`getSessionWithUser(id)` and `findUsersByIds(ids)` (`As of 2026-11`), and
`findVerification(purpose, identifier, tokenHash)`, `replacePasswordHash(userId, expected, next)`
and `removeFromOrg(userId, orgId, at)` (`As of 2026-12`).
Without `replaceSecondFactor(userId, expected, next, goesOn)` (`As of 2026-12`) three calls are
refused with `X_CONFIG_INVALID`, before a code is spent: `confirmTotpEnrolment`, `removeTotpEnrolment`, and `saveTotpSecret` for somebody
`mfa.requiredFor` names who has no authenticator yet.
`getSessionWithUser(id)` is the session and its user in ONE read,
`{ session, user | null }` or `null`. `authenticate` uses it when present and makes the two reads
it replaces (`getSession`, then `findUserById`) when not, so an adapter written before it still
binds. Both shipped adapters carry it; `authAdapterConformance` holds one that does to answering
exactly what the two reads answer.

For `findUsersByIds(ids)`, call `findUsersByIds(adapter, ids)`: it uses the member when present
and one `findUserById` per distinct id (8 at once) when not — the same bound, order and answer.
Both shipped adapters carry it; `authAdapterConformance` holds it. Rows come back by first
appearance with misses left out, so pair a row with its id by `user.id`, never by position. On
Postgres an id the `uuid` type refuses is absent, and any spelling it reads (either case, no
hyphens, braces) matches as `findUserById` does.

`findVerification` answers the row `takeVerification` would take and takes nothing. A member invite's
`accept` asks it first, so what it says about an account it says to the holder of the live link alone.
Without the member `accept` works as before it, and its refusals tell a wrong token the state of the
account ([wiki](../../wiki/Auth.md#member-invites)). An adapter that wraps one of ours and keeps the
links elsewhere replaces both members: with the inherited `findVerification`, an invite that is refused
has spent its link.

The three members below, and the third argument of `updateUser`, each make one step of what a race or a crash could
split. Without `replaceSecondFactor` its callers refuse; without the others the same reads and writes run one after
another, and what lands between two is not seen.

| Member | What it closes |
|---|---|
| `replacePasswordHash` | a sign-in that stores a stronger hash writes it only over the hash it checked, so it cannot undo a reset. Never wait for a row somebody holds, answer `false`: the next sign-in stores it (`for no key update skip locked`) |
| `replaceSecondFactor` | the secret, its recovery codes and the **end of every session of the user**, written together or not at all, and only while the row holds the secret that was read, `null` for none: of two people adding one at once the first counts and the other is told. Compare as `mfa_secret is not distinct from $1`. **Nobody looks for sessions again after it**, so one being stored at that moment must be over too: hold the account first, in a statement of its own (`select id from x_users where id = $1 for update`, which storing a session waits for by its foreign key), and write in the next one of that `read committed` transaction. `goesOn` is the one session that carries on: only while `goesOn.from` is live and theirs, else write nothing, and store `goesOn.to` in its place as this user's. With `goesOn.spends`, only while the row still holds that recovery code's hash. With `goesOn.judged` (`As of 2027-01`), only while the row is still that account, every column but the secret: `mfa.requiredFor` was asked about it, and is asked again where it moved. Dates as they are read, `date_trunc('milliseconds', …)`. An adapter that ignores it writes either way, and the answer is held back all the same. Sessions kept in another store: end them before the write, never after. A subclass of ours that replaces `deleteSession`, `deleteOtherSessions` or `deleteSessionsForUser` writes this member too (it may call `super`), or its two callers refuse it with `X_CONFIG_INVALID`. A proxy over ours owes the same, and nothing refuses it: from outside it looks like an adapter with a write of its own |
| `removeFromOrg` | the membership ends together with the person's own API keys for that org, and for any org they were in before it |
| `updateUser(id, patch, { orgId })` | the patch is written only while the row is in that org, else `null`: an SSO sign-in and an accepted invite each judged on it what they write |

A gap here compiles, so the process says it at boot, once and in the `web` role: a `warn` line with
`code: 'X_NOT_IMPLEMENTED'`, the `missing` members and what stays open without each. Whether `updateUser`
honours its third argument cannot be seen from outside, so it is not in the line.

**A new password or a disable, and the end of the sessions before it** (`As of 2026-12`):

| Your adapter | |
|---|---|
| `postgresAuthAdapter()` or `memoryAuthAdapter()`, or a subclass that leaves `updateUser` and the session members alone | one write. In Postgres it counts the change on the account (`x_users.session_epoch`); a session is stored with the count its own statement saw (`x_sessions.user_epoch`), and one that is behind is read as none. What it did not see is ended after the commit, as `ended`, for whoever listens |
| anything else: your own, a proxy or a spread over ours, a subclass that replaces one of those members | each member is asked, as before 33.5: `updateUser`, then the sweeps below. A process that dies in between leaves the sessions, until `revokeUserSessions` |

There a sign-in writes its session, then reads the account; a reset or `disableUser` writes the account, then
ends the sessions it finds. Each does so once its own write is committed, so whichever comes second sees the
first, and neither waits. Inside a `withTransaction` that is after the outermost COMMIT, whoever opened it: the
second sweep spares what the same transaction opened after the change, so an action may reset the password and sign
the person in. A transaction `withTransaction` did not open cannot be seen: a `BEGIN` of your own, another
library's. Around a reset there, call `revokeUserSessions` once it has committed. An adapter of your own
resolves its client per call, as `postgresAuthAdapter()` does: one built over the transaction's handle can
send nothing after the commit, and the look it owes is a logged failure.

**Every read of `postgresAuthAdapter` and `postgresAuthServerStore` is the primary's** (`As of 2026-12`),
`findUsersByIds` aside: a replica that is behind would accept the password just reset and the key just
revoked. An adapter of your own over `@ultimat3/db` wraps its reads in `withPrimaryReads`.

`x_users` gained two columns in 1.3.0 — `scopes text[]` and `external_id text unique` — plus an
`org_id` index. `As of 2026-12` it has `session_epoch integer not null default 0` and `x_sessions` a nullable
`user_epoch` ([what they are for](#adapter-seam)). A session with none, as a release before them stores, counts as
0: over once the account's has gone up. So an `insert into x_sessions` of your own, in a `createSession` that
replaces ours too, sets it to `(select session_epoch from x_users where id = …)`.
`x_accounts` is indexed on `user_id`, and `x_api_keys` on
`(org_id, created_at desc, id collate "C" desc)`, the order `listOrgApiKeys` pages in: at 100,000
rows a page read 3,215 buffers and now reads 5. `x_api_keys` and `x_passkey_evidence` are indexed on
`user_id` too, which ending a person's keys and deleting the person look them up by.

**The framework applies the whole schema at boot, upgrades included — `As of 2026-09-23`
(22.0.0).** `AUTH_TABLES` (with `AUTH_TABLE_NAMES`) is a row of `@ultimat3/cli`'s
`FRAMEWORK_SCHEMA`, which every boot applies in foreign-key order: `create table if not exists`,
then `add column if not exists` for what an older table lacks, so a database created on 1.2 is
brought up to date with no hand-run migration. There is nothing to paste: the per-table `X_*_TABLE`
constants and `X_USERS_MIGRATION_1_3` are gone, and a hand-written migration that pasted them
should be deleted. They are still not `entity()` declarations, so `x db gen` does not see them.

**Read the DDL from `@ultimat3/auth/schema`, a leaf — `As of 2026-11-10`.** It exports
`AUTH_TABLES`, `AUTH_TABLE_NAMES`, `AUTH_SERVER_TABLES`, `SQL_AUTH_SERVER_TABLES`,
`SQL_AUTH_LIMIT_TABLES`, `SQL_TOTP_REPLAY_TABLE` and `AUTH_LOCKOUTS_STORAGE`, and imports no auth
runtime: 2 auth modules, not the barrel's 106, plus `@ultimat3/db`, whose `tableDdl` renders
`x_auth_lockouts` from `AUTH_LOCKOUTS_STORAGE` — `tableStorage('x_auth_lockouts', { unlogged: false })`,
LOGGED and stated, so every boot's `alter … set logged` converges a hand `set unlogged` and drift
compares the same value against `pg_class` (`As of 2026-11-11`). `FRAMEWORK_SCHEMA` reads the leaf
and already loads db, which took `ROLE=migrate` from 977 modules to 873. The `.` barrel exports the
same seven values, so a caller that also needs `postgresAuthAdapter` or a store keeps one import.

```ts
import { AUTH_TABLE_NAMES, AUTH_TABLES } from '@ultimat3/auth/schema';
```

## Sessions are not a write path

`verifySession` used to `UPDATE x_sessions … RETURNING *` on **every** authenticated request: one
request was a SELECT, a write and a second SELECT before the app's own first query. At 20k rps
that is 20k writes a second on one hot table, autovacuum falls behind, and the incident reads as
"the database is slow".

`SessionPolicy.idleSlideMs` — defaulting to `idleTtlMs / 20` — is how far `lastSeenAt` may drift
before a request writes it forward. A second request inside that window issues no write at all. A
changed IP or user agent is still written immediately, because that is the row a device list and
an incident review read. The trade is bounded and explicit: idle expiry is now precise to within
one `idleSlideMs`.

**One statement per authenticated request** on `postgresAuthAdapter` (`As of 2026-11-11`, was 2):
`getSessionWithUser` joins `x_sessions` to `x_users` by the session id, and the secret half and
both clocks are checked on the row it returns exactly as `verifySession` checks them
(`admitSession`, one copy). A request that slides the idle window adds the one write above.
Counted on PGlite by `authenticate-statements.test.ts`. A hook that needs the session and the user
rather than an actor calls the same read: `verifySessionWithUser(auth.sessions, auth.adapter, token)`
answers `{ session, user }` (`user: null` when the session outlived its user — delete the session and
refuse), one join on an adapter with `getSessionWithUser`, else `verifySession` then `findUserById`.

An app that needs rows of its own beside the session (the memberships its actor is built from)
reads them in the same statement and passes that read as a fourth argument. It selects
`SESSION_WITH_USER_COLUMNS` (every column aliased `s_*` or `u_*`, so alias your own apart) over
`x_sessions s left join x_users u on u.id = s.user_id`, and reads the row with `sessionWithUserOf`:

```ts
import {
  type Auth,
  SESSION_WITH_USER_COLUMNS,
  sessionWithUserOf,
  verifySessionWithUser,
} from '@ultimat3/auth';
import { type DbClient, sql } from '@ultimat3/db';

type Row = Readonly<Record<string, unknown>>;

// `client` is the one the adapter was built over (`postgresAuthAdapter(client)`), so the read
// finds the sessions the adapter wrote.
export async function sessionWithOrgs(auth: Auth, client: DbClient, token: string) {
  let rows: readonly Row[] = [];
  const { session, user } = await verifySessionWithUser(
    auth.sessions,
    auth.adapter,
    token,
    async (id) => {
      rows = await client.query<Row>(sql`
        select ${SESSION_WITH_USER_COLUMNS}, m.org_id as m_org_id
          from x_sessions s left join x_users u on u.id = s.user_id
          left join memberships m on m.user_id = s.user_id
         where s.id = ${id}`);
      return rows[0] === undefined ? null : sessionWithUserOf(rows[0]);
    },
  );
  // `rows` may be trusted only now: the session was admitted above.
  // A person with no membership still has one row, its `m_org_id` null.
  const orgIds = rows.map((row) => row['m_org_id']).filter((id) => id !== null);
  return { session, user, orgIds };
}
```

The builtin adapter's own `getSessionWithUser` selects the same list, so the two never drift.
Nothing the read returns is handed back before the session is admitted.

**Revocation is unaffected, and deliberately so.** `authenticate` re-reads the *user* row on every
request — in that same join — so a revoked role takes effect on the very next one with no token-expiry lag — a better
property than any claims-in-a-JWT design. Throttling the session write is safe; caching the user
row would not be, and nothing does.

## Cookie

`__Host-x_session`, set by `sessionCookie(token, policy)`. A **rotated** session keeps its
original ceiling, so its cookie takes the time left, not the full TTL:
`sessionCookie(issued.token, policy, { maxAgeSeconds: remainingMaxAgeSeconds(issued.session, clock.now()) })`
— what `updatePrivileges` already does for you.

An action sets any of these lines with `@ultimat3/http`'s `setCookie(line)`, `As of 2026-11`:
`setCookie(sessionCookie(issued.token, policy))`, or `setCookie(signedIn.cookie)` with what `login()`
answered. This package cannot call it (both are tier 2), so it answers the line and the caller sends
it. No attribute is respelled at the call site.

| Attribute | Attack it closes |
|---|---|
| `HttpOnly` | XSS reading `document.cookie` and exfiltrating the session |
| `Secure` | a network attacker lifting it off a plaintext request |
| `SameSite=Lax` | CSRF — the cookie is not attached to cross-site POSTs |
| `__Host-` + `Path=/` + no `Domain` | a sibling subdomain overwriting it (session fixation) |
| `Max-Age` | a client keeping it past the server's absolute ceiling |

Every cookie this package writes — the session, its clearing line, the OAuth handshake and its
clearing line — is built by `@ultimat3/core`'s `serializeSetCookie`, never spelled by hand
(`bun run set-cookie-literals`). `As of 2026-10-06` the attributes are written `Max-Age=…; Path=/`
rather than `Path=/; Max-Age=…` — the same cookie to a browser, which gives attribute order no
meaning — and a cookie `name` that is not an RFC 6265 token is `X_COOKIE_INVALID` instead of a
line a browser would mangle.

## Signing out

`logout(auth, token)` ends the session row. The **response** does the rest: append
`signOutHeaders()` to it.

```ts
import type { Auth } from '@ultimat3/auth';
import { logout, signOutHeaders } from '@ultimat3/auth';

declare const auth: Auth;                          // your defineAuth(...)
declare const token: string;                        // the session token the request carried
declare const ctx: { readonly headers: Headers };   // the request context

await logout(auth, token);
for (const [name, value] of signOutHeaders({ session: auth.sessions.policy })) {
  ctx.headers.append(name, value);
}
```

| Header | Why |
|---|---|
| `set-cookie` expiring the session cookie | only when `session` is passed — an app with its own cookie expires that itself |
| `clear-site-data: "cache", "storage"` (`SIGN_OUT_CLEAR_SITE_DATA`) | drops everything the previous principal left on the origin: the page store's IndexedDB, local storage, the service worker and its cached private pages. **Never `"cookies"`** — the same response sets the cookie that marks the browser signed out |

The browser acts on `Clear-Site-Data` only in a secure context (HTTPS, or `localhost`), which is
every deployed app and every `x dev`. The cost is one worker reinstall and re-precache per
sign-out: a PWA's offline cache does not outlive the person it was cached for. The realtime side of
the same fence is in [`packages/realtime/README.md`](../realtime/README.md) (a principal change wipes
the previous scope's persisted rows and queued writes).

## OAuth — log in with GitHub

`oauthLogin(auth)` **is** the flow. Two route descriptors, mounted at two fixed paths, composing
`beginOAuth`, the handshake cookie and `completeOAuthLogin`. Provider configs stay pure data —
importing `oauth.ts` performs no network I/O and reads no env.

Mount both in the app's own server through **`runtime.routes`**: `apps/<app>/runtime.ts`
exporting `runtime` (`RuntimeOverrides`). `x dev` and `runRole` both read that file and mount its
routes through the whole pipeline — `configureAuthenticator`, the rate limiter, the security
headers, the SIGTERM drain. Never a second `Bun.serve` beside the app: it stands on its own
socket, outside every one of those, and a login flow is the last surface that should run
unthrottled and unheadered.

```ts
// apps/web/runtime.ts
import {
  type AuthRouteDescriptor,
  defineAuth,
  oauthLogin,
  postgresAuthAdapter,
} from '@ultimat3/auth';
import type { ServeOptions } from '@ultimat3/cli/serve';
import type { Route } from '@ultimat3/http';

// The app's one `auth` — imported from wherever it declares it.
const auth = defineAuth({ adapter: postgresAuthAdapter(), providers: ['github'] });
const { start, callback } = oauthLogin(auth);

// A descriptor takes a bare `Request`: the pipeline's `UltimateRequest` carries it as `raw`.
const mounted = (leg: AuthRouteDescriptor): Route => ({
  method: leg.method,
  path: leg.path,
  // The caller: only a leg that must know the address reads it (the development issuer's).
  handler: (request) => leg.handle(request.raw, { ip: request.ctx.ip }),
  // Verbatim: the SAML ACS (POST) declares `csrf: 'cookieless'` + `authenticate: () => null`,
  // because the IdP answers with a cross-site form. Hand-copy `name`/`auth` and it is a 403.
  meta: leg.meta,
});

export const runtime: NonNullable<ServeOptions['runtime']> = {
  routes: [start, callback].map(mounted),
};
```

| | `start` | `callback` |
|---|---|---|
| path | `/auth/sso/:provider` | `/auth/sso/:provider/callback` |
| success | `302` to the provider, `Set-Cookie: __Host-x_sso_<provider>` | `303` to `successPath`, `Set-Cookie: __Host-x_session` **and** the handshake cleared |
| second factor owed | — | `303` to `mfaPath`, `Set-Cookie: __Host-x_mfa`, handshake cleared; with no `mfaPath`, `401 X_MFA_REQUIRED` ([MFA](#mfa--totp-and-recovery-codes)) |
| failure | coded JSON, status per code: `code` + `title` + `docs`, one fixed `cause`, `fix: x errors explain <CODE> --json` | the same, handshake cleared either way |

A **descriptor**, never a mounted handler — the same category as `mcpHttpRoute()`. `@ultimat3/http`
is tier 2 like this package, so auth may not import it, and `defineRoute` is tier 4 and describes
a rendered page. A bare `Request` in, a `Response` out: drivable from a test, mountable by any
router that can match a `:param` — and `runtime.routes` is the one an app has. It mounts after the
framework's own routes and before the pages; every field it shares the file with is in
[`wiki/Configuration.md`](../../wiki/Configuration.md#runtime-overrides--appsappruntimets).

**The start path is fixed; the callback path is not.** `X_OAUTH_STATE_INVALID` quotes
`oauthStartPath()`, the same declaration the start mount reads — a movable start path is that
sentence going stale again. Since 31.0.0 the base is `/auth/sso`: `oauthLogin` is a front door over
`identityProviderRoutes`' legs, so OAuth and SAML share the paths, the sealed state cookie and the
refusal body. The callback defaults to `/auth/sso/<provider>/callback`, which each IdP must have
registered (`wiki/Upgrading.md`) — or keep the URI it already has with
[`oauthLogin({ callbackPath })`](#keeping-a-registered-callback-url).

### Keeping a registered callback URL

`oauthLogin(auth, { callbackPath })` moves the callback
leg — its mount (`callback.path`), the `redirect_uri` every provider is sent, and the URL the
callback checks it against — for an app whose IdP registration cannot change:

```ts
import { type Auth, oauthLogin } from '@ultimat3/auth';

declare const auth: Auth; // your defineAuth(...)
declare const router: { get(path: string, handle: (request: Request) => Promise<Response>): void };

const { start, callback } = oauthLogin(auth, { callbackPath: '/auth/oauth/:provider/callback' });
router.get(start.path, start.handle); // '/auth/sso/:provider' — the start leg never moves
router.get(callback.path, callback.handle); // mount callback.path, never OAUTH_CALLBACK_ROUTE_PATH
```

One whole `:provider` segment, absolute, no query, fragment, wildcard or other parameter, no
segment URL normalisation would rewrite (`.`, `..`, empty, `%`-encoded, `\`), and not the start
path — anything else is `X_CONFIG_INVALID` at the call. The start leg stays
`/auth/sso/:provider`: it is a link in your own page, and the `fix:` lines name it.

`oauthLogin` needs an origin to build the provider's `redirect_uri` from: `baseUrl`, or `APP_URL`.
With neither, the start leg refuses with `X_ENV_MISSING` rather than trust a request header.

**Failure is JSON, not a redirect carrying `?error=`.** The body is the same for every refusal of
one code; the authored cause and fix are the `auth.oauth.refused` log line, where only an operator
reads them. The callback is the one request whose failure a developer must read, and there is no `?next=` on the success hop either: an
attacker-supplied return target on the endpoint that hands out a session is the classic open
redirect, and `nextAfterSignIn` in `@ultimat3/http` is the one implementation of that check.

`beginOAuth` / `handshakeCookie` / `completeOAuthLogin` stay exported for a flow that needs the
seams — but they are the seams, not the path.

### Account linking

```ts
import { type AuthAdapter, defineAuth } from '@ultimat3/auth';

declare const adapter: AuthAdapter;

defineAuth({ adapter, providers: ['github'], link: 'verified-email' })  // the default
```

| `link` | a provider identity becomes an **existing** user when |
|---|---|
| `'verified-email'` (default) | the provider asserted the address verified **and** that account had verified it too |
| `'never'` | never — a collision is `X_UNAUTHENTICATED` and the caller uses their own credentials |

There is deliberately **no third value**. "Link on whatever address the provider sent" is not
spelled here at all: a provider that does not verify addresses turns it into account takeover —
register the victim's address there, press the button, inherit the account. Unrepresentable beats
explicit, the same way `PkcePair.method` is the literal `'S256'` and never `'plain'`. An app that
truly wants something looser wraps `signInWithOAuth` and resolves the user itself.

The handshake carries `state`, `nonce` and the PKCE verifier across two requests, so it needs a
home. `handshakeCookie` is that home — sealed with `SESSION_SECRET`, `HttpOnly; Secure;
SameSite=Lax` under a `__Host-` name, and expired against the server's clock rather than the
client's copy of `Max-Age`. `sealHandshake` / `openHandshake` are the same codec without the
cookie, for an app that would rather keep it server-side.

**One cookie, both doors.** `handshakeCookie` writes exactly what `oauthLogin`'s start leg writes —
the name `__Host-x_sso_<provider>`, the seal, the encoding — so either leg can be the built-in one
and the other hand-built: `oauthLogin().start` with a callback over `readHandshakeCookie` /
`completeOAuthLogin`, or a `beginOAuth` + `handshakeCookie` start with `oauthLogin().callback`.
A custom start that wrote `__Host-x_oauth_<provider>` or sealed the handshake in the former format must restart after the upgrade. Starts using the built-in 31.1 helper already wrote `__Host-x_sso_<provider>`.

**One cookie per provider:** `handshakeCookieName(provider)` → `__Host-x_sso_github`. A browser
is one cookie jar and a user is allowed two tabs, so a single shared name means the `google`
redirect overwrites a `github` handshake still in flight — and the github callback then opens
google's and fails `X_OAUTH_STATE_INVALID` for a reason no restart clears. `handshakeCookie` takes
the name off `handshake.provider`, `clearHandshakeCookie(provider)` clears only that provider's,
and `readHandshakeCookie(request, provider)` reads only that provider's. Pass `{ name }` to
override all three at once.

| Refused | Because |
|---|---|
| a handshake with no signature, or one signed with another secret | a browser that can mint a handshake can pair its own code with someone else's session |
| a `github` handshake opened on the `google` callback | `openHandshake(sealed, provider)` requires the provider, so it cannot be forgotten |
| a handshake older than `DEFAULT_HANDSHAKE_TTL_MS` (10 min) | a client may ignore `Max-Age`; the server's clock decides |
| a callback with no handshake cookie | there is nothing to check `state` against |
| a cookie value that is not valid percent-encoding | the header is the client's; the raw value reaches the signature check and fails it, never a bare `URIError` |

| Provider | PKCE | id token | Env |
|---|---|---|---|
| `github` | S256 | — profile + verified-emails call | `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` |
| `google` | S256 | required, nonce-bound | `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` |

Apple is not a built-in (removed in 26.0.0): it POSTs its callback (`response_mode=form_post`) and
both callback routes are GET. An app that needs it registers its own with `registerOAuthProvider`.

| Step | Does | Fails with |
|---|---|---|
| `oauthLogin(auth)` | the two routes: redirect out, session back — the id token's signature verified against the provider's key set (`idTokenKeys` overrides) | `X_OAUTH_PROVIDER_UNKNOWN`, `X_OAUTH_DENIED`, `X_OAUTH_TOKEN_INVALID` |
| `handshakeCookie` / `readHandshakeCookie` | seals the handshake onto the redirect, opens it on the callback | `X_OAUTH_STATE_INVALID`, `X_ENV_MISSING` |
| `exchangeOAuthCode` | POSTs the code + PKCE verifier, verifies the id token | `X_OAUTH_EXCHANGE_FAILED`, `X_OAUTH_TOKEN_INVALID` |
| `oauthProfile` | id-token claims, else userinfo → one normalised identity | `X_OAUTH_EXCHANGE_FAILED` |
| `signInWithOAuth` | links the account, applies MFA, mints the session | `X_UNAUTHENTICATED`, `X_MFA_REQUIRED` |

- PKCE's verifier travels only in the exchange — it proves the code belongs to the browser
  that started the flow.
- `state` is checked before anything reaches the network; `nonce` is checked inside the id
  token, because that is where the code flow actually carries it.
- GitHub reports a bad, reused or expired code as **HTTP 200 with an `error` field**. Trusting
  the status alone there mints a session from a failed exchange.
- An address is only linked to an existing account when **both** sides verified it (`link:
  'verified-email'`). Otherwise whoever registered the address first inherits the login.
- An address the provider did **not** verify never creates an account either — it is the same
  `loginFailed()` the taken-address case answers. Minting one is a pre-hijack: the owner's
  `register()` then collides and their verified login is refused, with the attacker still linked.

## OIDC sign-in as wiring — `oidcLogin`

`oidcLogin(auth, { issuer, … })` is `oauthLogin` over ONE OpenID Connect issuer, with what every
app wrote around it built in. Not a second path: the legs, PKCE, the sealed handshake, the id-token
checks and the session are `oauthLogin`'s. `As of 2026-12`

| It owns (mechanism) | The app owns (convention) |
|---|---|
| discovery on the FIRST request, single-flight, a failure asked again by the next sign-in and from the third in a row after 1 s, 2 s, 4 s … 30 s — nothing is fetched at import | `toActor(claims, context)`: who this person is here (`{ roles, orgId, scopes, externalId }`), or a thrown coded error to refuse them |
| the provider's registration, and enabling it (no `defineAuth({ providers })` entry needed) | the issuer and client values, and where they come from |
| the key set: cached per TTL, refreshed ONCE on an unknown `kid`, then the token is refused | the landing page (`successPath`), the second-factor page (`mfaPath`) |
| descriptors mountable before any of it ran: `start.path` = `/auth/sso/<id>`, `callback.path` = `redirectPath` with the id filled in | listing `<ID>_ISSUER` in its boot guard's keys (`assertConfigured()` remains for a hand-written guard) |

```ts
// apps/web/app/auth/oidc.ts
import { type Auth, type OAuthGrants, oidcLogin } from '@ultimat3/auth';

// The app's one Auth; a thunk — sync or async — is asked on the first request.
declare const appAuth: () => Auth;

export const oidc = oidcLogin(appAuth, {
  id: 'corp-sso',
  issuer: process.env['CORP_SSO_ISSUER'] ?? '',
  // Omit both: CORP_SSO_CLIENT_ID / CORP_SSO_CLIENT_SECRET are read per request.
  // `clientId` with no `clientSecret` is a PUBLIC client: no secret is sent, PKCE is its proof.
  toActor: (claims): OAuthGrants => ({
    roles: Array.isArray(claims['groups']) && claims['groups'].includes('eng') ? ['member'] : [],
  }),
  successPath: '/dashboard',
});
// Mount oidc.start and oidc.callback on runtime.routes, exactly as oauthLogin's legs above.
```

| Refusal | Code | Status |
|---|---|---|
| `state` is not this browser's, a callback URL used twice, the id token's `nonce` is another handshake's | `X_OAUTH_STATE_INVALID` | 400 |
| id token expired, forged, or signed by a `kid` the refreshed key set does not hold | `X_OAUTH_TOKEN_INVALID` | 400 |
| the issuer did not answer discovery (asked again by the next sign-in; from the third failure in a row, after 1 s and up to 30 s) | `X_OAUTH_EXCHANGE_FAILED` | 502 |
| `issuer` is empty — at `assertConfigured()` and on each leg, never at import | `X_CONFIG_INVALID` | 500 |
| the id is registered for another issuer | `X_OAUTH_PROVIDER_DUPLICATE` | 502 |

`redirectPath` is `oauthLogin`'s `callbackPath` (one whole `:provider` segment). `toActor`'s second
argument is `resolveGrants`' context plus the proven `profile`, so a grant kept on `/userinfo` is
`await context.userinfo()`. `oidcDiscovery(options)` is the discovery half alone (`ready()`,
`assertConfigured()`), for a flow that is not `oidcLogin`.

### The development issuer — `oidcDevIdp`

An OIDC issuer in this process: discovery, key set, token and userinfo behind `fetch`, and the
authorize leg as a route on the app's own origin (`/_dev/idp/authorize`). The id token is really
ES256-signed and the code PKCE-bound, so a fresh clone and a test sign in through the real flow
with no network. **Development and test only**: anywhere else — an unnamed environment included —
`oidcDevIdp()` throws `X_CONFIG_INVALID`, because it signs in whoever asks. It is imported from
`@ultimat3/auth/oidc-dev`, never the barrel: the barrel is in every production role's module graph.

```ts
import { type Auth, oidcLogin } from '@ultimat3/auth';
import { oidcDevIdp } from '@ultimat3/auth/oidc-dev';

declare const appAuth: () => Auth;

const idp = oidcDevIdp({
  origin: 'http://localhost:3000',
  user: { sub: 'dev-1', email: 'dev@example.test', claims: { groups: ['eng'] } },
});
// loginOptions: this issuer, its client and transport, the origin and a per-process handshake
// secret — development needs no APP_URL, no SESSION_SECRET and no client registered anywhere.
export const oidc = oidcLogin(appAuth, { id: 'corp-sso', ...idp.loginOptions });
// Mount idp.authorize beside the two legs, with the caller (`x g sign-in --oidc` does, when no issuer is set). In a test: idp.rotateKey({ publish: false }) signs with
// a key the set does not hold; `user` may be a function of the authorize request (a persona).
```

**The authorize leg answers this machine only**, refused in the package itself: it consents for
whoever asks. Mount it with the caller — `idp.authorize.handle(request.raw, { ip: request.ctx.ip })`
(`AuthRouteCaller`; the descriptor's `handle` takes it as an optional second argument, which every
other leg ignores). It refuses `X_FORBIDDEN` (403, before any code is minted) a request carrying a
relay header (`x-forwarded-for`, `forwarded`, `x-real-ip`), a caller address that is not loopback
(`x dev --host` reached from the LAN; `ip: null` is this process calling itself), and a `Host`
that is neither loopback (`localhost`, `*.localhost`, a loopback literal) nor the `origin` the
issuer was built with — a DNS-rebound name. A mount that passes no caller keeps the `Host` and
relay checks; the address check needs the caller, so pass it.

## SSO: one IdentityProvider port, OIDC and SAML

Every federated sign-in is an `IdentityProvider`: `begin` sends the browser out, `complete` takes
the answer back and proves one `OAuthProfile`. Two adapters, one set of routes, one session path.

```ts
import {
  defineAuth,
  identityProviderRoutes,
  memoryAuthAdapter,
  oidcIdentityProvider,
  parseSamlMetadata,
  samlIdentityProvider,
} from '@ultimat3/auth';

// The app's group → role mapping: business convention, so it is yours (axiom 8).
declare function groupsToRoles(claims: Readonly<Record<string, unknown>>): string[];

const auth = defineAuth({ adapter: memoryAuthAdapter(), providers: ['corp', 'github'] });
const routes = identityProviderRoutes(auth, {
  providers: [
    samlIdentityProvider({
      id: 'corp',
      idp: parseSamlMetadata(await Bun.file('config/corp-idp-metadata.xml').text()),
      spEntityId: 'https://app.example.com/saml/metadata',
      trustEmail: true, // required: does this IdP vouch for the addresses it asserts?
      emailDomains: ['corp.example'], // required with true: only these domains are believed
    }),
    oidcIdentityProvider({ provider: 'github' }),
  ],
  resolveGrants: (identity) => ({ roles: groupsToRoles(identity.claims) }), // yours, never shipped
});
// routes.start  GET  /auth/sso/:provider           → 302 to the IdP
// routes.acs    POST /auth/sso/:provider/callback  → SAML ACS (register this URL at the IdP)
// routes.callback GET /auth/sso/:provider/callback → OIDC redirect_uri
```

| Rule | Why |
|---|---|
| The assertion **itself** must be signed; a signed response around an unsigned assertion is refused | the node that is read is the node that was verified — no wrapping |
| Exactly one `saml:Assertion` in the whole document, a direct child of the Response; no ID twice; no `ds:Object` | the signature-wrapping (XSW) attacks all need a second candidate |
| The `Reference` must name the enveloping element's own `ID`; transforms exactly enveloped-signature + exc-c14n | no XPath/XSLT, no detached reference |
| RSA-SHA256 with SHA-256 digests, RSA ≥ 2048 | SHA-1 is refused |
| Keys come from metadata only; `KeyInfo` is never read | a self-signed cert in the response proves nothing |
| NameID text is every text node concatenated | `a@corp.com<!---->.evil.com` reads as what was signed |
| Recipient, Destination, InResponseTo, Audience, NotBefore/NotOnOrAfter (±`skewMs`, 60 s) | SP-initiated only: an unsolicited response has no InResponseTo to match |
| One answer completes once: claimed in `auth.totpReplay` (the shared replay store) until it expires | replay across replicas |
| DOCTYPE, entities, processing instructions refused by the reader | XXE, billion laughs |
| An address is verified only inside `emailDomains` (exact; list subdomains); outside, it can neither link nor create an account. `trustEmail: true` with no domains does not compile, and refuses at construction (`X_CONFIG_INVALID`) | an IdP's admin can assert ANY address — unbound, one tenant's IdP signs in as another tenant's verified user |
| `honourSessionEnd: true` (`As of 2026-12`, default off): a sign-in through this IdP ends at the assertion's `SessionNotOnOrAfter` when that is sooner than `session.absoluteTtlMs` — through the second factor and every rotation too, the cookie's `Max-Age` with it. One already past is refused (`meta.check: 'expired'`). An `IdentityProvider` of your own says the same with `VerifiedIdentity.sessionEndsAt` | somebody disabled at the IdP is out when its session ends, not 30 days later |
| Transient NameIDs refused | linked by a per-login id, every sign-in is a stranger |
| Encrypted assertions refused (`meta.check: 'encrypted'`) | not supported |

Every SAML refusal is `X_SAML_RESPONSE_INVALID` with the failed check in `meta.check` and a fix per
check, logged as `auth.sso.refused`; the anonymous caller gets the code and title only. Bad metadata
is `X_SAML_METADATA_INVALID` at boot. An id the routes do not serve is `X_IDENTITY_PROVIDER_UNKNOWN`.
An adapter of your own is held to the same contract by
`identityProviderConformance` (`@ultimat3/testing/conformance`).

Testing a SAML sign-in: `fakeSamlIdentityProvider({ audience, users })` from `@ultimat3/testing`
answers the AuthnRequest an SP's redirect carries with a signed response, as a chosen user, and `tamper()`s
it. It runs over `@ultimat3/auth/saml-test-idp` (`samlTestIdp()`, `readAuthnRequest()`,
`encodeResponse()`), the in-process IdP this package's own SAML suites sign with — one signer,
one path.

## API keys — how an agent authenticates

`ult_<env>_<id>_<secret>`. The plaintext is shown once; the row holds `sha256(secret)` and is
looked up by the non-secret id.

```ts
import { type Auth, apiKeyActor, issueApiKey, verifyApiKey } from '@ultimat3/auth';

declare const auth: Auth;
declare const orgId: string;

const { plaintext, record } = issueApiKey({ env: 'prod', scopes: ['post:publish'], orgId });
await auth.adapter.putApiKey(record);
export const actor = apiKeyActor(await verifyApiKey(auth.adapter, plaintext));  // kind: 'agent'
```

### A name, and an org's list

`issueApiKey({ …, name: 'CI deploys' })` puts a name on the key (`As of 2026-12`): 1 to
`API_KEY_NAME_MAX` (100) characters, trimmed, no control character, else `X_CONFIG_INVALID`. Bound a
form's input with that constant. It is a label: never in the token, the hash or the actor.
`record.name` is absent on a key nobody named; `describeApiKey` answers `null`.

```ts
import { type Auth, listOrgApiKeys } from '@ultimat3/auth';

declare const auth: Auth;
declare const orgId: string; // from the signed-in actor, after your policy allowed the read

const page = await listOrgApiKeys(auth, orgId, { limit: 50 });
for (const key of page.rows) console.info(key.name ?? key.prefix, key.status, key.lastUsedAt);
export const next = page.hasMore ? await listOrgApiKeys(auth, orgId, { after: page.nextCursor }) : null;
```

| `listOrgApiKeys(auth, orgId, { after?, limit? })` | |
|---|---|
| answers | core's `Page`: newest first; `limit` defaults to 50, never more than `MAX_API_KEY_PAGE` (200) |
| a row | `describeApiKey`'s fields, `userId`, and `status`: `active`, `revoked` or `expired`. Ended keys are marked, not left out, until you delete them. No hash: the statement does not select it |
| `status: 'active'` | is about the key. A key whose owner is disabled is still refused at `verifyApiKey` |
| authorization | none: it lists the org it is given, as `listOrgUsers` does. Your policy runs first |
| a cursor from another org | `X_CURSOR_INVALID` |
| an adapter of your own | implements `listApiKeysByOrg(orgId, { after, limit })`, optional on the seam: without it the call is `X_NOT_IMPLEMENTED`, everything else works. `authAdapterConformance` holds it |

Nothing deletes an ended key by itself. `deleteEndedApiKeys(auth, { before, limit? })` (`As of 2027-01`)
takes the keys revoked or expired before an instant, at most `limit` a call (1,000, never more than
10,000), and answers how many went. An instant ahead of `auth.clock` counts as now, so no key in use
goes. Run it from a `cronJob`:

```ts
import { type Auth, deleteEndedApiKeys } from '@ultimat3/auth';

declare const auth: Auth;
const QUARTER_MS = 90 * 24 * 3_600_000;

export async function purgeEndedKeys(now: Date): Promise<void> {
  const before = new Date(now.getTime() - QUARTER_MS);
  while ((await deleteEndedApiKeys(auth, { before, limit: 1_000 })) === 1_000);
}
```

A deleted key is refused as a revoked one is, and is gone from `listOrgApiKeys`. An adapter of your own
implements `deleteEndedApiKeys(before, limit)`; without it the call is `X_NOT_IMPLEMENTED`.

Quotas, projects and delegation are your app's: keep them in a table keyed on the key's `id`. **Moving
off your own key table:** a side table that only named keys becomes one `update`; a table that held the
hash moves in with one `insert`, and every token already issued keeps working:

```sql
update x_api_keys k set name = s.name from my_key_names s where s.key_id = k.id;

insert into x_api_keys (id, prefix, key_hash, org_id, scopes, last_used_at, expires_at, revoked_at, created_at, name)
select split_part(prefix, '_', 3), prefix, key_hash, org_id, scopes, last_used_at, expires_at, revoked_at, created_at, name
  from my_keys on conflict (id) do update set name = excluded.name;
```

### Verification

`verifyApiKey` answers `{ record, owner }`. A key is its owner's credential, `As of 2026-10`:

| The key | What verification does |
|---|---|
| names no `userId` | nothing more — a key no user owns is cut by its scopes and its org alone |
| names a `userId` | re-reads that user from the store. Missing or disabled is the same `X_API_KEY_INVALID` every other rejection is, on the very next use; `disableUser` also revokes the key outright |
| names a `userId` and an `orgId` | the same refusal while that user is in ANOTHER org (`As of 2026-12`), whatever they hold there. In no org is not refused: it is how an app that keeps membership in its own table reads. Such an app passes `verifyApiKey(store, plaintext, clock, { memberOf: (owner, orgId) => … })`, which then decides alone, on every use, on the primary; only `true` is a yes, so rows or a count refuse the key. Where everybody's one org is on the row, `memberOf: (owner, orgId) => owner.orgId === orgId` refuses an owner in none too. `memberInvite.revoke`, and a sign-in that answers no org, revoke the key outright |

The `env` segment is part of the credential: a key issued `dev` and presented as `ult_prod_…` is
the same `X_API_KEY_INVALID`, so the triage label cannot be forged. `lastUsedAt` is written at most
once per `API_KEY_TOUCH_MS` (60 s), `As of 2026-11`: a dashboard's "last used", never an audit
trail — N requests a second on one key are N reads, not N row-locked `UPDATE`s, the trade a
session's `idleSlideMs` makes.

A key's scopes only ever shrink on the way to the actor — never the owning user's roles, never a
default set:

- `*` and `<resource>:*` are refused at `issueApiKey` (`X_CONFIG_INVALID`), and dropped from a row
  that already holds one.
- A key a user owns keeps only the scopes that owner's grants cover — `@ultimat3/core`'s
  `grantCovers`, the reading `can()` uses: an owner with `billing:invoice:*` covers
  `billing:invoice:read`, never `billing:refund:issue`. This package can read the
  row's `permissions` and `scopes` (`directGrants`) and cannot expand a role — that is
  `@ultimat3/policy`'s — so an app whose users hold roles says what they grant:

```ts
import { type ApiKeyVerifyStore, apiKeyResolver, directGrants } from '@ultimat3/auth';
import { expandRoles } from '@ultimat3/policy';

declare const keys: ApiKeyVerifyStore;

export const resolveKey = apiKeyResolver(() => keys, {
  grantsOf: (owner) => [...directGrants(owner), ...expandRoles(owner.roles)],
});
```

Without `grantsOf`, a key owned by a user who holds only roles resolves with no scopes at all.

**A person in several orgs** (`As of 2026-12`): `grantsOf(owner, orgId)` is told the key's own org, and
must answer with what the owner may do in THAT one. The row's `roles` do not say where they are held, so
expanding them makes the viewer of one org write there because they own another. Roles in a table of your
own are one read with the membership:

```ts
import { type ApiKeyVerifyStore, apiKeyResolver } from '@ultimat3/auth';
import { expandRoles } from '@ultimat3/policy';

declare const keys: ApiKeyVerifyStore;
/** The roles held in that org; none for somebody who is no member. */
declare function rolesIn(userId: string, orgId: string): Promise<readonly string[]>;

export const resolveMemberKey = (token: string) => {
  let roles: readonly string[] = [];
  return apiKeyResolver(() => keys, {
    memberOf: async (owner, orgId) => {
      roles = await rolesIn(owner.id, orgId);
      return roles.length > 0;
    },
    grantsOf: () => expandRoles(roles),
  })(token);
};
```

`memberOf` is asked first, and never for a key of no org, which so gets nothing here.

### The resolver a mount takes

`apiKeyResolver(() => store)` is that last line as the `resolveToken` a bearer mount
(`defineApi({ http: { mounts } })`) and an MCP endpoint (`defineAppMcp`) both take — one resolver
for both doors.

```ts
import type { ApiKeyVerifyStore } from '@ultimat3/auth';
import { apiKeyResolver, postgresAuthAdapter } from '@ultimat3/auth';

let keys: ApiKeyVerifyStore | undefined;

/** `resolveToken: resolveKey` — on the mount, and on `defineAppMcp()`. */
export const resolveKey = apiKeyResolver(() => {
  keys ??= postgresAuthAdapter();
  return keys;
});
```

| Presented | Answer |
|---|---|
| a live key | `{ actor, scopes }` — the agent actor for the key's org, and the scopes that actor carries as a `Set` |
| malformed, unknown, wrong secret, revoked, expired, or owned by a user who is gone, disabled or no longer in the key's org | `null`, all alike: the mount answers one indistinguishable 401 |
| a store that FAILS, or a `memberOf` that does | the throw, untouched — a database that is down is not a wrong key |

The store is a THUNK, read when a token is presented: a mount is declared when its module is
evaluated, and which store serves (memory or Postgres) is often decided at boot.
`postgresAuthAdapter()` with no client reads the ambient `db()` on every call, so the instance can
be built before boot installs the client, and joins an open `withTransaction`. In a test the store is `memoryAuthAdapter()` — every `AuthAdapter` is an
`ApiKeyVerifyStore` (an `ApiKeyStore` that can also `findUserById`).

## A person's identity, for a subject export or erase

`authSubjectTarget({ executor, user })` is the identity tables as a `defineSubject({ targets })`
entry (`@ultimat3/jobs`). `user(subject)` names the `x_users.id` the subject is
(`({ row }) => String(row.userId)`), or `undefined` for none. The export carries the `x_users` row
(its named columns) — never `password_hash`, `mfa_secret` or a recovery digest; the erase
deletes the user (sessions and accounts cascade), their API keys and pending verifications. A
user in several orgs is erased from all of them: list it `{ target, retain }` when that is wrong.

## Errors

| Code | When |
|---|---|
| `X_UNAUTHENTICATED` | no actor, unknown session, or any failed credential path |
| `X_SESSION_EXPIRED` | idle or absolute expiry, named in `cause` |
| `X_MFA_REQUIRED` | password proven, second factor outstanding |
| `X_MFA_SECRET_UNSEALED` | a stored `mfa_secret` is not sealed; it is refused, never read. `x auth seal-mfa --json` |
| `X_OAUTH_STATE_INVALID` | state, nonce or PKCE verifier did not match |
| `X_OAUTH_EXCHANGE_FAILED` | the provider refused the exchange, or returned no usable identity |
| `X_OAUTH_TOKEN_INVALID` | the id token failed its signature, issuer, audience or expiry check, or no key in the published set matched its `kid` |
| `X_OAUTH_PROVIDER_UNKNOWN` | the URL named a provider nothing registered, one `defineAuth({ providers })` did not enable, or one whose `*_CLIENT_ID`/`*_CLIENT_SECRET` are unset — all three answer 404 with the same body, because telling an anonymous caller which is which describes this deployment for free. The real reason is logged. The refusal lists only the two built-ins, never your registry |
| `X_OAUTH_PROVIDER_DUPLICATE` | two `registerOAuthProvider` calls claimed one id — at boot, never at a login |
| `X_OAUTH_DENIED` | the user pressed Cancel, or the provider declined — `403`, never a `502` |
| `X_PASSWORD_WEAK` | strength check rejected the password |
| `X_ACCOUNT_LOCKED` | the per-ip, per-account or per-org bucket is inside its lockout. The per-ip bucket counts a network (`ipKey` over core's `addressNetwork`: IPv4 whole, IPv6 by its /64). The cause names the caller's own network or email, never an org |
| `X_API_KEY_INVALID` | key unknown, revoked, expired, wrong, or owned by a user who is gone or disabled |
| `X_ENV_MISSING` | `oauthCredentials()` found no client id or secret for an enabled provider |
| `X_AUTH_WRITE_FAILED` | an `AuthAdapter` lost a write it accepted — `emailVerifiedNotStored(provider, userId)` when `updateUser` drops the OAuth verified stamp |
| `X_PASSKEY_INVALID` | a passkey response failed its signature, origin, rp id, UP/UV flag, owner or counter check |
| `X_PASSKEY_CHALLENGE_EXPIRED` | a passkey ceremony named a challenge that is unknown, already used or past its TTL |
| `X_PASSKEY_STEP_UP_REQUIRED` | a step-up `verify` with no proof, a proof for other bytes, or a user with no passkey |
| `X_AUTH_SIGN_IN_UNCONFIGURED` | `signInUnconfigured(role, missing)`, thrown by the boot guard `x g sign-in` writes into the app: a `web` or `sync` role outside development and test with sign-in keys unset. Off the socket — a boot refusal, never a response |

```bash
bun test ./packages/auth/
bun run --filter @ultimat3/auth typecheck
```

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `AuthError` | any `AuthErrorCode` | `src/errors.ts` |

## Supporting exports

`As of 2026-11-02`.

| Name | What |
|---|---|
| `VerifyApiKeyOptions` | `{ memberOf? }`: what `verifyApiKey` takes after the clock, and `apiKeyResolver` in its options |
| `MfaChallengeOptions` | what `mfaChallengeRequired(auth, userId, keys?, options?)` takes last: `passwordHashes`, the hash your own first leg was proven against, and the stronger one it stored if it did. Omitted, the row is read |
| `UserInOrg` | `{ orgId }`: the org a patch was decided for, `AuthAdapter.updateUser`'s third argument |
| `JwtBearerCaller` | what `jwtBearerResolver` answers: `{ actor, scopes }`, structurally `ApiKeyCaller` |
| `JwtBearerResolverOptions` | what `jwtBearerResolver` takes |
| `WorkloadCheck` · `WorkloadTokenCheck` | `checkWorkloadToken`'s verdict: the token, or the check that refused it |
| `PostgresTotpReplayGuard` | the `TotpReplayGuard` `postgresTotpReplayGuard` returns |
| `PostgresTotpReplayGuardOptions` | what `postgresTotpReplayGuard` takes |
| `verificationsPurgeTarget({ executor, retentionMs? })` · `VERIFICATION_RETENTION_MS` | the sweep of `x_verifications` (`VerificationsPurgeOptions` in, a `VerificationsPurgeTarget` out): a row goes `retentionMs` past its `expires_at`, a day by default and at least an hour, used or not, 1,000 at a time. A framework boot runs it hourly at `auth.verificationRetentionMs`. The mark that somebody joined through `defineMemberInvite` is kept until a revoke takes it |
| `TotpReplayFactory` | `() => TotpReplayGuard`: what `installTotpReplay` takes (`@ultimat3/auth/adapter`) |
| `PasskeyPolicy` · `PasskeyPolicyInput` · `PasskeyRelyingParty` | the `passkeys` block, resolved and as written; the `{ rpId, origins }` a verifier needs |
| `PasskeyCredential` · `PasskeyChallengeRecord` · `PasskeyEvidence` · `PasskeyCeremony` · `PasskeyStore` | the passkey rows and the adapter slice that stores them |
| `PasskeyCreationOptions` · `PasskeyRequestOptions` · `PasskeyCredentialDescriptor` (the two responses: `@ultimat3/auth/client`) | the JSON wire of a ceremony (WebAuthn L3's `*JSON` dictionaries) |
| `PasskeyLogin` · `PasskeyStepUp` · `PasskeyStepUpOptions` | what the two factories answer and take |
