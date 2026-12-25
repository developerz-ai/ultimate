# Unreleased

### Fixed

- `@ultimat3/cli`: a test helper under `packages/db/src` is no longer part of the schema. The `drift` step asked for `x db gen` when one was added or edited, and the re-recorded hash then collided with every open branch that brought a migration. Left out are `*.fixture.ts`, `*-fixture.ts` and a folder called `testing/`, as `*.test.ts` was before. A seed or SQL kept as text there still counts. Nothing to do on the upgrade: a hash recorded before stays valid. The first edit of such a helper may ask for `x db gen` once more, unless a migration was generated since (#1949).

### Added

- `@ultimat3/mcp`: `mcpOAuthClient().exchange` takes the callback's `iss` as a third argument, and `begin` keeps the issuer in the handshake. An answer from another authorization server than the one the person was sent to is refused before the code goes anywhere (RFC 9207). Pass `{ iss: url.searchParams.get('iss') }`; left out, nothing is judged, as before. `mcpIssuerMatches(handshake, iss)` is the check alone.
- `@ultimat3/render`: an island whose script did not arrive asks for it once more by itself, one to three seconds later, and waits as long as a `retry-after` says. A command palette or a toast region has nothing to press, so it stayed dead until a reload. The hydration runtime is smaller all the same: 2,163 B for `idle`, 34 B less than in 33.3.0. Chrome before 156 and Firefox before 155 remember a module that failed, so there only a reload helps.

### Changed

- `@ultimat3/cli`, `@ultimat3/http`: a script, a stylesheet or an icon of the build is served without asking who wants it. Each one read the session and wrote the shared rate limit, for a file already in memory, and answered 500 when either failed: its island stayed dead. The `assets` limit is counted in each process's memory now, by address and no longer by signed-in person. Behind a proxy, set `TRUSTED_PROXY_HOPS`, or all visitors share one allowance. A route of yours that reads nothing can say `rateLimitScope: 'process'` too (#1934).

### Fixed

- `@ultimat3/ui`: the control that Tab moves to is no longer behind a bar. A browser scrolls to it only when it is outside the window, so focus went on behind `AppShell`'s sticky header, its bottom bar and a selection's bar, where nobody saw it (WCAG 2.2, 2.4.11). `reset.scss` sets `scroll-padding-block` from what each bar takes; a link to a heading stops clear of the header too. For a bar of your own, set `--edge-selection` on `html`.
