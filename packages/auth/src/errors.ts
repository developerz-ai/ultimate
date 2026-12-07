// Single responsibility: this package's stable X_ codes and the factories that build them.
// Auth is the one layer where a precise error message is itself a vulnerability, so the
// factories here are deliberately coarse — `rate-limit.ts` owns the single login failure
// every credential path must throw, and nothing else describes *why* a credential failed.

import {
  deniedCallerFix,
  registerErrorCodes,
  renderCauseValue,
  renderFixLiteral,
  UltimateError,
} from '@ultimat3/core';

/** Codes this package declares and owns. `X_UNAUTHENTICATED` is auth's; http only borrows it. */
export const AUTH_OWNED_ERROR_CODES = [
  'X_UNAUTHENTICATED',
  'X_SESSION_EXPIRED',
  'X_MFA_REQUIRED',
  'X_MFA_SECRET_INVALID',
  'X_OAUTH_STATE_INVALID',
  'X_OAUTH_EXCHANGE_FAILED',
  'X_OAUTH_TOKEN_INVALID',
  'X_OAUTH_PROVIDER_UNKNOWN',
  'X_OAUTH_PROVIDER_DUPLICATE',
  'X_OAUTH_DENIED',
  'X_PASSWORD_WEAK',
  'X_ACCOUNT_LOCKED',
  'X_API_KEY_INVALID',
  'X_AUTH_WRITE_FAILED',
  'X_AUTH_LIMITER_NOT_SHARED',
  'X_AUTH_LIMITER_POLICY_MISMATCH',
  'X_MFA_SECRET_UNSEALED',
  'X_AUTH_SIGN_IN_UNCONFIGURED',
  'X_AUTH_SERVER_INVALID',
  'X_AUTH_CONSENT_INVALID',
  'X_AUTH_GRANT_DISABLED',
  'X_VERIFICATION_PURPOSE_INVALID',
  'X_VERIFICATION_PURPOSE_UNKNOWN',
  'X_PASSKEY_INVALID',
  'X_PASSKEY_CHALLENGE_EXPIRED',
  'X_PASSKEY_STEP_UP_REQUIRED',
  'X_SAML_RESPONSE_INVALID',
  'X_SAML_METADATA_INVALID',
  'X_IDENTITY_PROVIDER_UNKNOWN',
  'X_AUTH_CLIENT_INVALID',
  'X_AUTH_GRANTS_UNSUPPORTED',
  'X_PASSKEY_LABEL_INVALID',
  'X_PASSKEY_RENAME_UNSUPPORTED',
  'X_AUTH_USER_IDS_TOO_MANY',
] as const;

/**
 * Codes another package owns that auth only throws: `X_FORBIDDEN` is `@ultimat3/policy`'s and
 * `X_NOT_IMPLEMENTED` is `@ultimat3/core`'s. No titles here on purpose — a second copy of a title
 * is a title that drifts, and registering one of these would be `X_ERROR_CODE_DUPLICATE`.
 */
// `X_ENV_MISSING` and `X_CONFIG_INVALID` were thrown here long before they were declared here —
// oauth-cookie.ts and oauth-exchange.ts refuse on a missing secret, oauth-login.ts on a bad
// config. An undeclared borrow is a code the manifest cannot attribute to the package that throws
// it, so `x errors` could not point a reader at this file.
// `X_OVERLOADED` is `@ultimat3/http`'s, borrowed rather than re-declared: this package is the
// same tier and can never import http, but a refusal to start 19 MiB of argon2 work IS load
// shedding and must read as the same thing to a client (503 + Retry-After) whichever layer shed it.
export const AUTH_BORROWED_ERROR_CODES = [
  'X_FORBIDDEN',
  'X_NOT_IMPLEMENTED',
  'X_ENV_MISSING',
  'X_CONFIG_INVALID',
  'X_OVERLOADED',
] as const;

/** Every code auth can throw: the ones it owns plus the ones it borrows. */
export const AUTH_ERROR_CODES = [...AUTH_OWNED_ERROR_CODES, ...AUTH_BORROWED_ERROR_CODES] as const;

