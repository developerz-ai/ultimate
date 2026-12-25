# Unreleased

### Added

- `@ultimat3/cli`: `runVerify()` takes `withinMs`, all the time the run has. A step that hangs, or crawls on a slow machine, is stopped inside it and named with its test file, where a CI job that ends first names nothing.
- `@ultimat3/mcp`: `mcpOAuthClient().exchange` takes the callback's `iss` as a third argument, and `begin` keeps the issuer in the handshake. An answer from another authorization server than the one the person was sent to is refused before the code goes anywhere (RFC 9207). Pass `{ iss: url.searchParams.get('iss') }`; left out, nothing is judged, as before. `mcpIssuerMatches(handshake, iss)` is the check alone.
- `@ultimat3/render`: an island whose script did not arrive asks for it once more by itself, one to three seconds later, and waits as long as a `retry-after` says. A command palette or a toast region has nothing to press, so it stayed dead until a reload. The hydration runtime is smaller all the same: 2,163 B for `idle`, 34 B less than in 33.3.0. Chrome before 156 and Firefox before 155 remember a module that failed, so there only a reload helps.

### Changed

- `@ultimat3/realtime`, `@ultimat3/cli`: an app that queues no write no longer downloads the offline outbox. Its page boot is 77.0 kB where it was 96.2 kB (gzip 26 and 33). The build decides it, from the code of the app's islands: one `useMutation`, `useOutbox` or `useRefusedWrites` anywhere, also in a package, and every page keeps the outbox. So does an app whose islands load code the build did not make. A write an earlier build of the app left on a visitor's disk is still sent: the page fetches the outbox for it (#1965).
- `@ultimat3/cli`, `@ultimat3/http`: a script, a stylesheet or an icon of the build is served without asking who wants it. Each one read the session and wrote the shared rate limit, for a file already in memory, and answered 500 when either failed: its island stayed dead. The `assets` limit is counted in each process's memory now, by address and no longer by signed-in person. Behind a proxy, set `TRUSTED_PROXY_HOPS`, or all visitors share one allowance. A route of yours that reads nothing can say `rateLimitScope: 'process'` too (#1934).

### Fixed

- `@ultimat3/http`: a form that lands on another origin (a payment page, an identity provider, an OAuth client) arrives there when the browser sends it itself: with scripts off, or pressed before the client router has loaded. The baseline `form-action 'self'` stopped the redirect after the action had run, and the person saw nothing happen. The answer is now a page of your origin, `/_x/leave`, that leads on. In a test, the `Location` of such a post is that page and no longer the target (#1938).
- `@ultimat3/ui`: the control that Tab moves to is no longer behind a bar. A browser scrolls to it only when it is outside the window, so focus went on behind `AppShell`'s sticky header, its bottom bar and a selection's bar, where nobody saw it (WCAG 2.2, 2.4.11). `reset.scss` sets `scroll-padding-block` from what each bar takes; a link to a heading stops clear of the header too. For a bar of your own, set `--edge-selection` on `html`.
