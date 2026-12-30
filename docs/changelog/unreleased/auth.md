### Highlights

- **Your app can now require an authenticator, and auth holds people to it.** Say who with
  `defineAuth({ mfa: { requiredFor: (user) => … } })`: everybody, whoever holds a role, whoever's
  organisation switched it on. They sign in, can do nothing until they add one, and
  `owesMfaEnrolment(actor)` tells your pages to send them to the page that does.

### Added

- `@ultimat3/auth`: `defineAuth({ mfa: { requiredFor } })` and `owesMfaEnrolment(actor)`. Somebody the rule
  names who has no authenticator is signed in with no role, permission or scope, whichever way they came
  in, and can add no passkey, API key or OAuth grant until they have one. The rule is asked again on each
  request; an open live socket hears of a switch within five minutes. Read what it does not cover before
  you rely on it
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#requiring-an-authenticator-what-it-protects-and-what-it-does-not)).
- `@ultimat3/auth`: `confirmTotpEnrolment(auth, { actor, secret, code })` adds an authenticator in one call.
  It checks the first code, stores the secret with new recovery codes, keeps the session that showed the
  code and ends every other session of the account. To replace an authenticator it also asks for
  `currentCode`, a code of the one in use, or a recovery code where the phone is lost. Of two people adding
  one at the same moment the first counts, and the other is told
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#mfa-verification-api-keys-workloads)).
- `@ultimat3/auth`: `AuthAdapter` gains an optional member, `replaceSecondFactor`, which both built-ins have.
  An adapter of your own without it works, and the `web` role says at boot what stays open
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#mfa-verification-api-keys-workloads)).
- `@ultimat3/policy`: `signedIn()`, the policy for what any person may do once they are signed in, with no
  permission asked for. Strangers, API keys and workers are refused
  ([Policies](https://github.com/developerz-ai/ultimate/wiki/Policies-And-Authz#signedin)).
- `@ultimat3/auth`: `samlIdentityProvider({ honourSessionEnd: true })` ends a session when the company's
  identity provider says its own ends, with a second factor on the way or not. Off by default: without it
  the person stays signed in for `session.absoluteTtlMs`, as before
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#sso-oidc-and-saml-behind-one-identityprovider-port)).
- `@ultimat3/db`: `beforeAnswer(settle)` runs `settle` once the open transaction has committed, and
  `withTransaction` waits for it before it answers. For a read that must be older than whatever the caller
  does next; `tx.onCommit` still waits for nothing.
- Wiki: how to answer "I forgot my password" without telling a stranger who has an account, or letting them
  fill somebody's inbox
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#asking-for-a-reset-without-saying-who-has-an-account)).

### Fixed

- `@ultimat3/auth`: `listOrgApiKeys` works with an auth adapter of your own that has no `listApiKeysByOrg`. It
  answered `X_NOT_IMPLEMENTED`; it now pages through `listApiKeys`, which every adapter has.
- `@ultimat3/auth`: the hourly clean-up of old sign-in and reset links no longer reads the whole
  `x_verifications` table. The migrate step adds the index it uses, and requests that write a link wait while
  it is built, about 0.2 s at 300,000 rows.

- `@ultimat3/auth`: on a busy server, somebody who signed in with their new password right after a reset
  made inside `withTransaction` could be signed out again a moment later. `withTransaction` now answers once
  the old sessions have been read, one query later than before and never more than two seconds
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#what-a-password-reset-ends-and-what-it-leaves)).

### Security

- `@ultimat3/auth`: a sign-in that was under way while somebody added an authenticator stayed signed in
  without ever showing a code. It is now asked for the code, whichever way it came in: password, mailed
  link, provider or passkey. So is one that showed a code of an authenticator replaced meanwhile, and one
  under way while the account is disabled is refused. A link, provider or passkey sign-in reads the
  account once more for it. If your page adds the authenticator with `saveTotpSecret`, sessions opened
  before it still stand: move the page to `confirmTotpEnrolment`, which ends them
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#requiring-an-authenticator-what-it-protects-and-what-it-does-not)).
- `@ultimat3/policy`: a `scoped()` policy that compares a column to something the caller does not have
  (`value: actor?.orgId` for somebody in no organisation) now shows no row, on every read, with `eq`, `in`,
  `gt`, `gte`, `lt` and `lte`. Before, `eq` showed every row whose column was empty on a live screen and in a
  list held in memory, and `in: [undefined]` showed them on every read. To ask for those rows, write
  `op: 'is-null'`. `neq` keeps the rows it shows today, every row that has a value, and logs
  `policy.scope_no_value` once with the edit: the next major shows none
  ([Policies](https://github.com/developerz-ai/ultimate/wiki/Policies-And-Authz#scope--a-policys-database-filter)).