export type AuthOwnedErrorCode = (typeof AUTH_OWNED_ERROR_CODES)[number];
export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number];

export const AUTH_ERROR_TITLES: Readonly<Record<AuthOwnedErrorCode, string>> = {
  X_UNAUTHENTICATED: 'no authenticated actor for this request',
  X_SESSION_EXPIRED: 'session passed its idle or absolute expiry',
  X_MFA_REQUIRED: 'a second factor is required before this session is usable',
  X_MFA_SECRET_INVALID: 'the totp secret is not base32, so it carries no key to check a code with',
  X_OAUTH_STATE_INVALID: 'oauth state, nonce or pkce verifier did not match',
  X_OAUTH_EXCHANGE_FAILED: 'the oauth provider refused the exchange or returned no usable identity',
  X_OAUTH_TOKEN_INVALID: 'id token failed its signature, issuer, audience or expiry check',
  X_OAUTH_PROVIDER_UNKNOWN: 'the URL named a provider this app has not enabled',
  X_OAUTH_PROVIDER_DUPLICATE: 'two oauth providers were registered under one id',
  X_OAUTH_DENIED: 'the user or the provider declined the authorization',
  X_PASSWORD_WEAK: 'password does not meet the configured policy',
  X_ACCOUNT_LOCKED: 'too many failed attempts; this key is locked out',
  X_API_KEY_INVALID: 'api key is unknown, revoked, expired or wrong',
  X_AUTH_WRITE_FAILED: 'an adapter write returned no row, so it cannot be confirmed',
  X_AUTH_LIMITER_NOT_SHARED: 'the lockout is declared fleet-wide and the limiter is per-process',
  X_AUTH_LIMITER_POLICY_MISMATCH: 'the limiter in use enforces other numbers than the app declared',
  X_MFA_SECRET_UNSEALED: 'a stored totp secret is not sealed, so it is never read as one',
  X_AUTH_SIGN_IN_UNCONFIGURED:
    'a people-facing role started with no sign-in settings outside development and test',
  X_AUTH_SERVER_INVALID: 'the authorization server was configured with a field it cannot run on',
  X_AUTH_CONSENT_INVALID: 'a consent was approved for a request the authorization server refuses',
  X_AUTH_GRANT_DISABLED: 'a token request named a grant this authorization server does not enable',
  X_VERIFICATION_PURPOSE_INVALID: 'a verification purpose was declared twice or without a template',
  X_VERIFICATION_PURPOSE_UNKNOWN:
    'a verification token was issued or consumed for a purpose nothing declared',
  X_PASSKEY_INVALID:
    'a passkey ceremony response failed its signature, origin, rp id, flag or counter check',
  X_PASSKEY_CHALLENGE_EXPIRED:
    'a passkey ceremony named a challenge that is unknown, already used or past its ttl',
  X_PASSKEY_STEP_UP_REQUIRED:
    'a sensitive action ran without a fresh user-verified passkey proof for its digest',
  X_SAML_RESPONSE_INVALID:
    'a saml response failed its signature, wrapping, audience, recipient, time, InResponseTo or replay check',
  X_SAML_METADATA_INVALID:
    'saml IdP metadata has no entity id, HTTP-Redirect sign-on endpoint or signing certificate',
  X_IDENTITY_PROVIDER_UNKNOWN: 'the URL named an identity provider the sso routes were not given',
  X_AUTH_CLIENT_INVALID:
    'an oauth client was registered with a list value the store cannot hold as one value',
  X_AUTH_GRANTS_UNSUPPORTED: "the authorization server's store cannot list a subject's live grants",
  X_PASSKEY_LABEL_INVALID: 'the passkey label is not one a person can read back',
  X_PASSKEY_RENAME_UNSUPPORTED: 'the auth adapter cannot rename a passkey',
  X_AUTH_USER_IDS_TOO_MANY: 'more user ids were asked for in one read than findUsersByIds accepts',
};

