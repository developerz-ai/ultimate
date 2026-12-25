# Unreleased

### Added

- `@ultimat3/mcp`: `mcpOAuthClient().exchange` takes the callback's `iss`, and `begin` keeps the issuer in the handshake. An answer from another authorization server than the one the person was sent to is refused before the code goes anywhere (RFC 9207). Pass `iss: url.searchParams.get('iss')`; left out, nothing is judged, as before. `mcpIssuerMatches(handshake, iss)` is the check alone.

### Fixed

- `@ultimat3/ui`: the control that Tab moves to is no longer behind a bar. A browser scrolls to it only when it is outside the window, so focus went on behind `AppShell`'s sticky header, its bottom bar and a selection's bar, where nobody saw it (WCAG 2.2, 2.4.11). `reset.scss` sets `scroll-padding-block` from what each bar takes; a link to a heading stops clear of the header too. For a bar of your own, set `--edge-selection` on `html`.
