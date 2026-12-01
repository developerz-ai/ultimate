### Added

- `@ultimat3/auth`: `verifySessionWithUser(runtime, adapter, token, read?)` takes the caller's own read of the session and its user, so an app can join rows of its own (the memberships its actor is built from) to the same statement. `SESSION_WITH_USER_COLUMNS` is the select list the builtin adapter's `getSessionWithUser` uses, every column aliased `s_*` or `u_*`, and `sessionWithUserOf(row)` reads such a row. Admission is unchanged: nothing the read returns is handed back before the session is admitted (#1591).