// Registered unconditionally, in one call: a second package claiming a code auth owns has to fail
// loudly as X_ERROR_CODE_DUPLICATE at import. A presence guard would turn that collision into
// whichever package loaded first deciding what the code means.
registerErrorCodes(
  Object.fromEntries(Object.entries(AUTH_ERROR_TITLES).map(([code, title]) => [code, { title }])),
  { owner: 'framework' },
);

/** Every code an `AuthError` may carry — the owned ones and the two borrowed ones alike. */
export type AuthThrowCode = AuthErrorCode;

export class AuthError extends UltimateError {
  override readonly name = 'AuthError';

  constructor(init: {
    code: AuthThrowCode;
    cause: string;
    fix: string;
    /** A remote caller's fix, when `fix` names something only the app's developer can run. */
    callerFix?: string | undefined;
    meta?: Readonly<Record<string, unknown>> | undefined;
  }) {
    // No `docs:`: `UltimateError` fills it from `describeErrorCode(code).docs`. The
    // `https://ultimate.dev/errors/<code>` link this built until 9.x answered 404, host and all.
    super({
      code: init.code,
      cause: init.cause,
      fix: init.fix,
      callerFix: init.callerFix,
      meta: init.meta,
    });
  }
}

/**
 * The two things that produce an anonymous actor on a surface that needs one, so the fix names
 * both: the request carried no `__Host-x_session` cookie, or it did and nothing resolved it.
 * `authenticate()` returns the anonymous actor for a missing cookie rather than throwing, which
 * is correct — and is exactly why the failure surfaces here, one layer later, instead of there.
 */
export const authUnauthenticated = (surface: string): AuthError =>
  new AuthError({
    code: 'X_UNAUTHENTICATED',
    cause: `${surface} needs an actor but ctx.actor is anonymous`,
    fix: 'authenticate(auth, readSessionCookie(request, auth.sessions.policy))   // once, at the boundary — and send the __Host-x_session cookie with this request',
  });

export const authForbidden = (surface: string, reason: string): AuthError =>
  new AuthError({
    code: 'X_FORBIDDEN',
    cause: `${surface} denied: ${reason}`,
    fix: 'x policy explain --json   # shows which grant the actor is missing',
    callerFix: deniedCallerFix(),
  });

/** `kind` names which clock ran out — the two expiries are evaluated independently. */
export const sessionExpired = (kind: 'absolute' | 'idle', sessionId: string): AuthError =>
  new AuthError({
    code: 'X_SESSION_EXPIRED',
    cause: `session ${sessionId} passed its ${kind} expiry`,
    fix: `defineAuth({ session: { ${kind}TtlMs: <ms> } })   // a longer ${kind} window — or sign in again`,
  });

export const sessionUnknown = (): AuthError =>
  new AuthError({
    code: 'X_UNAUTHENTICATED',
    cause: 'the session cookie does not match any live session',
    // No lookup by cookie is offered, and that is deliberate: a forged id and a deleted session
    // are indistinguishable here by design. The reader signs in again; a developer holding a
    // user id can see what is still live without the cookie telling them anything.
    fix: 'listDevices(auth.sessions, userId)   // the sessions still live for a user — sign in again to mint a fresh one',
  });

/**
 * Shed BEFORE the KDF runs, the same decision `@ultimat3/http`'s `admit` stage makes for a whole
 * request. `retryAfterSeconds` rides in `meta` because this package cannot reach an HTTP header;
 * the host reads it onto `Retry-After`.
 */
export const kdfOverloaded = (active: number, queued: number): AuthError =>
  new AuthError({
    code: 'X_OVERLOADED',
    cause: `${active} password hashes are already running and ${queued} more are queued`,
    fix: 'installKdfGate({ maxConcurrent, maxQueued })   // from @ultimat3/auth/adapter, in apps/web/runtime.ts, only if the box has the memory — every argon2id hash holds ~19 MiB while it runs; otherwise retry after the Retry-After header',
    meta: { active, queued, retryAfterSeconds: 1 },
  });

