### Added

- `x upgrade codemods --decline <id> --why <reason>` records a codemod change the app keeps out on purpose, as `codemodsDeclined` rows in `x.verify.json`. The hop and `x doctor` stop reporting it as `X_UPGRADE_CODEMODS_PENDING` until the change it would make moves (#1771, #1806).
- Three codemods, shipped in 33.1.0, that run on a hop across 32.0.0: `solid-2-attribute-case` (Solid 1's camelCase DOM attributes on native tags, lowercased), `solid-2-effect-split` (the single-read and debounce `createEffect` shapes, split into compute and apply; the rest listed) and `testing-kits-out-of-app` (`app/<domain>/testing/` kits move to `testing/<domain>/`, every importer rewritten, alias imports as relative paths; a kit a config path or a computed load may name stays and is listed) (#1769, #1770).
- The shipped guard `legacy-jsx-attribute` reports a camelCase DOM attribute on a native JSX tag. It is a warning in an existing app and an error in a new one.
- `realClock()` in `@ultimat3/testing` gives `Date` back the real clock for a scope, so a library that times itself (NATS reconnect backoff) runs as in production. A live NATS reconnect test now uses the production backoff (#1780).
- `AuthRouteCaller`: an auth route descriptor's `handle` takes an optional `{ ip }`, and the dev OIDC issuer's authorize leg refuses a relayed or non-loopback caller itself (#1783).
- `X_UPGRADE_GATE_QUEUED`: a hop gate that never left the machine queue says so, with the queue state, rather than `X_UPGRADE_GATE_UNREADABLE` (#1768).
