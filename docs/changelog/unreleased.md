# Unreleased

### Fixed

- `@ultimat3/cli`: a test helper under `packages/db/src` is no longer part of the schema. The `drift` step asked for `x db gen` when one was added or edited, and the re-recorded hash then collided with every open branch that brought a migration. Left out are `*.fixture.ts`, `*-fixture.ts` and a folder called `testing/`, as `*.test.ts` was before. A seed or SQL kept as text there still counts. Nothing to do on the upgrade: a hash recorded before stays valid. The first edit of such a helper may ask for `x db gen` once more, unless a migration was generated since (#1949).

### Added

- `@ultimat3/cli`: `runVerify()` takes `withinMs`, all the time the run has. A step that hangs, or crawls on a slow machine, is stopped inside it and named with its test file, where a CI job that ends first names nothing.
- `@ultimat3/mcp`: `mcpOAuthClient().exchange` takes the callback's `iss` as a third argument, and `begin` keeps the issuer in the handshake. An answer from another authorization server than the one the person was sent to is refused before the code goes anywhere (RFC 9207). Pass `{ iss: url.searchParams.get('iss') }`; left out, nothing is judged, as before. `mcpIssuerMatches(handshake, iss)` is the check alone.
- `@ultimat3/render`: an island whose script did not arrive asks for it once more by itself, one to three seconds later, and waits as long as a `retry-after` says. A command palette or a toast region has nothing to press, so it stayed dead until a reload. The hydration runtime is smaller all the same: 2,163 B for `idle`, 34 B less than in 33.3.0. Chrome before 156 and Firefox before 155 remember a module that failed, so there only a reload helps.
- `@ultimat3/ui`: `ConfirmDialog` takes `confirmContent`, an element its confirm button shows in place of `confirmLabel`. The words can follow a choice in the dialog, a ticked box for one, with a `:has(:checked)` rule and no script. The text that shows is the button's name; `confirmLabel` stays required.

### Fixed

- `@ultimat3/cli`: the `lint` and `typecheck` steps, and `verify.run` with `fix` over MCP, run a Biome and a compiler that are installed, or nothing. In an app with no install they asked npm for packages named `biome` and `tsc`, which are other people's. A tool that is missing is said to be missing, and the fix is `bun install`.
- `@ultimat3/testing`: `acquireWorkerDatabase` and its `drop()` remove only a database that carries the framework's own mark, or a clone of its own that was never opened. Before, a database that merely had a worker's name was dropped with its sessions. Now that is `X_TEST_DB_NOT_OURS`, and the database stays. **After the upgrade a clone that a killed run of 33.3.0 or older left behind is refused as well**, because it has no mark: the fix names the line that drops it, once per worker (#1962).
- `@ultimat3/testing`, `@ultimat3/cli`: `?dbname=` or `?database=` in `TEST_DATABASE_URL` no longer puts every test worker, or the scratch database of `x db gen`, into the database it names. With `database.rowSecurity`, `?user=` and `?password=` no longer replace the role the tests are served as (#1961).

### Changed

- `@ultimat3/db`, `@ultimat3/cli`: a migration's `.snapshot.json` holds only the tables its migration changed, and names the migration it was generated after. It held the whole schema: in an app with 11,000 lines of it, one new column now takes 135. Files on disk stay valid, and the first new one goes on from the last of them with nothing to run. `x db gen --merge-fork` changes two lines of it, as a rule. An older snapshot edited by hand is named now, by `drift`, `x db gen` and `x doctor`: `X_MIGRATION_SNAPSHOT_EDITED`. A tool of your own that reads these files takes the whole schema from `readMigrations()` or `snapshotStates()`. An older release takes a new file for a missing one (`X_MIGRATION_SNAPSHOT_MISSING`) and offers to delete the migration: run `bun install` after merging the upgrade, and delete nothing. The file's first line, `"needs"`, says so too. A branch still on the older release writes whole files, which stay valid (#1937).
- `@ultimat3/cli`, `@ultimat3/http`: a script, a stylesheet or an icon of the build is served without asking who wants it. Each one read the session and wrote the shared rate limit, for a file already in memory, and answered 500 when either failed: its island stayed dead. The `assets` limit is counted in each process's memory now, by address and no longer by signed-in person. Behind a proxy, set `TRUSTED_PROXY_HOPS`, or all visitors share one allowance. A route of yours that reads nothing can say `rateLimitScope: 'process'` too (#1934).
- `@ultimat3/realtime`, `@ultimat3/cli`: an app that queues no write no longer downloads the offline outbox. Its page boot is 77.0 kB where it was 96.1 kB (gzip 26 and 33). The build decides it, from the code of the app's islands: one `useMutation`, `useOutbox` or `useRefusedWrites` anywhere, also in a package, and every page keeps the outbox. So does an app whose islands load code the build did not make. A write an earlier build of the app left on a visitor's disk is still sent: the page fetches the outbox for it (#1965).

### Fixed

- `@ultimat3/http`: a form that lands on another origin (a payment page, an identity provider, an OAuth client) arrives there when the browser sends it itself: with scripts off, or pressed before the client router has loaded. The baseline `form-action 'self'` stopped the redirect after the action had run, and the person saw nothing happen. The answer is now a page of your origin, `/_x/leave`, that leads on. In a test, the `Location` of such a post is that page and no longer the target (#1938).
- `@ultimat3/ui`: the control that Tab moves to is no longer behind a bar. A browser scrolls to it only when it is outside the window, so focus went on behind `AppShell`'s sticky header, its bottom bar and a selection's bar, where nobody saw it (WCAG 2.2, 2.4.11). `reset.scss` sets `scroll-padding-block` from what each bar takes; a link to a heading stops clear of the header too. For a bar of your own, set `--edge-selection` on `html`.
- `@ultimat3/cli`: a command the CLI prints runs where it is pasted. Outside a directory with this framework installed, `bunx x` is an unrelated npm package named `x`, and the machine queue's `(bunx x heavy status)` said it in every repository. A `fix:`, a hint and a next step now say `bunx x …` only where an install links this CLI, else the running CLI by its full path; a wrapper that sets `ULTIMATE_CLI_COMMAND` is named instead. The lines that said `bunx biome` and `bunx tsc`, two more names of other packages, are gone too (#1922).
- `@ultimat3/cli`: a fix rendered twice, as by `x verify merge`, no longer says `bunx bunx x` for a command in brackets (#1967).
- `@ultimat3/mcp`: `errors.explain` spells its fix as every other answer does, `bunx x …` in an app.
- `@ultimat3/mcp`: `mcpOAuthClient().exchange` takes the callback's `iss`, and `begin` keeps the issuer in the handshake. An answer from another authorization server than the one the person was sent to is refused before the code goes anywhere (RFC 9207). Pass `iss: url.searchParams.get('iss')`; left out, nothing is judged, as before. `mcpIssuerMatches(handshake, iss)` is the check alone.

### Changed

- **BREAKING — (#1)** `@ultimat3/mcp`: `McpOAuthClient.exchange` takes `iss` from the callback. Pass `iss: url.searchParams.get('iss')` to keep the issuer check against the authorization server the person was sent to (RFC 9207); left out, an answer from another server is no longer refused before the code goes anywhere.

### Fixed

- `@ultimat3/realtime`: `deviceSocket().request()` offline errors now carry a `delivered` flag so callers can tell an unreachable device from one that may have run the request, without matching on cause prose (#1897).