/**
 * The second leg is `completeMfa(auth, challenge, code)` (`mfa-challenge.ts`), and the only thing
 * that correlates it with a passed first leg is `meta.challenge`: a sealed, short-lived value the
 * sign-in handler carries to the caller and back. It replaces a bare user id, which made any
 * second leg built on it unauthenticated by construction.
 *
 * The challenge is `meta`, never `cause`: both surfaces that render this code to an anonymous
 * caller (`oauth-route.ts`'s `publicBody`, `@ultimat3/http`'s problem document) publish `cause`
 * and drop `meta`, so the handler decides where it travels — a cookie or its own response body.
 */
export const mfaRequired = (challenge: string): AuthError =>
  new AuthError({
    code: 'X_MFA_REQUIRED',
    cause: 'this account has TOTP enrolled and the second factor has not been satisfied',
    fix: 'await completeMfa(auth, challenge, code)   // catch X_MFA_REQUIRED in your sign-in handler, hand error.meta.challenge to the caller, and finish with this',
    meta: { challenge },
  });

/**
 * A challenge `completeMfa` will not act on: not one this app sealed, past its expiry, or naming
 * an account that can no longer finish (deleted, disabled, or no longer enrolled). One refusal
 * for all of them — which it was is not the caller's to learn.
 */
export const mfaChallengeInvalid = (): AuthError =>
  new AuthError({
    code: 'X_UNAUTHENTICATED',
    cause: 'the second-factor challenge is not one this app issued, or it is no longer usable',
    fix: 'await login(auth, { email, password })   // sign in again for a fresh challenge',
  });

/** A wrong or already-spent code. The attempt it cost stays counted against the account. */
export const mfaCodeRejected = (): AuthError =>
  new AuthError({
    code: 'X_UNAUTHENTICATED',
    cause: 'the second-factor code did not match, or it was already used',
    fix: 'await completeMfa(auth, challenge, code)   // retry with the current code from the authenticator app',
  });

/**
 * A stored or imported TOTP secret the decoder cannot read. `base32Decode` answers zero bytes for
 * any character outside the alphabet AND for `''`, and an HMAC keyed with zero bytes is a valid
 * HMAC — so `totpCode` was handing out a six-digit code derived from no secret at all, one shared
 * stream every malformed row in the table verified against. A code nobody had to know a secret to
 * compute is not a second factor, so there is no code to hand back: this refuses instead.
 *
 * `verifyTotp` does NOT throw it. A login checking a broken row is the generic failure, exactly as
 * `verifyAgainst` treats a stored hash Bun cannot read — a coded throw out of the verify path is a
 * 500 where a credential refusal belongs, and it answers "this account's secret is malformed" to
 * whoever asked. The secret itself never reaches `cause:` or `fix:`: it is a credential, and both
 * are logged.
 */
export const mfaSecretInvalid = (surface: string): AuthError =>
  new AuthError({
    code: 'X_MFA_SECRET_INVALID',
    cause: `${surface} was given a totp secret that is not RFC 4648 base32, so it decodes to zero bytes`,
    fix: 'const { secret } = enrolTotp(auth, { account: user.email })   // issue a fresh one and store it — an imported secret must be base32 (A-Z and 2-7, padding, spaces and dashes ignored) and decode to at least one byte',
  });

/**
 * A stored secret that is not sealed. It is refused rather than read: the plaintext path is the
 * thing sealing removes, and a reader that fell back to it would keep it alive for good. The fix
 * is the one-shot that seals every such row; `x doctor` reports the count before a user does.
 */
export const mfaSecretUnsealed = (): AuthError =>
  new AuthError({
    code: 'X_MFA_SECRET_UNSEALED',
    cause:
      'x_users.mfa_secret holds a value that is not sealed — written before second-factor secrets were sealed at rest, or written past saveTotpSecret — and a plaintext secret is never read as one',
    fix: 'x auth seal-mfa --json',
  });

/**
 * The boot guard `x g sign-in` writes, refusing a people-facing role (`web`, `sync`) outside
 * development and test when the app's sign-in settings are unset: started anyway, every
 * policy-protected route answers 401 and nobody can sign in to fix it. The guard is the app's —
 * an API-only app has no sign-in — so the code is here and the decision to throw it is not.
 */
