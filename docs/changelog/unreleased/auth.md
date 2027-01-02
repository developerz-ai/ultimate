### Added

- `@ultimat3/auth`: a `TotpReplayGuard` may have `claimBoth(subject, [one, other], at)`, which spends two steps at once
  or neither, and answers those that were spent already. Both shipped guards have it.

### Changed

- `@ultimat3/auth`: inside a transaction of yours, what a password change, a disable, an enrolment or a renewed session
  tells an `onSessionEvent` listener is said after the COMMIT, in the order it was written, and not at all after a
  rollback. It was said as the write was sent, so a rollback left the sessions alive and their push devices gone. A
  listener that throws there is told again and no longer fails the call. An adapter that does not write through
  `postgresAuthAdapter()` is told of at once, as before, and a revocation still tells before it deletes.
- `@ultimat3/auth`: `rotated` is told once the old session is deleted. It was told before that.
- `@ultimat3/auth`: one person's session events are told one after the other, within one process.
- `@ultimat3/auth`: an `onSessionEvent` listener that has not answered after five seconds is waited for no longer, and
  the session ends without it, with `auth.session.listener_slow` in the log. It held back the sign-out, the revocation
  or the password change for as long as it took, for good where it never answered. What it still does may end after the
  next event of the same person. A failure of it then fails no call: it is told again for half a minute, so a push
  device does not stay on a session that is over, and `auth.session.listener_failed` is in the log where it still
  fails. One that throws before the five seconds are over fails the call of a revocation, as it did.

### Fixed

- `@ultimat3/auth`: a session renewed twice at once, by a form posted twice, no longer costs the person their push
  device. Both renewals were announced, and the device could follow the one that was then refused.
- `@ultimat3/auth`: a password change that keeps the session it is made in no longer deadlocks with a sign-out
  everywhere of the same person. Postgres broke one of the two off.
- `@ultimat3/auth`: a password change counts only sessions that were alive as ended (`sessionsRevoked`).
- `@ultimat3/auth`: replacing an authenticator with a code of the new phone that is already spent, or is spent by another
  request in that moment, no longer spends the current phone's code as well, and one whose current authenticator was taken off meanwhile answers `null`, ask for the
  next code, where it asked for a code of a phone the account no longer has.
- `@ultimat3/auth`: a provider sign-in of somebody with an authenticator that runs past the end the provider set is
  refused at once. It sent them to enter a code that could open nothing.
- `@ultimat3/auth`: a sign-in asked for a code because an authenticator was added meanwhile finishes also where another
  sign-in had just stored a stronger hash of the same password.
- `@ultimat3/policy`: a scope that compares a JSON value keeps a copy of it. An object changed after the check changed
  what the read asked for. An object of a class, and anything with a `toJSON` of its own, is handed on as it is.
- `@ultimat3/policy`: a scope with a group or a hop that has no list, `{ none: …, where: null }` inside another, is
  refused by the read with `X_ENTITY_PREDICATE_NODE_INVALID`. It was a `TypeError`.
- `@ultimat3/admin`: switching audit retention on over a large `x_admin_audit` no longer stops every write to it while
  the index is built. It is built beside them after the boot, and a build that was cut off is made again at the next
  one. No audit row is deleted until it is there, and every hourly pass says so in the log, with the command that
  shows the build or makes the index. Under `DATABASE_POOLER=transaction` the boot does not build it for a trail over
  8 MB and logs `X_DB_POOLER_SESSION_REQUIRED`: connect one role directly, or run that command.
- `@ultimat3/admin`: the jobs panel of `/_x` no longer offers a retry from an undo step, which the queue refuses.
