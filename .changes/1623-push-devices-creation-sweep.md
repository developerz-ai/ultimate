### Fixed

- `revokeSessionsCreatedBefore` now names the sessions it deletes in its `ended-before` event (`sessions`, from the new optional `listSessionsCreatedBefore` both built-in auth adapters implement), so `@ultimat3/pwa` removes the push devices on those sessions; a push subscribe racing a sign-out in the same process no longer leaves a device on the ended session, and an org sweep cleans up a member who joined while it ran.