export const signInUnconfigured = (role: string, missing: readonly string[]): AuthError =>
  new AuthError({
    code: 'X_AUTH_SIGN_IN_UNCONFIGURED',
    cause: `the ${renderCauseValue(role)} role serves people and sign-in is unconfigured: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} unset`,
    // The env edit itself: `x env example` is an app-tree command, absent from a deployed image.
    fix: `export <KEY>="<value>"   # each key the cause names, in the role's deployed environment (compose environment:, the platform's secrets), then restart the role`,
    meta: { role, missing: [...missing] },
  });

/**
 * `defineAuth({ mfa: { required: true } })`, refused where it is declared. The option read as a
 * security guarantee — "this deployment requires a second factor" — and nothing in this package
 * could make it true: `login()` and `signInWithOAuth()` branch on `user.mfaSecret` alone, so a
 * user who never enrolled was handed a fully-privileged session under it, and `actorFromUser`
 * strips privileges only for a user who HAS a secret, so there is no half-authenticated actor to
 * hand them instead. Enforcing it inside `login()` would refuse exactly the people with nothing to
 * offer, with no enrolment route shipped to send them to — a permanent lockout, not a second
 * factor. So the declaration is refused at boot, exactly as `assertAuthLimiterPolicy` refuses a
 * per-process limiter under a fleet-wide lockout: a guarantee this package cannot show holds is
 * never assumed. `X_CONFIG_INVALID` is core's code, borrowed rather than re-declared.
 */
export const mfaRequiredUnenforceable = (): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause:
      'defineAuth({ mfa: { required: true } }) declares a second factor this package does not enforce: login() mints a full session for any user whose mfaSecret is null',
    fix: 'defineAuth({ mfa: { issuer } })   // drop required, and gate it in your own sign-in handler, where the enrolment route lives: if (user.mfaSecret === null) send them to enrolTotp(auth, { account: user.email }) instead of createSession(auth.sessions, ...)',
  });

/**
 * A `totpReplay` with no `claim`: a guard written for the `isUsed`/`remember` pair, which could not
 * be atomic across a network. `X_CONFIG_INVALID` is core's code, borrowed like the one above.
 */
export const totpReplayGuardInvalid = (): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause:
      'defineAuth({ totpReplay }) has no claim function, so completeMfa has no way to spend a TOTP step',
    fix: 'defineAuth({ totpReplay: { claim: (subject, step, at) => firstUse(subject, step, at) } })   # claim(subject, step, at) replaces isUsed/remember, answering true the first time and false for a replay; or drop the totpReplay option on a framework-booted process',
    meta: { option: 'totpReplay' },
  });

/**
 * `login(auth, { handle })` on an app whose `defineAuth` named no `handles` lookup. Refused before
 * any bucket is reserved or any hash run: this is a wiring fault, never a failed guess.
 */
export const handlesUndeclared = (): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause:
      'login() was handed a handle, and defineAuth declared no handles lookup to resolve one to a user',
    fix: 'defineAuth({ adapter, handles: async (handle) => (await db.users.where({ handle }).one())?.id ?? null })',
  });

/**
 * A policy NUMBER that is not one, refused where `defineAuth` still names the key.
 *
 * Every one of these arrives as `Number(process.env.SESSION_TTL_MS)` as often as a literal, and
 * that is `NaN` for an unset variable — not nullish, so the spread over the defaults keeps it, and
 * then every comparison it reaches is false. What that produces is not a short session or a weak
 * password, it is the RULE not existing: `now >= NaN` is false, so a session never expires on
 * either clock; `password.length < NaN` is false, so the empty password was accepted. Both were
 * measured. `X_CONFIG_INVALID` is core's code, borrowed rather than re-declared, beside
 * `mfaRequiredUnenforceable` above and for the same reason — a declaration this package cannot
 * honour is not a new kind of failure.
 */
