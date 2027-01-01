### Added

- `@ultimat3/auth`: `defineAuth({ session: { rotationGraceMs: 10_000 } })`. A change of roles, permissions, scopes or
  org gives the session a new cookie and refuses the old one at once, so a second tab or an island whose request had
  just left read as signed out. With this set, the old cookie opens the session for that long, a minute at most, and is
  given nothing: no new cookie, no renewal, no passkey, API key, consent or authenticator. Never after a new password,
  an authenticator or a disable, and a sign-out or a revocation ends it. Off unless you set it. It does not help a double
  click on a form before the page's script runs: that person is signed out when the seconds are over.
  [Auth](https://github.com/developerz-ai/ultimate/wiki/Auth)
- `@ultimat3/auth`: a `TotpReplayGuard` may have `isUsed(subject, step)`, a look that spends nothing. Both shipped
  guards have it.

### Changed

- `@ultimat3/auth`: inside a transaction of yours, what a password change, a disable, an enrolment or a renewed session
  tells an `onSessionEvent` listener is said after the COMMIT, in the order it was written, and not at all after a
  rollback. It was said as the write was sent, so a rollback left the sessions alive and their push devices gone. A
  listener that throws there is told again and no longer fails the call. Outside a transaction nothing changed, and a
  revocation still tells before it deletes.

### Fixed

- `@ultimat3/auth`: a password change that keeps the session it is made in no longer deadlocks with a sign-out
  everywhere of the same person. Postgres broke one of the two off.
- `@ultimat3/auth`: a password change counts only sessions that were alive as ended (`sessionsRevoked`).
- `@ultimat3/auth`: replacing an authenticator with a code of the new phone that is already spent no longer spends the
  current phone's code as well, and one whose current authenticator was taken off meanwhile answers `null`, ask for the
  next code, where it asked for a code of a phone the account no longer has.
- `@ultimat3/auth`: a provider sign-in of somebody with an authenticator that runs past the end the provider set is
  refused at once. It sent them to enter a code that could open nothing.
- `@ultimat3/auth`: a sign-in asked for a code because an authenticator was added meanwhile finishes also where another
  sign-in had just stored a stronger hash of the same password.
- `@ultimat3/policy`: a scope that compares a JSON value keeps a copy of it. An object changed after the check changed
  what the read asked for.
- `@ultimat3/policy`: a scope with a group or a hop that has no list, `{ none: …, where: null }` inside another, is
  refused by the read with `X_ENTITY_PREDICATE_NODE_INVALID`. It was a `TypeError`.
- `@ultimat3/admin`: switching audit retention on over a large `x_admin_audit` no longer stops every write to it while
  the index is built. It is built beside them after the boot, and a build that was cut off is made again at the next
  one. No audit row is deleted until it is there.
- `@ultimat3/admin`: the jobs panel of `/_x` no longer offers a retry from an undo step, which the queue refuses.
