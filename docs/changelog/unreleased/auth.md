### Highlights

- **Your app can now require an authenticator, and auth holds people to it.** Say who with
  `defineAuth({ mfa: { requiredFor: (user) => … } })`: everybody, whoever holds a role, whoever's
  organisation switched it on. They sign in, can do nothing until they add one, and
  `owesMfaEnrolment(actor)` tells your pages to send them to the page that does.

### Added

- `@ultimat3/auth`: `defineAuth({ mfa: { requiredFor } })` and `owesMfaEnrolment(actor)`. Somebody the rule
  names who has no authenticator is signed in with no role, permission or scope, whichever way they came
  in, and can add no passkey, API key or OAuth grant until they have one. The rule is asked again on each
  request; an open live socket hears of a switch within five and a half minutes. Read what it does not cover before
  you rely on it
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#requiring-an-authenticator-what-it-protects-and-what-it-does-not)).
- `@ultimat3/auth`: `confirmTotpEnrolment(auth, { actor, secret, code })` adds an authenticator in one call.
  It checks the first code, stores the secret with new recovery codes, keeps the session that showed the
  code and ends every other session of the account. To replace an authenticator it also asks for
  `currentCode`, a code of the one in use, or a recovery code where the phone is lost. The first one of an
  account takes a sign-in within the last 15 minutes, or the password as `currentPassword`: a lifted cookie
  alone cannot add a phone. Your page handles `X_MFA_REQUIRED`, whose `meta.field` names the field to show, or is
  `null` for somebody who has to sign in again. Of two people adding one at the same moment the first counts, and the other is told
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#mfa-verification-api-keys-workloads)).
- `@ultimat3/auth`: `AuthAdapter` gains an optional member, `replaceSecondFactor`, which both built-ins have.
  It writes the authenticator and ends the sessions opened without it in one step. An adapter of your own
  without it works as before, but `confirmTotpEnrolment` refuses it with `X_CONFIG_INVALID`, and so does
  `saveTotpSecret` for somebody `mfa.requiredFor` names who has no authenticator yet; the `web` role says so
  at boot
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#mfa-verification-api-keys-workloads)).
- `@ultimat3/auth`: `x_users` gains `session_epoch` and `x_sessions` gains `user_epoch`. The migrate step adds them,
  no table is rewritten, and servers of the release before run beside them: a session one of those stores is over once the account's
  password, authenticator or disabled state has changed on a new one. SQL of your own that inserts into
  `x_sessions` sets `user_epoch` too.
- `@ultimat3/policy`: `signedIn()`, the policy for what any person may do once they are signed in, with no
  permission asked for. Strangers, API keys and workers are refused
  ([Policies](https://github.com/developerz-ai/ultimate/wiki/Policies-And-Authz#signedin)).
- `@ultimat3/auth`: `samlIdentityProvider({ honourSessionEnd: true })` ends a session when the company's
  identity provider says its own ends, with a second factor on the way or not. Off by default: without it
  the person stays signed in for `session.absoluteTtlMs`, as before
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#sso-oidc-and-saml-behind-one-identityprovider-port)).
- Wiki: how to answer "I forgot my password" without telling a stranger who has an account, or letting them
  fill somebody's inbox
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#asking-for-a-reset-without-saying-who-has-an-account)).

### Fixed

- `@ultimat3/auth`: the hourly clean-up of old sign-in and reset links no longer reads the whole
  `x_verifications` table. The migrate step adds the index it uses, and requests that write a link wait while
  it is built, about 0.2 s at 300,000 rows.

- `@ultimat3/auth`: on a busy server, somebody who signed in with their new password right after a reset
  made inside `withTransaction` could be signed out again a moment later. With `postgresAuthAdapter()` only
  sessions from before the reset end now
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#what-a-password-reset-ends-and-what-it-leaves)).

### Security

- `@ultimat3/auth`: a sign-in that was under way while somebody added an authenticator stayed signed in
  without ever showing a code. It is now asked for the code, whichever way it came in: password, mailed
  link, provider or passkey. So is one that showed a code of an authenticator replaced meanwhile, and one
  under way while the account is disabled is refused. A link, provider or passkey sign-in reads the
  account once more for it. If your page adds the authenticator with `saveTotpSecret`, sessions opened
  before it still stand, but for somebody `mfa.requiredFor` names who had none: move the page to
  `confirmTotpEnrolment`, which ends them for everybody
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#requiring-an-authenticator-what-it-protects-and-what-it-does-not)).
- `@ultimat3/policy`: a `scoped()` policy that compares a column to something the caller does not have
  (`value: actor?.orgId` for somebody in no organisation) now shows no row, on every read, with `eq`, `in`,
  `gt`, `gte`, `lt` and `lte`. Before, `eq` showed every row whose column was empty on a live screen and in a
  list held in memory, and `in: [undefined]` showed them on every read. To ask for those rows, write
  `op: 'is-null'`. `neq` keeps the rows it shows today, every row that has a value, and logs
  `policy.scope_no_value` once with the edit: the next major shows none
  ([Policies](https://github.com/developerz-ai/ultimate/wiki/Policies-And-Authz#scope--a-policys-database-filter)).
- `@ultimat3/auth`: a password change or a disable, by a process that died right after it was stored, left
  sessions from before it signed in, or signed in again once the account was enabled. They now end in the same
  write, one opened in that very moment too. A sign-in inside a transaction of yours that is still open when the
  password changes, to the same one too, has to be made again. An auth adapter of your own keeps the two steps it had
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#what-a-password-reset-ends-and-what-it-leaves)).
- `@ultimat3/entity`, `@ultimat3/policy`: a condition and an `or` written in one node, `{ column, op, value,
  or: [ … ] }`, lost one of the two without a word, and a `query()` could answer another organisation's rows. Such
  a node is refused now, in `andWhereNode()` with `X_ENTITY_PREDICATE_NODE_INVALID` and in a `scoped()` policy with
  `X_POLICY_PREDICATE_NON_ANSWER`. Write `{ and: [{ column, op, value }, { or: [ … ] }] }`
  ([Upgrading](https://github.com/developerz-ai/ultimate/wiki/Upgrading#3350-not-breaking-but-you-will-see-it)).
- `@ultimat3/policy`: a scope that compares a JSON column to an object with a missing value in it,
  `{ org: actor?.orgId }`, asked for `{}` and showed the rows that hold that. It shows no row now
  ([Policies](https://github.com/developerz-ai/ultimate/wiki/Policies-And-Authz#scope--a-policys-database-filter)).
- Wiki: the recipe for closing and reopening an account somebody else got into is gone, because its order let them
  stay. The page says what the framework gives, `disableUser` first and what to end while the account is closed,
  and that proving whose it is belongs to your app
  ([Auth](https://github.com/developerz-ai/ultimate/wiki/Auth#giving-an-account-back)).