export const authPolicyNumberInvalid = (
  key: string,
  value: number,
  expected: string,
  consequence: string,
): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause: `defineAuth({ ${key}: ${String(value)} }) is not ${expected}; ${consequence}, so the rule is not enforced at all rather than enforced wrongly — and NaN is what Number(process.env.…) answers for an unset variable`,
    fix: `Number.parseInt(process.env.AUTH_TTL_MS ?? '2592000000', 10)   // pass ${expected} for ${key} in defineAuth, and parse an environment value with a default — Number.parseInt(process.env.AUTH_TTL_MS ?? '', 10) is NaN when the variable is unset`,
    meta: { option: key, value: String(value) },
  });

/**
 * An api key `env` the parser cannot read back. `parseApiKey` splits `ult_<env>_<id>_<secret>` on
 * `_`, so `issueApiKey({ env: 'live_eu' })` minted a key its own verifier refused. Refused at
 * issue — `X_CONFIG_INVALID`, borrowed like the two above — never at first use.
 */
export const apiKeyEnvInvalid = (env: string): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause: env.includes('_')
      ? `api key env ${renderCauseValue(env)} contains "_", which parseApiKey splits on`
      : `api key env ${renderCauseValue(env)} is not lowercase letters, digits and "-", the only spelling that survives parseApiKey and reads the same in every log`,
    fix: "issueApiKey({ env: 'live-eu', scopes })   // env matches ^[a-z0-9-]+$",
    meta: { option: 'env' },
  });

/**
 * A wildcard scope on an api key. `*` and `<resource>:*` are how a ROLE is granted everything; on
 * a key they are a credential that silently grows with every permission the app adds later.
 * Refused at issue — `X_CONFIG_INVALID`, borrowed like the ones above.
 */
export const apiKeyScopeWildcard = (scope: string): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause: `api key scope ${renderCauseValue(scope)} is a wildcard, and a key carries exactly the permissions it names`,
    fix: "issueApiKey({ env, scopes: ['post:read', 'post:publish'] })   // each permission by name, never a wildcard",
    meta: { option: 'scopes' },
  });

export const passwordWeak = (reasons: readonly string[]): AuthError =>
  new AuthError({
    code: 'X_PASSWORD_WEAK',
    cause: `password rejected: ${reasons.join('; ')}`,
    fix: 'defineAuth({ password: { minLength } })   // relax the policy — or choose a longer, uncommon password',
  });

/** The tenant bucket's key prefix. Declared here because the refusal below must recognise it. */
export const ORG_KEY_PREFIX = 'org:';

/**
 * The escape is `recordSuccess(key)`, which is what a successful login already calls: it deletes
 * the bucket, so it clears exactly this one key and nothing else. `reset()` exists too and is the
 * wrong reach — it drops every bucket in the table, including the spray this lockout is holding.
 *
 * An `ip:` or `account:` key is the caller's own input, so it is echoed (escaped). A tenant key is
 * NOT: the org id was looked up from the address the caller typed, and naming it — or even saying
 * "an organisation" — confirms to an anonymous caller that the address belongs to a member.
 */
export const accountLocked = (key: string, retryAfterSeconds: number): AuthError => {
  const tenant = key.startsWith(ORG_KEY_PREFIX);
  return new AuthError({
    code: 'X_ACCOUNT_LOCKED',
    // `renderCauseValue`: `ipKey(ip)` builds the key from whatever address string its caller
    // passed, so a newline in it would write a second log line an operator reads as genuine.
    cause: tenant
      ? `sign-in is locked out for another ${retryAfterSeconds}s after repeated failures`
      : `${renderCauseValue(key)} is locked out for another ${retryAfterSeconds}s after repeated failures`,
    fix: tenant
      ? `await auth.orgLimiter.recordSuccess(orgKey(user.orgId))   // clears the one bucket that is holding — or wait ${retryAfterSeconds}s, or raise defineAuth({ rateLimit })`
      : `await auth.limiter.recordSuccess(${renderFixLiteral(key, '<key>')})   // clears this one bucket — or wait ${retryAfterSeconds}s, or raise defineAuth({ rateLimit })`,
    // `kdfOverloaded`'s shape: `@ultimat3/http`'s `retryAfterOf` reads exactly this field. `key`
    // stays out — `cause`/`fix` escape it on purpose and `meta` is read by surfaces that do not.
    meta: { retryAfterSeconds },
  });
};

