# Unreleased

### Added

- `@ultimat3/cli`: `runVerify()` takes `withinMs`, all the time the run has. A step that hangs, or crawls on a slow machine, is stopped inside it and named with its test file, where a CI job that ends first names nothing.
- `@ultimat3/mcp`: `mcpOAuthClient().exchange` takes the callback's `iss`, and `begin` keeps the issuer in the handshake. An answer from another authorization server than the one the person was sent to is refused before the code goes anywhere (RFC 9207). Pass `iss: url.searchParams.get('iss')`; left out, nothing is judged, as before. `mcpIssuerMatches(handshake, iss)` is the check alone.
