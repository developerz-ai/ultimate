# Auth

**The output of authentication is an `Actor`.** Nothing downstream authorizes on a session row, a
user row or an api key: HTTP, actions, jobs and MCP all read `ctx.actor` and hand it to the one
policy system ([Policies and authz](Policies-And-Authz)). Package `@ultimat3/auth` (tier 2) — the
full reference is
[`packages/auth/README.md`](https://github.com/developerz-ai/ultimate/blob/main/packages/auth/README.md);
the walk-through is [Tutorial 3](Tutorial-03-Auth-And-Admin).

```ts
import { defineAuth, login, oauthLogin, postgresAuthAdapter } from '@ultimat3/auth';

declare const email: string;
declare const password: string;
declare const ip: string;

export const auth = defineAuth({
  adapter: postgresAuthAdapter(),            // or memoryAuthAdapter()
  session: { absoluteTtlMs: 30 * 864e5, idleTtlMs: 7 * 864e5 },
  password: { minLength: 12 },
  mfa: { issuer: 'Acme' },
  providers: ['github', 'google'],         // required to serve any OAuth route — the default is []
});

const { actor, token, cookie } = await login(auth, { email, password, ip });
const { start, callback } = oauthLogin(auth);   // /auth/sso/:provider and its callback
```

The tables (`x_users`, `x_sessions`, `x_accounts`, `x_verifications`, `x_api_keys`, and the
passkeys' `x_passkeys`, `x_passkey_challenges`, `x_passkey_evidence`) are created by every boot; an
app writes no migration for them. A column or an index a release adds arrives the same way, in the
migrate step (`ROLE=migrate`, `x db migrate`), and `x upgrade` writes it into a committed schema
dump. On a table of 8 MB or more an index is built `concurrently`, so writes go on; on a smaller one they
wait some milliseconds (`As of 2026-12`). A concurrent build that was cut off leaves an INVALID index: the
next migrate step drops it, builds it again and logs `ultimate framework index rebuilt`, as it does for an
index somebody dropped or renamed.

**Signing in by handle** (`As of 2026-10`): an app whose users are `@ada` names the lookup once —
`defineAuth({ adapter, handles: async (handle) => (await db.users.where({ handle }).one())?.id ?? null })`
— and calls `login(auth, { handle, password })`. The handle arrives trimmed and lowercased
(`normaliseHandle`), its failures count against a bucket of its own, and an unknown handle is the
same `X_UNAUTHENTICATED` after the same hash as a wrong password. The app's `users` row and the auth
user share one id: `register(auth, { id, email, password })` creates the auth user under it. A handle
login on an app that declared no `handles` is `X_CONFIG_INVALID`. The deployed demo
(`dummy/social-media-clone/apps/web/app/auth/`) signs in this way.

**Many users by id** (`As of 2026-11`): `findUsersByIds(auth.adapter, ids)` reads the people a page
found elsewhere — a membership list, an audit trail — in one statement on `postgresAuthAdapter`.
The answer follows each id's first appearance in `ids`; an unknown id is absent, a repeated one
answered once, `[]` reads nothing. More than `MAX_USERS_BY_IDS` (1000) ids, repeats counted, is
`X_AUTH_USER_IDS_TOO_MANY` before any read. The adapter member is optional: an adapter of your own
without it is read one `findUserById` per distinct id, the same answer.

## Sessions

| Property | How |
|---|---|
| opaque tokens | only `sha256(secret)` reaches the database |
| two expiries, independent | absolute and idle; activity never moves the absolute ceiling (`X_SESSION_EXPIRED` names which) |
| not a write per request | `lastSeenAt` moves at most once per `idleSlideMs` (default `idleTtlMs / 20`); a changed IP or user agent is written at once |
| revocation is immediate | the user row is re-read on every request, so a revoked role takes effect on the next one |
| one statement per request | `authenticate` reads the session and its user in one join on `postgresAuthAdapter` (was two; `As of 2026-11`, `authenticate-statements.test.ts`), through the adapter's optional `getSessionWithUser(id)` → `{ session, user \| null } \| null`. An adapter without it gets `getSession` then `findUserById`, the same answer; `authAdapterConformance` holds one that has it to exactly that answer. A slid idle window adds its one write |
| the cookie | `__Host-x_session`, `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, `Max-Age` |
| behind a read replica | who somebody is and what they may do is read on the primary (`As of 2026-12`): sign-in, sessions, second factors, passkeys, API keys and the OAuth server, wherever they are asked. So a reset or a revocation counts at once, however far behind the replica is. `findUsersByIds`, the names on a page, is the one read left to the replica |
| brute force | per-IP, per-account and per-org buckets (`X_ACCOUNT_LOCKED`); a login none of them refuses fails as one indistinguishable `X_UNAUTHENTICATED`, whatever was wrong with it. `rateLimit: { scope: 'shared' }` makes the count one for the fleet, timed by the database's clock and no pod's (`As of 2026-12`): one an hour ahead locked an account for 75 minutes instead of 15. The org bucket (`orgMaxAttempts`, default 100 per window) can be exhausted by someone who knows about 20 of an org's addresses, locking its password sign-in; while it is locked, `X_ACCOUNT_LOCKED` in place of `X_UNAUTHENTICATED` also tells them which other addresses are its members — kept by decision ([`SECURITY.md`](https://github.com/developerz-ai/ultimate/blob/main/SECURITY.md#known-gaps)) |

**Signing out** is `logout(auth, token)` for the row plus `signOutHeaders()` on the response: it
expires the session cookie and sends `Clear-Site-Data: "cache", "storage"`
(`SIGN_OUT_CLEAR_SITE_DATA`), so the browser drops the previous principal's IndexedDB, storage,
service worker and cached pages. Revocation at scale is `revokeUserSessions`, `revokeOrgSessions`,
`revokeSessionsCreatedBefore` (after rotating a secret) and `disableUser`, which also revokes the
user's live API keys. Each also ends a session that an open transaction was rotating meanwhile
(`As of 2026-12`), and a session is dated by the database's clock, so `revokeSessionsCreatedBefore` reaches
one opened on a server whose own clock runs ahead. Take the instant from the database as well
(`select now()`): `new Date()` on a machine that is behind leaves the newest sessions, an attacker's among
them. A `passwordHash` change through `updatePrivileges` ends every other session of that user — all of
them when no session of theirs is passed, as in a reset.

### What a password reset ends, and what it leaves

**A reset ends what the password opened** (`As of 2026-12`). Everything else is a credential of its own:
whoever added one keeps it until you end it.

| | After `updatePrivileges(auth, userId, { passwordHash })` |
|---|---|
| sessions, whichever way they were opened | ended, one stored at that very moment or in a transaction of yours still open too. A sign-in by passkey, link or provider that had stored none yet stands, as its own credential does |
| a sign-in with the old password that was still running | refused, and it stores nothing: neither a session nor its hash. One with the same password as before the change goes on, where it had stored no session yet |
| a second-factor step already open | ended, whichever way it was opened: the person signs in again. Rarely with no reset too, when another sign-in stored a stronger hash of the same password in between |
| the second factor itself, and its recovery codes | kept, and asked for at the next sign-in |
| passkeys | kept: `auth.adapter.deletePasskey(userId, id)` ends one |
| API keys the person owns | kept: `revokeApiKey(auth.adapter, id)` ends one |
| grants to OAuth clients (an MCP client, a partner) | kept: `oauth.revoke({ subject: userId })` on your [authorization server](#authorization-server) ends them all |
| linked providers, Google or an SSO issuer | kept, and there is no function: `delete from x_accounts where user_id = '<id>'` |

For an account somebody else got into, a reset is not enough: [close it first](#giving-an-account-back), then end
every one of these.

**The new password and the end of the sessions before it are one write** (`As of 2026-12`): in a transaction of
yours or in none, at any isolation level. A process that dies there leaves the old password with its sessions, or
the new one with none but the session it was changed in, where you passed that one. Nobody waits for anybody: the
account counts such changes, a session carries the count it was stored at, and one from before the last change
opens nothing. So whoever you tell that the reset is done signs
in with the new password and stays signed in, on any of your servers. `disableUser` is the same write, so
`enableUser` brings no session back. Three things are left:

- Servers of a release before 33.5 neither count nor ask. A session one of them stores has no count, which new
  servers read as 0: while both run, somebody whose password changed on a new server and who then signs in on an old
  one signs in once more. An old server itself lets in what it always did.
- An `AuthAdapter` of your own, one that wraps ours included, writes the password, then ends the sessions, as before
  33.5 ([which ones](https://github.com/developerz-ai/ultimate/blob/main/packages/auth/README.md#adapter-seam)). A
  process that dies in between leaves them, and so does a transaction your code opened by hand (`BEGIN`, another
  library's), for a sign-in it overlaps. `revokeUserSessions(auth, userId, reason)` ends them. When the database
  does not answer, the look after the commit is tried four times and then logged as
  `auth.session.check_after_commit_failed`, with that call as its `fix`.
- One without `replacePasswordHash` can store the old password again when a sign-in with it upgrades an older hash
  during the reset. The `web` role says so at boot, once.

### Giving an account back

**The framework closes the account. Whose it is, your app decides** (`As of 2026-12`). No call here proves who
somebody is: a mailed link says who reads that inbox today, and whoever got in may have changed the address first.

| What you have | What it does, and does not |
|---|---|
| `disableUser(auth, id, reason)` | first of all: ends every session and revokes the person's API keys. Nobody signs in to the account until it is enabled. Grants to OAuth clients go on: `oauth.revoke({ subject: id })` |
| the calls in [the table above](#what-a-password-reset-ends-and-what-it-leaves) | end each credential a reset keeps, while the account is closed. A request already under way as you closed it may still store a passkey, a key or a provider link after that: look again before you open it |
| `auth.adapter.updateUser(id, { passwordHash: null, mfaSecret: null, recoveryCodeHashes: [] })` | takes the password and the authenticator off. Once it is open the person sets a password by reset |
| `enableUser(auth, id)` | opens it, and brings back no session and no key. It does not ask who disabled the account, nor why: an admin who closes it while you wait for proof is overruled by it. Keep the `user.disabledAt` your own `disableUser` answered, and open the account only while its row still has that one |

### Asking for a reset, without saying who has an account

**The request looks nobody up.** It counts the address, hands it to a job and answers one thing, whoever
asked. A lookup in the request answers sooner for an address nobody has, and a mail sent there says so
louder. Uncounted, one form is a way to fill a stranger's inbox.

```ts
import { type Auth, type MailSender, normaliseEmail, passwordReset } from '@ultimat3/auth';
import { isUltimateError } from '@ultimat3/core';

/** Behind the public form. `later` is your job's enqueue; the answer is the same in every case. */
export async function askForReset(
  auth: Auth,
  typed: string,
  later: (email: string) => Promise<unknown>,
): Promise<void> {
  const email = normaliseEmail(typed);
  try {
    await auth.limiter.reserve(`reset:${email}`); // per address, before anything knows it exists
  } catch (error) {
    if (!isUltimateError(error) || error.code !== 'X_ACCOUNT_LOCKED') throw error;
    return; // asked often enough: the last link that was mailed still works
  }
  await later(email);
}

/** The job. A new link ends the one before it, so only the newest mail works. */
export async function mailReset(
  auth: Auth,
  mail: MailSender,
  email: string,
  link: (token: string) => string, // your app's own reset page
): Promise<void> {
  const user = await auth.adapter.findUserByEmail(email);
  if (user === null || user.disabledAt !== null) return;
  const runtime = { store: auth.adapter, clock: auth.clock, mail };
  await passwordReset.issue(runtime, { identifier: user.email, locale: 'en', link });
}
```

The count is `rateLimit`'s own (5 in 15 minutes by default), under a key no sign-in reads, so it locks
nobody out. The same shape fits a sign-in link and a confirmation mailed again.

**What a sign-in owns ends with it**, `As of 2026-12`. A cookie sign-in's actor carries
`sessionId` (auth sets it on no api key's, agent's or service's actor; a constructor keeps one a
caller passes). `onSessionEvent(listener)` hears every session this package ends or re-ids, BEFORE
the delete — a throw on an end event fails the revocation and leaves the session, so a retry ends
both — and answers its release. With `postgresAuthAdapter()` and `memoryAuthAdapter()` a password change, a
disable and an added authenticator end the sessions in their own write and say so right after it: a throw fails the
first two, whose sessions are over all the same, and calling again tells the listener again. A session stored in
that very moment is announced after the commit, as `ended`. In a transaction of yours all of these, and a
rotation, are said once it has committed (`As of 2027-01`), in the order they were written, and a rollback says
nothing: a listener that throws there cannot fail the call, and is told again instead. That holds for a wrapper of
`postgresAuthAdapter()` too; an adapter that writes by itself is told of at once. `revokeSession` and the other
revocations still tell before they delete, inside a transaction as well.
A rotation announces once the new session stands and the old id is deleted (`As of 2027-01`; through 33.5 it was
ahead of the delete), and of two at once only the one that stands does. One person's events are told one after the
other within one process. Across servers, and for a revocation made inside a transaction, nothing orders them.
**A listener that does not answer ends no session late by more than five seconds**, the wait for the events before it
included: then the session ends without it, as if it had answered, and
`auth.session.listener_slow` is in the log with the event and the listener's place in the order. Every other listener
is still told. A call that ends many sessions, one after the other, waits for a slow one once, and again only when it
has answered everything it was told. What it is still doing goes on, and may end after the person's next event was told. If it fails then, no call
fails with it: it is told again, up to six times within half a minute, and only where it still fails is
`auth.session.listener_failed` in the log (a `rotated` one is not told again: its orphans go at the next sign-out).
One that has not answered after a minute counts as failed and is told again the same way, a minute for each, until one
telling is answered (`As of 2027-01`): write a listener so that it may run twice at once. A server that is stopped
waits for all of this as it does for a request, within its `drain` budget.
Alert on both lines: what it was to clean up may be left where it goes on failing, or the process is killed
meanwhile, and `revokeUserSessions(auth, userId, reason)` tells it once more. Before the five seconds are over, a throw does what is
said above.

**Told after the end, or told again, ask who stands** (`As of 2027-01`). A listener's second argument,
`listSessionIds`, reads the ids of the person's sessions that stand now. An `ended` comes with it where the caller has
the store, the one that ends among them until it is deleted. An `ended-for-user` or `ended-for-org` comes with it only
once those sessions are over: after a password change, a disable or an added authenticator, and whenever it is told
again. Whoever it names then signed in since, so leave what hangs off those sessions. Without it, all of that person's
but `keepSessionId` is over. A listener that ignores it takes what a new sign-in registered in that moment.

A throwing `rotated` cleanup listener is reported through
the core log sink without session ids or credentials, and the rotation still succeeds, returning the replacement.
Every listener still runs. `@ultimat3/pwa` reconciles any orphaned push
subscriptions on sign-out using the user's remaining session ids. The set is process-wide. Events: `ended`
`{ userId, sessionId }` (`logout`, `revokeSession`, an expired or disabled session met at
`authenticate`), `ended-for-user` `{ userId, keepSessionId }` (`revokeOtherSessions`,
`revokeUserSessions`, `disableUser`, a password change, an authenticator added, a member removed; `null` keeps none),
`rotated` `{ userId, from, to }` (`rotateSession`), `ended-for-org` `{ orgId, userIds }`
(`revokeOrgSessions`, every member read just before the delete; a member who joined meanwhile is
named after it in an `ended-for-user`) and `ended-before` `{ before }`
(`revokeSessionsCreatedBefore`, a copy of the cutoff, announced after an `ended` for each session
the delete takes when the adapter has the optional `listSessionsCreatedBefore` — both built-ins do,
and a session rotated during the sweep is announced too). `@ultimat3/pwa` registers one so a push device ends with its sign-in
([PWA](PWA-And-Offline#push)); an app registers its own for a per-sign-in row of its own.

## Generate a sign-in page with an email and a password (login)

One command, `As of 2026-11`: `x g sign-in --password` (a native form over
`login()`, its second leg over `completeMfa()`) or `x g sign-in --oidc <provider>` (an OpenID Connect
issuer, discovered on the first sign-in). Both write the sign-in page, the `destroySession` action,
`auth.signInPath`, and a boot guard: outside `development` and `test` a `web` or `sync` role with
its sign-in keys unset refuses to start (`X_AUTH_SIGN_IN_UNCONFIGURED`). `--password` also writes
`createSession` / `confirmSession` and the second-factor page; `--oidc` writes the start and
callback routes, passes `mfaPath` and writes the second-factor page and its `confirmSession` action, so an MFA-enrolled user finishes SSO (`As of 2026-11-19`; an app generated before adds `mfaPath` by hand — [Upgrading](Upgrading)), and drops `x new`'s development viewer while its files are still `x new`'s own. What each writes:
[CLI reference](CLI-Reference-Project#x-g).

### Create the first user

Neither shape writes a sign-up page, so somebody has to be there before anybody can sign in.

**In development** (`As of 2026-12`) `--password` writes a seed, `sign-in.ts` in `packages/db/seeds/`, and
the run ends by printing what is still missing, in order, with the address and the password to type:

```sh
bunx x db migrate        # nothing to do where every migration is applied
bunx x db seed sign-in   # member@example.com / for development only
bunx x dev               # http://localhost:3000/auth/sign-in
```

An app with no migration file yet runs `bunx x db gen initial` first, and the run says so. The seed skips an
address that has an account, which then keeps the password it has: `1 inserted` in its answer means the
one above is the one to type.

**In production** `x db seed` refuses that seed (`X_SEED_ENVIRONMENT`): its tier is `dev`, and its password
is in your repository. The refusal goes by the environment, never by the database. It holds where
`ULTIMATE_ENV`, or `NODE_ENV` where that is unset, says `production`, for a run that names no tier. It does
not hold in `development`, `test` or `staging`, whatever database the run is pointed at, nor for a run that
asks for the `dev` tier. So never run it on a database real people sign in to: whoever can read the
repository knows that password.

The first person in production is a `reference` seed of your own, which reads both from the environment.
Declare the two keys in `envSchema` (`app.config.ts`) as
`{ type: 'string', required: false, description: '…' }`, run `bunx x env example`, set them for the one
run, then take their values away:

```ts
// packages/db/seeds/first-user.ts — ULTIMATE_ENV=production bunx x db seed first-user
import { defineAuth, postgresAuthAdapter, register } from '@ultimat3/auth';
import { defineSeed } from '@ultimat3/entity';

// In the app: import { env } from '../../../app.config';
declare const env: { readonly FIRST_USER_EMAIL?: string; readonly FIRST_USER_PASSWORD?: string };

export const firstUserSeed = defineSeed(
  'first-user',
  async ({ id, metrics }) => {
    const { FIRST_USER_EMAIL: email, FIRST_USER_PASSWORD: password } = env;
    if (email === undefined || password === undefined) return;
    const auth = defineAuth({ adapter: postgresAuthAdapter() });
    if ((await auth.adapter.findUserByEmail(email)) !== null) {
      metrics.skipped += 1;
      return;
    }
    await register(auth, { email, password, orgId: id('org:first'), roles: ['admin'] });
    metrics.inserted += 1;
  },
  { tier: 'reference' },
);
```

Everyone after that can come by [invite](#member-invites). With `--oidc` there is nobody to create: the
issuer has the accounts, and `toActor` in `oidc.ts` decides what each may do.

## OAuth

`github` and `google` ship; `registerOAuthProvider` adds one. PKCE is mandatory on every
provider — `usesPkce: false` does not typecheck — and the handshake is a signed `__Host-` cookie
bound to its provider. An id token is verified against the provider's JWKS. An identity links to an
**existing** account only when both the provider and that account have verified the address
(`link: 'verified-email'`, the default); `'never'` is the only alternative. Credentials are
`<PROVIDER>_CLIENT_ID` / `<PROVIDER>_CLIENT_SECRET`.

| Rule (`As of 2026-10`) | |
|---|---|
| `redirect_uri` origin | `oauthLogin(auth, { baseUrl })`, else `APP_URL`. With neither the start leg answers `X_ENV_MISSING` — never the request's `Host` |
| a refused leg's body | `code`, `title`, `docs`, one fixed `cause`, `fix: x errors explain <CODE> --json`. The authored cause and fix are the `auth.oauth.refused` log line |
| `discoverOAuthProvider` | refuses a document whose `issuer` is not the one asked for (a trailing slash aside) |
| `emailDomains: ['corp.example']` on `oidcLogin`, `discoverOAuthProvider` or `oidcIdentityProvider` (`As of 2026-12`) | the exact domains this issuer may vouch for; list each subdomain. An address outside them is unverified, whatever the issuer says: it neither links nor creates an account. An empty list or a wildcard is `X_CONFIG_INVALID`. **State it for every issuer one customer or company runs.** Left out, an issuer you registered links to an account of the org its sign-in names (`orgId` from `toActor` or `resolveGrants`) or one it already signs in. An account outside every org, signed in by no other provider, is linked only by an issuer whose sign-in names no org: your own, first-party one (logged `auth.oauth.linked_without_email_domains`). Any other account at the address is `X_UNAUTHENTICATED`, its `fix:` naming the option. An account it makes is its own people's, and [opens to no other proof of the address](#an-account-an-issuer-made). `github` and `google` need none |
| an account whose address was never verified (`As of 2026-12`) | never linked, by any provider, however unused it looks: [what an operator does](#an-account-whose-address-was-never-verified) |
| a sign-in that moves an account out of its org (`As of 2026-12`) | when `resolveGrants` or `toActor` answers another `orgId` than the account has, or `null`, whatever it does not name is cleared: `roles`, `scopes` and the direct `permissions`, which it cannot name. What was held in one org is not held in the next. `null` also revokes the person's API keys that name an org, as `memberInvite.revoke` does. Logged as `auth.oauth.org_change_cleared_grants`. **Name the `roles` whenever you name the `orgId`.** An account in no org that joins its first keeps what it has, and one that stays in its org keeps what the mapping leaves out |
| a first sign-in (`As of 2026-12`) | the user, the verified stamp and the provider account are one write: cut short, it leaves nothing and the next attempt starts over. An `AuthAdapter` of your own stores `CreateUserInput.account` and `emailVerifiedAt` in the write that creates the row |
| a public client (`As of 2026-10-18`) | `tokenEndpointAuth: 'none'` on the provider, `discoverOAuthProvider` or `credentials`: no `<PROVIDER>_CLIENT_SECRET` is read and no `client_secret` is sent; PKCE still is. `'client_secret_basic'` sends the pair in `Authorization: Basic`. Absent: `'client_secret_post'`, unchanged |
| `apple` | not a built-in since 26.0.0 ([#709](https://github.com/developerz-ai/ultimate/issues/709)): Apple POSTs its callback and both callback routes are GET, so it could never complete a sign-in. An app that needs it registers its own with `registerOAuthProvider` |

### An account whose address was never verified

**It is refused (`X_UNAUTHENTICATED`, "never verified it"), and nobody but an identity already linked
to it heals it** (`As of 2026-12`): that sign-in stamps the address its provider vouches for. Before the first sign-in was one write, one cut short could leave such a row and
lock its person out. An account somebody used and signed out of looks the same: sessions and passkeys
are deleted, and no column says they existed. So a person decides, not the sign-in. With a password
on the account, its owner signs in with it and confirms the address. With none, an operator:

1. Lists the candidates. The query cannot tell a cut sign-in from a used account.

   ```sql
   select id, email, org_id, roles, created_at from x_users u
    where email_verified_at is null and password_hash is null and disabled_at is null
      and not exists (select 1 from x_accounts a where a.user_id = u.id);
   ```

2. Looks the id up in the app's own tables, and asks the person at the address whether the account is
   theirs.
3. **Nothing refers to the id:** deletes the row. The next sign-in creates the account afresh. This is
   the only route under `link: 'never'`. API keys have no foreign key, so they go first.

   ```sql
   delete from x_api_keys where user_id = '<id>';
   delete from x_users where id = '<id>';
   ```

4. **The row must stay:** [closes the account](#giving-an-account-back), ends what whoever registered it left there,
   and once the address is proven sets `emailVerifiedAt` and opens it, if nobody else has closed it since. That
   stamp alone would leave a passkey, API key, session, password or linked provider of theirs working. The next
   provider sign-in then links under the rules above.

### An account an issuer made

**An address only an issuer without `emailDomains` for it vouched for is proven to nobody else**
(`As of 2026-12`). A first sign-in through one creates the account unstamped (`emailVerifiedAt` null,
logged `auth.oauth.user_created_without_email_domains`) and records the address on the link
(`x_accounts.unproven_email`).

| Who asks | Answer |
|---|---|
| the people that issuer signs in, under any subject; an issuer you registered that maps them to the same org | signed in, as before |
| anyone else who proves the address: Google, GitHub, another issuer, a mailed sign-in link, `updatePrivileges` with a new password and no session of theirs, an invite accepted with no session | `X_UNAUTHENTICATED`, naming the issuer; the `fix:` names `emailDomains`. Stamping `emailVerifiedAt` yourself does not change it |
| the issuer owns the address's domain | state it (`emailDomains: ['corp.example']`). Each person's next sign-in through it stamps the address, and every other way in opens |

An account an earlier release made is judged the same way when its issuer has no `emailDomains`, the
link is as old as the account (60 seconds), and neither GitHub nor Google signs in to it too. List them,
one id per issuer without `emailDomains`:

```sql
select a.provider, u.id, u.email, u.org_id, u.email_verified_at,
       (select string_agg(distinct o.provider, ', ') from x_accounts o
         where o.user_id = u.id and o.provider <> a.provider) as also_linked
  from x_accounts a join x_users u on u.id = a.user_id
 where a.provider in ('<issuer id>')
   and (a.unproven_email = u.email or (a.unproven_email is null
        and abs(extract(epoch from a.created_at - u.created_at)) <= 60))
 order by a.provider, u.email;
```

Addresses on the issuer's own domains need `emailDomains` and nothing more. For any other address, ask
the person at it, a row with `also_linked` first:

- **Not their account:** delete it, API keys first (step 3 above). The address is free.
- **Theirs, and the issuer must not open it:** state the issuer's `emailDomains` first, the domains
  it does own, or stop wiring it. Without them it links to the reopened account again, as to any
  account of the org it signs people in to. Then [give the account back](#giving-an-account-back), every
  link deleted: the issuer's sessions, passkeys and API keys outlive its own link.

### One OIDC issuer — `oidcLogin`

**`oidcLogin(auth, { issuer, toActor })` is `oauthLogin` over one OpenID Connect issuer, with the
wiring every app wrote built in** (`As of 2026-12`). Not a second flow: the legs, PKCE, the sealed
handshake, the id-token checks and the session are `oauthLogin`'s. `x g sign-in --oidc <provider>`
writes it.

| The framework owns | The app owns |
|---|---|
| discovery on the FIRST request, single-flight; a failure is asked again by the next sign-in, from the third in a row after 1 s, 2 s, 4 s … 30 s — nothing fetched at import | `toActor(claims, context)`: `{ roles, orgId, scopes, externalId }`, or a thrown coded error to refuse |
| registering and enabling the provider — no `defineAuth({ providers })` entry | the issuer and client values: `<ID>_CLIENT_ID` / `<ID>_CLIENT_SECRET` read per request when omitted |
| the key set: cached per TTL, refreshed ONCE on an unknown `kid`, then the token is refused | `successPath`, `mfaPath` |
| `start` (`/auth/sso/<id>`) and `callback` mountable before any of that ran | listing `<ID>_ISSUER` in its boot guard's keys (`assertConfigured()` remains for a hand-written guard) |

```ts
import { type Auth, type OAuthGrants, oidcLogin } from '@ultimat3/auth';

declare const appAuth: () => Auth; // a thunk is asked on the first request

export const oidc = oidcLogin(appAuth, {
  id: 'corp-sso',
  issuer: process.env['CORP_SSO_ISSUER'] ?? '',
  toActor: (claims): OAuthGrants => ({
    roles: Array.isArray(claims['groups']) && claims['groups'].includes('eng') ? ['member'] : [],
  }),
  successPath: '/dashboard',
});
// Mount oidc.start and oidc.callback on runtime.routes.
```

| Refusal | Code |
|---|---|
| `state` not this browser's, a callback used twice, another handshake's `nonce` | `X_OAUTH_STATE_INVALID` (400) |
| id token expired, forged, or signed by a `kid` the refreshed set does not hold | `X_OAUTH_TOKEN_INVALID` (400) |
| discovery unanswered — the next sign-in asks the issuer again; from the third failure in a row it is left alone for 1 s, 2 s, 4 s … 30 s, and every request until then gets this answer | `X_OAUTH_EXCHANGE_FAILED` (502) |
| `issuer` empty, or a `clientId` passed blank — at `assertConfigured()` and each leg, never at import | `X_CONFIG_INVALID` (500) |
| the id registered for another issuer | `X_OAUTH_PROVIDER_DUPLICATE` (502) |

`clientId` with no `clientSecret` is a public client: PKCE is its proof (`tokenEndpointAuth: 'none'`). A
confidential client posts its secret in the body (`client_secret_post`) unless
`tokenEndpointAuth: 'client_secret_basic'` says the issuer wants it in the `Authorization` header.
The `auth` thunk may be
async (an `Auth` built by a lazy import). A fresh clone signs in with no network through
`oidcDevIdp({ origin })` from `@ultimat3/auth/oidc-dev` — an in-process issuer, ES256-signed,
PKCE-bound, development and test only
(`X_CONFIG_INVALID` anywhere else, an unnamed environment included): spread `idp.loginOptions` into
`oidcLogin` and mount `idp.authorize` (`/_dev/idp/authorize`) beside the two legs. The scaffold does
both when no issuer is set, and mounts the authorize leg with the caller
(`leg.handle(request.raw, { ip: request.ctx.ip })`). `oidcDevIdp().authorize` refuses
`X_FORBIDDEN` (403) for a relay header, a non-loopback caller, or a `Host` that is neither loopback
nor the issuer's own origin — the issuer signs in whoever asks, so a DNS-rebound name and
`x dev --host` reached from the LAN are refused. Mounted by hand: pass the caller the same way
(`As of 2026-12`). Full contract:
[`packages/auth/README.md` § OIDC sign-in as wiring](https://github.com/developerz-ai/ultimate/blob/main/packages/auth/README.md#oidc-sign-in-as-wiring--oidclogin).

## SSO: OIDC and SAML behind one `IdentityProvider` port

Rule: every federated sign-in is an `IdentityProvider` (`@ultimat3/auth`), and `signInWithIdentity(auth, identity)` is the one path from it to a session — the same account-link, MFA and grant rules as [OAuth](#oauth). `As of 2026-11-09`.

| Member | Shape |
|---|---|
| `begin({ callbackUrl, clock })` | `{ location, state }` |
| `answers(state, params)` | whether `params` answer THIS browser's state — RelayState for SAML, `state` for OIDC — in constant time, nothing verified beyond it. The routes clear the state cookie only on an answer bound to it, so a junk cross-site form cannot end a sign-in in flight |
| `complete({ state, params, callbackUrl, clock, replay })` | `{ profile, expiresAt, claims }` |
| adapters | `samlIdentityProvider(config)`, `oidcIdentityProvider({ provider })` |
| your own | `behavesLike(identityProviderConformance, () => harness)` from `@ultimat3/testing/conformance` |

`identityProviderRoutes(auth, { providers })` mounts both kinds:

| Route | Method | Purpose |
|---|---|---|
| `/auth/sso/:provider` | GET | `begin`, seal the state in `__Host-x_sso_<id>`, 302 to the IdP |
| `/auth/sso/:provider/callback` | POST | the SAML ACS — register this URL at the IdP. The state cookie is `SameSite=None`: the IdP posts cross-site |
| `/auth/sso/:provider/callback` | GET | the OIDC `redirect_uri` |

```ts
import type { Auth } from '@ultimat3/auth';
import {
  identityProviderRoutes,
  oidcIdentityProvider,
  parseSamlMetadata,
  samlIdentityProvider,
} from '@ultimat3/auth';

declare const auth: Auth;
declare const corpMetadataXml: string; // the IdP's metadata document, read at boot

export const sso = identityProviderRoutes(auth, {
  providers: [
    samlIdentityProvider({
      id: 'corp',
      idp: parseSamlMetadata(corpMetadataXml),
      spEntityId: 'https://app.example/saml/metadata',
      trustEmail: true,
      emailDomains: ['corp.example'], // the exact domains this IdP owns
    }),
    oidcIdentityProvider({ provider: 'github' }),
  ],
  successPath: '/app',
  mfaPath: '/sign-in/mfa', // where a user with TOTP enrolled finishes; omitted, their callback is 401
});
```

A user with a second factor is sent to `mfaPath` (303) with the sealed challenge in the
`__Host-x_mfa` cookie; that page finishes with
`completeMfa(auth, readMfaChallenge(request) ?? '', code)`. `oauthLogin(auth, { mfaPath })` is the
same option. The write half is exported too — `mfaChallengeOf`, `mfaChallengeCookie`,
`MFA_CHALLENGE_COOKIE` — so a password sign-in holds its challenge in the same cookie
(`x g sign-in --password` does, `As of 2026-11-19`).

`defineAuth({ providers })` lists both ids; an unknown or not-enabled id is `X_IDENTITY_PROVIDER_UNKNOWN` (404).

**OIDC replay.** `oidcIdentityProvider` claims the handshake's `state` once in the shared replay store before it spends the code, keyed on when the handshake was issued: a callback lifted from a browser is `X_OAUTH_STATE_INVALID` even inside the cookie's lifetime, and so is any answer more than 10 minutes after `begin` (`DEFAULT_HANDSHAKE_TTL_MS`).

Mount each leg with its `meta` verbatim — `{ method: leg.method, path: leg.path, handler: (request) => leg.handle(request.raw), meta: leg.meta }`. The ACS (POST) declares `csrf: 'cookieless'` and `authenticate: () => null`: the IdP answers with an auto-submitted cross-site form, which the csrf stage refuses on any other route (`403 X_CSRF_BLOCKED`). CSRF is held there by the protocol instead — the answer must carry this browser's RelayState, checked against the HMAC-sealed state cookie, and its assertion must answer this request's ID.

**SAML scope.** SP-initiated only: an AuthnRequest over HTTP-Redirect with RelayState, the response over HTTP-POST. Signed assertions are required; encrypted assertions, SHA-1 and RSA under 2,048 bits are refused; `trustEmail` is required, because SAML has no `email_verified`, and `trustEmail: true` requires `emailDomains` — an IdP's admin can assert any address, so only an address in a listed domain (exact; list each subdomain) is verified, and one outside it can neither link to an existing account nor create one (`trustEmail: true` with no domains is a type error and `X_CONFIG_INVALID` at construction); clock skew is ±60 s (`skewMs`). **Limit:** the end an IdP sets for its session (`SessionNotOnOrAfter`) does not end yours (`As of 2026-12`): the person stays signed in for `session.absoluteTtlMs`, 30 days by default, disabled at the IdP or not. It reaches your grant seam as `identity.expiresAt`. **`samlIdentityProvider({ honourSessionEnd: true })` makes it end yours** (`As of 2026-12`, default off): the session stops at that instant when it is sooner than `absoluteTtlMs`, second factor or not, and the person signs in again; an assertion whose instant is already past is refused (`expired`), and one that names none changes nothing. Many IdPs send 8 to 24 hours, so expect a sign-in a day. To hold everybody to a bound, set `session: { absoluteTtlMs }`; to end one person's sessions, call `revokeUserSessions` or `disableUser` when you learn they left. `parseSamlMetadata(xml)` → `{ entityId, ssoUrl, certificates }`, refused as `X_SAML_METADATA_INVALID` with no HTTP-Redirect SSO, no signing certificate, or an RSA key under 2,048 bits. Verification is in-package, no dependency ([build vs wrap](https://github.com/developerz-ai/ultimate/blob/main/docs/idea/18-build-vs-wrap.md)). Every refusal is `X_SAML_RESPONSE_INVALID` with `meta.check`:

| Check | `meta.check` |
|---|---|
| a DOCTYPE, an entity, a processing instruction, over 512 KiB, more than 64 namespace declarations, one attribute twice | `xml` |
| more than one Assertion, one not a direct child, a `ds:Object` in a Signature | `structure` |
| one ID on two elements | `id-duplicate` |
| an EncryptedAssertion or EncryptedID | `encrypted` |
| the assertion unsigned (a signed response alone is refused) | `signature-missing` |
| not RSA-SHA256 / SHA-256 / exc-c14n + enveloped | `algorithm` |
| the Reference URI is not the assertion's own ID | `reference` |
| no metadata certificate verifies (KeyInfo is never read) | `signature` |
| content altered | `digest` |
| Status is not Success | `status` |
| Issuer is not the metadata's entityID | `issuer` |
| Destination / Recipient is not the ACS URL | `destination` / `recipient` |
| InResponseTo is not our AuthnRequest's ID | `in-response-to` |
| Audience is not `spEntityId` | `audience` |
| NotBefore / NotOnOrAfter; with `honourSessionEnd`, SessionNotOnOrAfter | `not-before` / `expired` |
| a transient or empty NameID | `subject` |
| RelayState is not the browser's | `relay-state` |
| an assertion already consumed (`auth.totpReplay`, shared) | `replay` |

## Passkeys

**WebAuthn, verified by hand on WebCrypto — no dependency** (`As of 2026-11`). Two uses, one
declaration: `defineAuth({ passkeys: { rpId, origins } })`. ES256 and RS256; CBOR, COSE and DER are
parsed in this package, every malformed byte a refusal.

```ts
import { canonicalJson } from '@ultimat3/core';
import {
  defineAuth,
  memoryAuthAdapter,
  passkeyLogin,
  passkeyStepUp,
  sha256Hex,
  verifyPasskeyEvidence,
} from '@ultimat3/auth';

const auth = defineAuth({
  adapter: memoryAuthAdapter(),
  passkeys: { rpId: 'example.com', origins: ['https://example.com'] },
});

// Sign-in: register onto a signed-in account, then usernameless sign-in to the same session login() mints.
const { registerOptions, register, loginOptions, login } = passkeyLogin(auth);

// Step-up: the proof is bound to bytes the SERVER derives from the input, and stored as evidence.
const stepUp = passkeyStepUp<{ readonly to: string; readonly minor: number }>(auth, {
  ttlMs: 60_000,
  digest: ({ input }) => sha256Hex(canonicalJson(input)),
});

declare const userId: string;
declare const response: unknown;
const evidence = await stepUp.verify({ userId, input: { to: 'acct-7', minor: 12_500 }, response });
// Later, in another process, with the row alone:
const approved = await verifyPasskeyEvidence(evidence, { rpId: 'example.com', origins: ['https://example.com'] });
```

| Rule | |
|---|---|
| tier | functions over `Auth`, wrapped by the app's own actions (tier 2 constructs no `action`) — like `login` and `completeMfa` |
| browser | `@ultimat3/auth/client`: `newPasskey(options)` / `getPasskey(options)` answer `{ status: 'ok', response }`, `'cancelled'`, `'unsupported'` or `'failed'` — never a throw. Its graph is two files, ~2.3 kB minified (`client-bundle.test.ts`); an island never loads the server barrel |
| checked, every ceremony | `clientDataJSON` type, the origin against the declared list exactly (no cross-origin iframe), `rpIdHash`, **UP and UV** (user verification is required, never preferred), the signature with the STORED key's algorithm |
| challenge | 32 random bytes, stored as its sha256 in `x_passkey_challenges` with a TTL, consumed by one `DELETE … RETURNING` — single-use across the fleet, never a process map. Unknown, spent and late are one code: `X_PASSKEY_CHALLENGE_EXPIRED` |
| counter | a signature counter that did not move forward is a cloned authenticator (`X_PASSKEY_INVALID`); both zero is an authenticator that keeps none, allowed. Advanced compare-and-set |
| label | `renamePasskey(auth, { userId, id, label: 'Work laptop' })` names it — right after `register`, or later — `null` clearing it, `null` answered for an id `userId` does not hold (`As of 2026-11`). 1-64 characters after trimming, then no control character or lone surrogate, else `X_PASSKEY_LABEL_INVALID`. `PasskeyCredential.label` is absent for none. An adapter of your own without the optional `renamePasskey` member is `X_PASSKEY_RENAME_UNSUPPORTED` |
| registration | `attestation: 'none'` — the statement is parsed, not trusted; a credential id already registered to anyone is `X_AUTH_WRITE_FAILED`; a challenge issued to one account never registers onto another |
| sign-in | the session is `mfaSatisfied`: a user-verified passkey is possession plus the device's PIN or biometric |
| step-up challenge | `SHA-256("ultimate.passkey.step-up.v1\0" ‖ nonce ‖ len ‖ digest ‖ userId)` — never supplied by a caller. A proof for other bytes, or none, is `X_PASSKEY_STEP_UP_REQUIRED` |
| evidence | `x_passkey_evidence`: the signed bytes, the nonce, the digest and the key itself, so `verifyPasskeyEvidence` re-checks it with no adapter and no clock; any edit to digest, nonce, user, key or signed bytes is `false`. `auth.adapter.listPasskeyEvidence(digest)` finds the approvals of one digest |
| refusals | `X_PASSKEY_INVALID` (which check failed is the `auth.passkey.refused` log line, never the cause), `X_PASSKEY_CHALLENGE_EXPIRED`, `X_PASSKEY_STEP_UP_REQUIRED`; a bad `passkeys` block is `X_CONFIG_INVALID` at `defineAuth` |

## MFA, verification, API keys, workloads

| Capability | Calls |
|---|---|
| TOTP + recovery codes | `enrolTotp`, then `confirmTotpEnrolment(auth, { actor, secret, code })` with the first code (`As of 2026-12`): it stores the secret with new recovery codes, answers the rotated session's cookie and ends every other session of the account; `null` is a wrong code. To **replace** an authenticator it also takes `currentCode`, a code of the one in use or one recovery code where the phone is lost. To add the **first** one on a sign-in older than 15 minutes it takes `currentPassword`. Without them it is `X_MFA_REQUIRED`, and `meta.field` names the one to ask for (`null`: have them sign in again). Of two calls at once the first to write counts, and the other is refused the same way. The page that shows the QR code hands its `secret` on to the call, [sealed for that session](https://github.com/developerz-ai/ultimate/blob/main/packages/auth/README.md#mfa--totp-and-recovery-codes): a new one never matches the phone. To **turn it off**, `removeTotpEnrolment(auth, { actor, currentCode })` (`As of 2027-01`) takes the same code, clears the secret and the recovery codes, keeps this session under a new cookie and ends every other one; `null` says there was none. `saveTotpSecret` is the bare write, for an import: other sessions stand with full power, unless a rule names somebody who had no authenticator yet, so on a page use `confirmTotpEnrolment`. `enrolTotp`'s `uri` renders as a live `<a href>`: `otpauth:` is kept in `href` (only there) by the attribute writer, the one-tap setup on a phone. The secret is **sealed at rest** under the app's master key and a plaintext one is refused, never read (`X_MFA_SECRET_UNSEALED`; `x auth seal-mfa` seals rows from before); a recovery code is consumed in one statement, so it works once. A password proven with a factor outstanding is `X_MFA_REQUIRED`, whose `meta.challenge` is a sealed five-minute credential; `completeMfa(auth, challenge, code)` finishes the sign-in, meters the guess against the same lockout buckets a password guess spends, and refuses a spent code on every replica (`x_totp_steps`, installed by the boot) |
| who must have an authenticator (`As of 2026-12`) | `defineAuth({ mfa: { requiredFor: (user) => … } })`: your rule, such as an org's own switch or `() => true`. Somebody it names who has none is signed in with **no role, permission or scope** until they enrol, and can add no passkey, API key or OAuth grant meanwhile (`X_FORBIDDEN`). `owesMfaEnrolment(actor)` is `true` for them, so your signed-in pages can send them to the enrolment page, whose action takes [`signedIn()`](Policies-And-Authz#signedin). What it does and does not protect: [Requiring an authenticator](#requiring-an-authenticator-what-it-protects-and-what-it-does-not) |
| email verification, password reset, any other mailed credential | `defineVerificationPurpose({ name, template, ttlMs, identifier? })` → `{ issue, consume }` (`As of 2026-11`); `emailVerification` and `passwordReset` are its two built-in instances, and `issueVerification` / `consumeVerification` take any declared name. A token is consumed only when its hash matches, so a wrong guess cannot burn the victim's live link, and one purpose's token never consumes another's. A name declared twice or with no template is `X_VERIFICATION_PURPOSE_INVALID` at boot; an undeclared one at the call is `X_VERIFICATION_PURPOSE_UNKNOWN` (400). `VerificationPurpose` is `string`: a `switch` over it needs a default arm. The mail is sent through an injected `MailSender` ([Mail](Mail)). `defineVerificationPurpose({ recipient: 'explicit' })` (`As of 2026-11`) is for a purpose whose identifier is a store key, not an address (the member invite): its `issue` requires a `to`, mailed as given, never normalised. On any other purpose, `passwordReset` and every sign-in purpose included, a `to` is `X_CONFIG_INVALID` before any row is written |
| sign-in by mailed link | `signInWithLink(auth, { purpose, identifier, token, signUp? })` (`As of 2026-11`): consumes a link issued under a purpose declared `signIn: true` (`defineVerificationPurpose`) and answers what `login()` answers. TOTP enrolled: `X_MFA_REQUIRED` with the sealed challenge and no session, finished by `completeMfa`. The link is spent first, so it is good for one attempt; a wrong token leaves it live. No account: refused, or created verified and passwordless when the call declares `signUp`. A disabled account, and one that never verified its address, are refused. Recovery requires an app-owned flow that proves the inbox, clears all credentials while disabled and atomically checks ownership before reopening, coordinated with every administrative disable. `updateUser` and `enableUser` do not supply that check. `'email-verify'`, `'password-reset'` and any declared purpose not marked `signIn: true` are not sign-in purposes (`X_CONFIG_INVALID`). A purpose keyed by more than the address (`identifier` writes the link's id beside the address, so a second link never ends a live one) declares `addressOf(key)`, the address inside the key: the inbox the link is mailed to and the account it signs in, one function for both, so a link proves the inbox it reached. Not with `recipient: 'explicit'` (`X_VERIFICATION_PURPOSE_INVALID`); an `addressOf` that answers no address is `X_CONFIG_INVALID`. A purpose with its own `identifier` and no `addressOf` stays refused; an undeclared name is `X_VERIFICATION_PURPOSE_UNKNOWN` |
| API keys — how an agent authenticates | `issueApiKey` → `ult_<env>_<id>_<secret>`, shown once; `verifyApiKey` + `apiKeyActor` give a `kind: 'agent'` actor whose scopes are the key's and never the owner's roles (`X_API_KEY_INVALID`). A key is its owner's credential: a missing or disabled owner refuses it on the next use, and so does an owner who is in another org than the key (`As of 2026-12`, [below](#an-api-key-ends-with-its-owners-membership)), a wildcard scope (`*`, `<resource>:*`) is refused at issue, and an owned key keeps only the scopes its owner's grants cover — pass `grantsOf` to expand roles ([`packages/auth/README.md`](https://github.com/developerz-ai/ultimate/blob/main/packages/auth/README.md)); a key with no `userId` is unchanged. `name` on issue (`As of 2026-12`) labels a key, 1 to 100 characters, and is no part of the token or the actor; `listOrgApiKeys(auth, orgId, { after?, limit? })` pages an org's keys newest first, each `active`, `revoked` or `expired`, never a hash: check your own policy first. An ended key stays until you run `deleteEndedApiKeys(auth, { before, limit? })` (`As of 2027-01`), one batch a call; nothing else deletes one. `apiKeyResolver(() => store)` is both as the `resolveToken` a bearer mount and `defineAppMcp()` take: `{ actor, scopes }` for a live key, one `null` for every wrong one, and a store fault left a throw. In a test the store is `memoryAuthAdapter()` |
| service-to-service | `verifyWorkloadToken` reads a Kubernetes service-account token, a SPIFFE JWT-SVID or a cloud IMDS token (they are all one JWT); `actorFromService` gives a `kind: 'service'` actor. The returned `WorkloadToken` carries `raw`, the whole decoded payload, read only after every check held. mTLS is the mesh's job |
| an external issuer's bearer (`As of 2026-11`) | `jwtBearerResolver({ keys, issuers, audience, requiredScope?, accept?, actorOf })` — `apiKeyResolver`'s twin for JWTs, the `resolveToken` a bearer mount and `defineAppMcp()` take. `keys` is a thunk read when a token arrives (no discovery at import); `accept(raw)` is the app's own claim check after the signature; `actorOf(token)` builds the actor. Every refusal — signature, issuer, audience, expiry, scope, `accept`, and a key set that cannot be read — is `null` plus one `auth.jwt_bearer.refused` log line naming the check, never a claim's value. The mount answers that `null` as `401 X_UNAUTHENTICATED` |

How long an address is kept (`As of 2026-12`): a mailed link's row in `x_verifications` holds the address it was
asked for, whether or not an account exists. It is deleted a day after the link expired, used or not
([`auth.verificationRetentionMs`](Configuration#auth)). Opening an old link reads the same before and after: `X_UNAUTHENTICATED`, one
answer for unknown, used, expired and replaced. One row stays: that somebody joined through a member invite, because
`flow.revoke` removes only who has it. It goes once a revoke took it, or with `authSubjectTarget`'s erasure.

### Requiring an authenticator: what it protects, and what it does not

`mfa.requiredFor`, `As of 2026-12`. Once the owner has enrolled with `confirmTotpEnrolment`, somebody who
knows only the password has nothing left: every other session ends in the same write as the authenticator is
stored, those opened before you switched the rule on included, a sign-in still under way is asked for a code,
and nobody held back could add a passkey, an API key or a
grant to come back with. Nor can they put their own phone in its place: that takes a code of the one in use.

**A session alone adds no first authenticator**, or a lifted cookie would add the thief's phone and lock the
owner out. It takes a sign-in within the last 15 minutes, so somebody held back goes straight from signing in
to adding one, or else the password, as `currentPassword`. Somebody who has no password signs in again. A
session given a new id is as old as its sign-in.

Until then the password is all the account has. So this is not covered:

| Not covered | What to do |
|---|---|
| **The first to enrol wins.** Somebody with the password who enrols before the owner has the account. The owner is signed out, or told so if both were at it, and asked for a code they never set up | mail a link and enrol from there, so it takes the inbox too; mail the owner when an authenticator is added. It happened: [give the account back](#giving-an-account-back) |
| passkeys, API keys, grants and linked providers made **before** they enrolled, by a session the rule did not hold back | show them on the enrolment page and let the owner remove what they do not know |
| sessions of people who **already** had an authenticator when you switched the rule on | end older ones once, with `revokeSessionsCreatedBefore` or `revokeOrgSessions` |
| actions of your own that write a credential, a role or an email address | give them a `can()`, or refuse `owesMfaEnrolment(actor)` |
| a page of your own that turns the authenticator off or makes new recovery codes: a session older than the authenticator may press it | have them sign in again first, and go on only in the session `completeMfa` answers |

**A lost phone:** one recovery code stands in for the old phone's code (`currentCode`). Somebody signed out
needs two, one to sign in and one to replace the phone, so say that where you show the codes. With none
left, check who they are yourself and [give the account back](#giving-an-account-back).

A request hears of the switch at once. A live socket hears of it when it next re-checks its credential:
within five and a half minutes, the five a credential is good for (`credentialTtlMs`, shorter with
`configureAuthenticator(resolve, { credentialTtlMs })`) and up to 30 seconds until the next pass that looks.

That is for a rule that answers. While yours throws, a request fails, but an open socket keeps the roles it
had and asks again, with no end to it unless you set `reauthFailureLimitMs` there too
([Realtime](Realtime#channels-are-declared)).

**The moment the authenticator is stored leaves nothing open.** It is [a reset's one
write](#what-a-password-reset-ends-and-what-it-leaves), in a transaction of yours or in none. A sign-in in that
same moment is let in, because the account has no authenticator yet, and is over as the write commits. A process
that dies there leaves the account as it was, or the authenticator and the one session that showed it. Whoever signs
in with the new authenticator stays signed in. An adapter pinned to a pool, `postgresAuthAdapter(client)`, is no
part of your transaction, here as anywhere: the authenticator stays if that one rolls back.

A listener of yours (`onSessionEvent`) that fails is told again, four times in all. Then **the call still answers
that it worked**, with `auth.session.check_after_commit_failed` in the log. Alert on that line. Its `fix`,
`revokeUserSessions(auth, userId, reason)`, tells the listener once more, and signs the person out.

An `AuthAdapter` of your own needs `replaceSecondFactor` for `confirmTotpEnrolment` and `removeTotpEnrolment`, and for `saveTotpSecret` where
your rule names somebody who has no authenticator yet: without it the call is `X_CONFIG_INVALID`, and the `web`
role says so at boot, once. The call is refused the same way for a subclass of ours that ends its sessions elsewhere
and inherits that member.

### An API key ends with its owner's membership

`As of 2026-12`. A key issued with a `userId` and an `orgId` acts in that org, for as long as its owner
is in it. A role they hold in another org opens nothing there.

| Your app | The key |
|---|---|
| keeps the org on the account (`x_users.org_id`, one per account) | refused (`X_API_KEY_INVALID`) while the account is in another org, and works again if it comes back. `memberInvite.revoke`, and a sign-in that answers `orgId: null`, end it for good, in the statement that takes the person out, with any key of an org they were in before |
| takes a member out itself, `updatePrivileges(auth, id, { orgId: null, roles: [], permissions: [], scopes: [] })` | revoke the keys too: `listApiKeys(id)`, then `revokeApiKey` on each that names an `orgId`: that org, and any they were in before it. A key of an earlier org, refused since a single sign-on moved them on, works again the moment they are in none, because an account in no org is not refused: it is also how the next row's accounts read |
| keeps membership in a table of its own, so a person may be in several orgs | say who is a member, and it is asked on every use, of the primary: `apiKeyResolver(() => store, { memberOf: async (owner, orgId) => … })`, or the fourth argument of `verifyApiKey`. Only `true` is a yes: rows or a count refuse the key. Without it a key works while `x_users.org_id` is null or names the key's org |

**With several orgs per person, answer `grantsOf` for the key's org.** `grantsOf(owner, orgId)` is told which
one (`As of 2026-12`), `null` for a key of none. The roles on the account do not say where they are held:
expand them all, and the viewer of one org writes there because they own another. Roles in your own table
are one read with the membership
([recipe](https://github.com/developerz-ai/ultimate/blob/main/packages/auth/README.md#verification)).

**Everybody in at most one org, kept on the account? Say so, and it closes the row above too:**
`memberOf: (owner, orgId) => owner.orgId === orgId`. Then a key is refused while its owner is in no org.
Without it one case stays open: a key being stored by a transaction that is still open while its owner is
removed. The removal cannot see it, so it opens with no scopes, and with those of any role the person is
given later, by a sign-in that names no org or an invite back. After a removal that must be complete,
list their keys once more.

A key with no `userId` is the org's own: nobody's leaving ends it. Issue one for a machine that must
outlive the person who set it up.

## Member invites

`As of 2026-11-14`. `defineMemberInvite({ name?, template, ttlMs })` declares the flow once, at
module scope, over a verification purpose (default name `member-invite`) and the user's one
`orgId`. It ships the structural half; who may invite, seat limits and the roles an invite offers
are the app's `policy` and the app's wrapper action.

| Call | What the framework guarantees |
|---|---|
| `flow.invite(auth, mail, { orgId, email, locale, link?, data? })` | a single-use token, hashed at rest, living `ttlMs`, keyed on the **pair** (tenant, normalised address) and mailed to the address. Re-inviting the pair is the resend: it supersedes the earlier link, so one live link per pair. A blank `orgId` is `X_FORBIDDEN` before anything is written. `link` must carry `orgId`: accept needs it |
| `flow.accept(auth, { orgId, token, userId, roles?, session? })` | the token is consumed under (that tenant, **the signed-in account's own address**), so a link aimed at another tenant or forwarded to another account finds no row and stays live for its invitee. Success sets `orgId`, replaces `roles` with what the wrapper passed (default none), clears direct `permissions` and `scopes` (`scopes` `As of 2026-12`), stamps `emailVerifiedAt` (the link proved the inbox), and rotates `session` through `updatePrivileges` — set the returned `cookie`. Pass `session` whenever the caller has one: [an account that never verified](#who-accepts-an-invite-without-a-session) may need it. An unknown or disabled account gets the bad-link refusal word for word, under the flow's own purpose name, and so does **every** account when the token is not its live link (`As of 2026-12`): what is said about an account is said to the holder of its link |
| `flow.revoke(auth, { orgId, email, reason })` | logs `auth.revocation` first and kills the pending link. It removes a membership **only one this invite flow granted** — the address joined this tenant by redeeming an invite, or by a sign-in in the same moment as it redeemed one (`orgId`, `roles`, `permissions` and `scopes` cleared, their own API keys that name an org revoked, every session ended). A founder, a seeded admin, a member who was already in the org when they redeemed a link, or a member of another tenant is never touched: who else may be removed is the app's. A revoke racing an accept wins — the accept that loses is refused and leaves nobody joined |

| Refusal | Code |
|---|---|
| expired, already used, superseded, revoked, another tenant's, another account's, unknown or disabled account | `X_UNAUTHENTICATED` — one code and one cause for all of them, as every mailed credential: telling them apart tells a caller which address has a live invite |
| a request with the live link, not signed in to the account, which never verified its address and can already be signed in to (`As of 2026-12`) | `X_UNAUTHENTICATED` with a cause of its own, before the consume: the link still works once the person has signed in |
| the live link of an account that is a member of another tenant | `X_FORBIDDEN`, checked before the consume so the link survives a move. Membership is one tenant per account (`x_users.org_id`); moving is the app's own `updatePrivileges` call. Of two links opened at once one joins and the other is this refusal (`As of 2026-12`), its link spent |

Telling a live link from a wrong one before it is spent takes `findVerification(purpose, identifier,
tokenHash)`, an optional member of `AuthAdapter` that both built-ins have. **Limit:** with an adapter
of your own that lacks it, the last two refusals, and the one for an account an issuer made, are
given to a wrong token too, and tell whoever sent it which state the account is in. Add the member (what `takeVerification` would take, with nothing
taken), or call `accept` only for a signed-in person, as what `x g invite` writes does.

### Who accepts an invite without a session

The link proves the inbox. A session proves the account is the reader's, and `accept` asks for one
only where nothing else does. The `session` you pass counts, and so does a request already
authenticated as that user (a bearer token's):

| The account at the invited address | `accept` in a request signed in to no account |
|---|---|
| verified its address | joins |
| one your app created for the invite, with no password and nothing else that signs in | joins. Set the password after, or sign the person in |
| never verified, and holds a password, a passkey, a linked provider, a live session or an API key | refused. The person signs in to it, or resets its password and signs in, and opens the same link: `accept` with that `session` joins and verifies the address |
| made by an issuer without `emailDomains` | refused, naming the issuer ([above](#an-account-an-issuer-made)) |

A page that registers a new person and accepts in one request signs them in between:

```ts
import { type Auth, login, type MemberInviteFlow, register } from '@ultimat3/auth';

export async function registerAndJoin(
  auth: Auth,
  memberInvite: MemberInviteFlow,
  input: { email: string; password: string; orgId: string; token: string },
) {
  const { email, password, orgId, token } = input;
  const { id: userId } = await register(auth, { email, password });
  const { session } = await login(auth, { email, password });
  return await memberInvite.accept(auth, { orgId, token, userId, session }); // set its `cookie`
}
```

What `x g invite` writes asks for a signed-in person already and passes the session. Outside an HTTP
request (a job, a task, a seed, a script, a test's setup) the never-verified account of the third row joins
too and logs `auth.member_invite.accepted_without_session`; the next major refuses it there as well. A
websocket handler, and a context an app builds itself with `runWithContext(ctxOf({ … }), …)`, count as
outside a request, wherever they run: check who is asking before you call `accept` there. An app that
accepts in a job does one of two things. It accepts in the request instead, with the `session`. Or the
request, signed in to the account, queues its own `ctx.actor.id`, and the job accepts as that person:
`withChildContext({ actor: userActor({ id: userId }) }, () => memberInvite.accept(auth, { orgId, token,
userId }))` (both from `@ultimat3/core`). Never hand the job a `session`: `accept` rotates it, a job
has no response to set the new cookie on, and the person is signed out.

The flow is functions, not actions: `@ultimat3/auth` is tier 2 and cannot import
`@ultimat3/action`. Wrap each call in the app's own `action()` with the app's policy — the shape
`x g sign-in` writes for `login()`; `x g invite` writes those three actions, their policy and the two pages
([CLI reference](CLI-Reference-Project#x-g)). Proof: `bun test ./packages/auth/src/member-invite.test.ts`,
including a seeded property test that an invite for tenant X never yields membership in Y.

## Authorization server

`As of 2026-11`. `authorizationServer({ issuer, store, consentPath, lifetimes, scopes, registration?, grants?, resources? })`
is one OAuth 2.1 server for an app's MCP endpoint, public API, CLI and partners alike. It ships the
RFC rules; the consent page, who may be a client and what a subject becomes are the app's.

```ts
import type { Actor, PgExecutor } from '@ultimat3/core';
import { authorizationServer, oauthBearerResolver, postgresAuthServerStore } from '@ultimat3/auth';

declare const executor: PgExecutor;
declare function actorFor(subject: string): Promise<Actor | null>;

export const oauth = authorizationServer({
  issuer: 'https://www.example.com',
  store: postgresAuthServerStore({ executor }),
  consentPath: '/oauth/consent',               // the app's page; the advertised authorization_endpoint
  lifetimes: { accessSeconds: 600, refreshIdleDays: 30, clientSeconds: 900 },
  scopes: ['cases:read', 'cases:write'],
  grants: ['authorization_code', 'refresh_token', 'client_credentials'],
});
export const runtime = { routes: [...oauth.routes] };           // apps/web/runtime.ts
const resolveToken = oauthBearerResolver(oauth, { actor: (grant) => actorFor(grant.subject) });
```

| Piece | What it does |
|---|---|
| `routes` | `GET /.well-known/oauth-authorization-server` (RFC 8414), `POST /oauth/token`, `/oauth/revoke` (RFC 7009), `/oauth/introspect` (RFC 7662), plus `/oauth/register` (RFC 7591, `registration: 'dynamic'`) and `/oauth/device` (RFC 8628). Plain `Route`s for `runtime.routes`, public, no cookie authenticates them. Every answer is `no-store` RFC 6749 JSON |
| consent | the page calls `readRequest(url, { callerKey })` (`callerKey`: the request's address) → `{ client, scopes, resource, redirectUri }` or a refusal; a metadata-document client carries `client.host`, its `client_id`'s host, beside the `name` its own document chose — show the host, since the name is the client's to write (`As of 2026-11-19`); an unknown client or unregistered redirect has `redirectTo: null` — render it, never redirect. Its action calls `approve({ subject, request, scopes? })` / `deny({ request })` for the redirect URL (`code`, `state`, `iss`). A forged request is `X_AUTH_CONSENT_INVALID` (422) |
| device | the verification page calls `readDevice({ userCode, key })`, `approveDevice` / `denyDevice`; `key` is the caller's bucket — 10 misses lock it (`X_ACCOUNT_LOCKED`) |
| `registerClient(...)` | a client the app creates itself — a partner's `client_credentials` client; the secret is shown once and stored hashed. A redirect URI, grant, scope or resource that is empty or holds whitespace is `X_AUTH_CLIENT_INVALID` (422, `meta.field`): the store keeps each list space-joined, so it would read back as a different list |
| `resolve(token)` | `{ grantId, subject, scopes, clientId, resource } \| null` — `grantId` is the grant the token was issued under — a user's consent, or a `client_credentials` client's own — the same across every refresh rotation (`As of 2026-11-24`). `oauthBearerResolver(server, { actor, resource? })` is the `resolveToken` a bearer mount and `defineAppMcp` take; `actor` runs per call, so a removed member loses access at once |
| `grants({ subject, clientId? })` | the subject's live grants, oldest first: `{ grantId, clientId, scopes, resource, createdAt, refreshedAt }[]` — not revoked, and holding a stored token neither expired nor retired, so an abandoned consent or a grant whose tokens all passed their stored expiry is not listed. It needs an existing, unrevoked grant row and reads stored token expiry and retirement, not the current refresh policy: after a lifetime is shortened, or a client is denied refresh, its grant can stay listed while its row and an unexpired, unretired token remain — until that stored expiry, or sooner if `purge` removes the row. Each entry is a copy (`As of 2026-11-24`). A store without `liveGrants` (one of the app's own) is `X_AUTH_GRANTS_UNSUPPORTED` (`As of 2026-11-23`) |
| `revoke({ subject, clientId? })` · `revokeGrant({ subject, grantId, clientId? })` · `purge({ before })` | immediate; `revokeGrant` ends that one grant alone, refresh tokens included, and answers 0 for an id another subject (or another client than the one named) holds — the same answer as an unknown id (`As of 2026-11-23`); two racing calls on one grant count it once, through the store's optional `revokeLiveGrant(id, at)`, which answers `true` only for the write that ended it; the memory and Postgres stores implement it, and a store without it (an app's own) is counted on its read (`As of 2026-11-24`). `grants` and `revokeGrant` are optional in the `AuthorizationServer` type only, so an app's own implementation still compiles: call them as `server.grants?.(…)`; `authorizationServer()` always sets both; `purge` is the app's `task` to schedule, nothing here runs on a timer. `purge` also deletes a self-registered client (a `d_` id, minted by `/oauth/register`) created before the refresh idle window that no grant, code or device code names; its next call is `invalid_client` and an MCP client re-registers. A client from `registerClient` (`c_`), and any registered before `As of 2026-11-19`, is never reaped |

| Rule | Held by |
|---|---|
| redirect URIs match byte for byte; only the port of an `http://127.0.0.1`, `http://[::1]` or `http://localhost` redirect is free (RFC 8252 §7.3; the MCP authorization spec allows `localhost`), so a native client registers `http://127.0.0.1/callback` or `http://localhost/callback` and asks on the port it bound. The host never changes: a `localhost` request does not match a `127.0.0.1` registration, nor the reverse, and `https://localhost` matches exactly. The token exchange names the URI the code was issued for, port included (`As of 2026-12-03`) | `authorization-server-request.test.ts` |
| S256 only; an absent method is `plain` and refused | same |
| a code lives 2 minutes, is stored hashed, is single use; a replay revokes what it minted | `authorization-server.test.ts`, `authServerStoreConformance` from `@ultimat3/testing/conformance` (racing redemptions, run on memory and on Postgres by `auth-server-store-conformance-postgres.live.test.ts`) |
| refresh rotates; a retired one's replay revokes the grant; idle past `refreshIdleDays` is dead | `authorization-server.test.ts` |
| refresh tokens only for a client whose `grantTypes` list `refresh_token`; otherwise none is issued and refreshing is `unauthorized_client` (device grant too) | `authorization-server.test.ts`, `authorization-server-postgres.test.ts` |
| a confidential client authenticates only with its registered `token_endpoint_auth_method`; the other is `invalid_client` | `authorization-server-clients.test.ts` |
| a redirect URI containing whitespace is refused at registration | `authorization-server-clients.test.ts` |
| `registerClient` refuses an empty or whitespace-holding list value, before a secret is minted (`X_AUTH_CLIENT_INVALID`) | `authorization-server-register-client.test.ts` |
| `resource` (RFC 8707) binds the grant; one not in `resources` is `invalid_target` | `authorization-server-request.test.ts`, `oauth-bearer-resolver.test.ts` |
| tokens are opaque and stored hashed, never a JWT, so `revoke` holds on the next lookup | `token-endpoints.test.ts` |
| `revokeGrant({ subject, grantId })` ends one grant and leaves its sibling on the same client refreshing; a rotation keeps the id; another subject's id revokes nothing | `authorization-server-grants.test.ts`, `authorization-server-postgres.test.ts` |
| an `https://` `client_id` is a metadata document, fetched through `outbound({ dial: 'public' })`, 5 KiB, cached 5 minutes, public clients only. One read serves everybody waiting for it, whoever closed their page meanwhile. A host that cannot be read (no answer, 5xx, 429) is asked again after 30 seconds, and the document last read still names the client for an hour past those 5 minutes; a 404, or a document that names no such client, is an unknown client at once (`As of 2026-12`) | `authorization-server-clients.test.ts`, `authorization-server-client-reads.test.ts` |
| a document's `token_endpoint_auth_methods_supported` decides how its client authenticates (`As of 2027-01`): with `none` in it the client is public and PKCE is its proof, whichever method of that list `token_endpoint_auth_method` prefers, as ChatGPT's prefers `private_key_jwt`. Without `none`, or with a `client_secret_*` method preferred though `none` is listed, it is `invalid_client`, and the description names the method. A preferred method the list lacks is a contradiction: an unknown client. No list: `token_endpoint_auth_method` alone; neither: `none` | `authorization-server-client-methods.test.ts` |
| no method here verifies a client assertion, so a well-formed form with `client_assertion` or `client_assertion_type` is `invalid_client` on `/oauth/token`, `/oauth/revoke`, `/oauth/introspect` and `/oauth/device`, whoever sends it (`As of 2027-01`) | same |
| every metadata-document fetch is metered (`X_ACCOUNT_LOCKED` past 10 a minute): per `callerKey`'s network (`ipKey`: IPv4 whole, IPv6 per /64), or — when the consent page names none — on ONE shared bucket, so an unkeyed page is throttled as one caller | `authorization-server-clients.test.ts` |
| `client_credentials`: confidential only, no refresh token, subject is the client | `grant-client-credentials.test.ts` |
| dynamic registration never hands out `client_credentials` and is counted per network (`ipKey`, as login is) | `authorization-server-clients.test.ts` |
| dynamic registration takes at most 10 `redirect_uris` of at most 2,048 characters each, else 400 `invalid_client_metadata` and nothing stored; `scope` is deduplicated | `authorization-server-clients.test.ts` |
| `purge` reaps a `d_` client only when nothing names it, on both stores | `authorization-server-store.test.ts`, `authorization-server-postgres.test.ts`, `authServerStoreConformance` |

Bad configuration is `X_AUTH_SERVER_INVALID` naming the field; a grant not in `grants` answers
`unsupported_grant_type` and is logged `X_AUTH_GRANT_DISABLED`. The five tables (`x_oauth_*`) are
applied by the boot. For one MCP endpoint, `mcpAuthorizationServer` ([MCP and AI](MCP-And-AI)).

Every auth code — `X_UNAUTHENTICATED`, `X_SESSION_EXPIRED`, `X_MFA_REQUIRED`, `X_OAUTH_*`,
`X_ACCOUNT_LOCKED`, `X_API_KEY_INVALID` and the rest — is in [Error codes](Error-Codes).
