# Unreleased

### Added

- `@ultimat3/mcp`: `mcpOAuthClient().exchange` takes the callback's `iss`, and `begin` keeps the issuer in the handshake. An answer from another authorization server than the one the person was sent to is refused before the code goes anywhere (RFC 9207). Pass `iss: url.searchParams.get('iss')`; left out, nothing is judged, as before. `mcpIssuerMatches(handshake, iss)` is the check alone.

### Fixed

- `@ultimat3/cli`: a test helper under `packages/db/src` is no longer part of the schema. The `drift` step asked for `x db gen` when one was added or edited, and the re-recorded hash then collided with every open branch that brought a migration. Left out are `*.fixture.ts`, `*-fixture.ts` and a folder called `testing/`, as `*.test.ts` was before. A seed or SQL kept as text there still counts. Nothing to do on the upgrade: a hash recorded before stays valid. The first edit of such a helper may ask for `x db gen` once more, unless a migration was generated since (#1949).