/** One shape for every api-key rejection: unknown, revoked, expired and wrong all look alike. */
export const apiKeyInvalid = (): AuthError =>
  new AuthError({
    code: 'X_API_KEY_INVALID',
    cause: 'the presented api key is unknown, revoked, expired or does not match its hash',
    // Which of the four it was is not named here and never will be — see the factory's contract
    // above — so the fix is the one action that resolves all four: issue a replacement.
    fix: 'const { plaintext, record } = issueApiKey({ env, scopes }); await auth.adapter.putApiKey(record)   // issue a replacement — auth.adapter.listApiKeys(ownerId) through describeApiKey() shows which keys are still live',
  });

/**
 * A write whose `returning *` came back empty wrote nothing the caller may trust. Synthesising a
 * row from `{}` is what would let `register()` hand back a user with no id and no email — a
 * registration that reads as successful and authenticates nobody — so the adapter fails closed.
 */
export const authWriteFailed = (operation: string, table: string): AuthError =>
  new AuthError({
    code: 'X_AUTH_WRITE_FAILED',
    cause: `${operation} returned no row from ${table}, so the write cannot be confirmed`,
    fix: `x db migrate   # then, if ${table} is already there: x dev, and read it in the db panel at /_x`,
    meta: { operation, table },
  });

/**
 * A write the table's own UNIQUE constraint refuses. Same code as the write above, because it is
 * the same failure to an operator — the row is not there and the caller must not assume it is —
 * and the cause says which of the two happened.
 *
 * `MemoryAuthAdapter` enforced neither `x_users.email` nor `x_users.external_id`, while `PostgresAuthAdapter`
 * leans on both: two `register()` calls at one address made TWO rows in memory, and the second was
 * unreachable forever because `findUserByEmail` returns the first. That adapter is what `x new`
 * scaffolds and what every test runs against, so the duplicate path was only exercised against the
 * permissive half of the seam.
 */
export const authUniqueViolation = (operation: string, table: string, column: string): AuthError =>
  new AuthError({
    code: 'X_AUTH_WRITE_FAILED',
    cause: `${operation} would add a second ${table} row with the same ${column}, which that column's unique constraint refuses`,
    fix: `await auth.adapter.findUserByEmail(normaliseEmail(email))   // look the row up first and update it — or write a different ${column}`,
    meta: { operation, table, column },
  });

/**
 * At `defineAuth`, never at a login. `replicas: 3` behind one policy means each process counts
 * failures on its own, so the account survives `maxAttempts × 3` guesses and a lockout established
 * on one replica is invisible to the other two — a throttle that reads as configured and is not.
 */
export const authLimiterNotShared = (found: string): AuthError =>
  new AuthError({
    code: 'X_AUTH_LIMITER_NOT_SHARED',
    cause: `rateLimit.scope is 'shared' but the limiter in use is ${found}, so every replica would grant the full maxAttempts on its own`,
    fix: "defineAuth({ adapter, limiter })   // a limiter whose scope is 'shared' — or set rateLimit.scope: 'process' in defineAuth to accept per-replica lockouts",
    meta: { scope: found },
  });

/**
 * At `defineAuth`, never at a login. `Auth.rateLimit` is what an operator reads as "what this
 * deployment enforces", and an injected limiter counting to its own numbers makes that field a
 * claim nothing backs — five attempts declared, fifty granted, and every surface reporting five.
 * The policy is the app's single statement of the limits; this is what keeps it true.
 */
export const authLimiterPolicyMismatch = (
  field: string,
  declared: number,
  enforced: number,
): AuthError =>
  new AuthError({
    code: 'X_AUTH_LIMITER_POLICY_MISMATCH',
    cause: `defineAuth declares rateLimit.${field} = ${declared} but the limiter passed to it enforces ${enforced}; if ${enforced} is the number this deployment means to enforce, then the declaration is the half that is wrong`,
    fix: `{ ${field}: ${declared} }   // in the policy the limiter is constructed with — defineAuth({ rateLimit, limiter }) compares the two, and the declaration is what Auth.rateLimit reports`,
    meta: { field, declared, enforced },
  });
