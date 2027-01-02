### Fixed

- `@ultimat3/auth`, `@ultimat3/pwa`: a sign-in in the moment a password changes or an authenticator is added keeps the push device it registered. Its session went on, and its device was taken off with those of the sessions that had ended.
- `@ultimat3/auth`, `@ultimat3/pwa`: a clean-up of "every session of this person", or of an organisation, that failed late and is told again leaves the device of somebody who signed in meanwhile. It is told again once the sessions are over, and inside a transaction of yours once that has ended; after a rollback the devices stay, as the sessions do.
- `@ultimat3/auth`: an `onSessionEvent` listener that has not answered a minute after it was told counts as failed, and is told again as one that failed is, six times at most. A lost statement of a push store left the device on until its person's next sign-out. **A listener of yours that takes longer than a minute may run twice at once.** A `rotated` event is still told once.
- `@ultimat3/auth`: a process that is stopped waits for such a clean-up within its drain budget, as it does for a request. One that is killed does not: that device stays until its person's next sign-out.
- `@ultimat3/auth`: a renewal of a session waits for a listener that hangs for five seconds in all. It could be five for its turn and five more for its own event.
- `@ultimat3/auth`: `revokeSessionsCreatedBefore` waits once for a listener that hangs, answers the next event and hangs again. It waited five seconds each time, with every session it was to end still open.
- `@ultimat3/auth`: replacing an authenticator inside a transaction of yours, with a code somebody else is spending in that moment, is refused like any other spent code and leaves the transaction usable. It failed with Postgres' `25P02`. This is for `postgresTotpReplayGuard` on a client that joins your transaction; the one a boot installs does not, and never did this.

### Added

- `@ultimat3/auth`: the second argument of an `onSessionEvent` listener, `listSessionIds`, comes with `ended-for-user` and `ended-for-org` too, once those sessions are over. Whoever it names signed in since. A listener that does not read it does what it did.
