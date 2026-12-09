### Fixed

- `revokeSessionsCreatedBefore` names the sessions it deletes as `ended` events rather than in a new `ended-before` field, so `SessionEvent` keeps its released shape; `@ultimat3/pwa` still removes each swept session's push devices.
