# Unreleased

### Fixed

- `@ultimat3/cli`: a test helper under `packages/db/src` is no longer part of the schema. The `drift` step asked for `x db gen` when one was added or edited, and the re-recorded hash then collided with every open branch that brought a migration. Left out are `*.fixture.ts`, `*-fixture.ts` and a folder called `testing/`, as `*.test.ts` was before. A seed or SQL kept as text there still counts. Nothing to do on the upgrade: a hash recorded before stays valid. The first edit of such a helper may ask for `x db gen` once more, unless a migration was generated since (#1949).

### Added

- `@ultimat3/cli`: `runVerify()` takes `withinMs`, all the time the run has. A step that hangs, or crawls on a slow machine, is stopped inside it and named with its test file, where a CI job that ends first names nothing.
- `@ultimat3/mcp`: `mcpOAuthClient().exchange` takes the callback's `iss` as a third argument, and `begin` keeps the issuer in the handshake. An answer from another authorization server than the one the person was sent to is refused before the code goes anywhere (RFC 9207). Pass `{ iss: url.searchParams.get('iss') }`; left out, nothing is judged, as before. `mcpIssuerMatches(handshake, iss)` is the check alone.
- `@ultimat3/render`: an island whose script did not arrive asks for it again by itself, one to three seconds later, and waits as long as a `retry-after` says. While nobody answers, or a `5xx` does, it looks again after twice as long each time, up to 16 to 48 s, so an island a deploy cut off comes back with the server; a page asks once for each script, however many islands wait for it. A script that is gone for good leaves its status in the mark, `data-x-failed="404"`, for a stylesheet to answer. A command palette or a toast region has nothing to press, so it stayed dead until a reload. The hydration runtime is 2,284 B for `idle`, 87 B more than in 33.3.0. Chrome before 156 and Firefox before 155 remember a module that failed, so there only a reload helps.
- `@ultimat3/ui`: `ConfirmDialog` takes `confirmContent`, an element its confirm button shows in place of `confirmLabel`. The words can follow a choice in the dialog, a ticked box for one, with a `:has(:checked)` rule and no script. The text that shows is the button's name; `confirmLabel` stays required.

### Fixed

- `@ultimat3/cli`: the `lint` and `typecheck` steps, and `verify.run` with `fix` over MCP, run a Biome and a compiler that are installed, or nothing. In an app with no install they asked npm for packages named `biome` and `tsc`, which are other people's. A tool that is missing is said to be missing, and the fix is `bun install`.

### Changed

- `@ultimat3/cli`, `@ultimat3/http`: a script, a stylesheet or an icon of the build is served without asking who wants it. Each one read the session and wrote the shared rate limit, for a file already in memory, and answered 500 when either failed: its island stayed dead. The `assets` limit is counted in each process's memory now, by address and no longer by signed-in person. Behind a proxy, set `TRUSTED_PROXY_HOPS`, or all visitors share one allowance. A route of yours that reads nothing can say `rateLimitScope: 'process'` too (#1934).

### Fixed

- `@ultimat3/http`: a form that lands on another origin (a payment page, an identity provider, an OAuth client) arrives there when the browser sends it itself: with scripts off, or pressed before the client router has loaded. The baseline `form-action 'self'` stopped the redirect after the action had run, and the person saw nothing happen. The answer is now a page of your origin, `/_x/leave`, that leads on. In a test, the `Location` of such a post is that page and no longer the target (#1938).
- `@ultimat3/ui`: the control that Tab moves to is no longer behind a bar. A browser scrolls to it only when it is outside the window, so focus went on behind `AppShell`'s sticky header, its bottom bar and a selection's bar, where nobody saw it (WCAG 2.2, 2.4.11). `reset.scss` sets `scroll-padding-block` from what each bar takes; a link to a heading stops clear of the header too. For a bar of your own, set `--edge-selection` on `html`.
- `@ultimat3/pwa`: a page can ask the service worker which build the server answered with last. The worker says `AppUpdateAvailable` once, when it takes over, so a banner that mounted later never offered the reload. Post `{ type: APP_UPDATE_MESSAGE }` to `navigator.serviceWorker.controller` when the banner mounts, after its `message` listener: the answer is the same message, to this page alone.
- `@ultimat3/cli`: a command the CLI prints runs where it is pasted. Outside a directory with this framework installed, `bunx x` is an unrelated npm package named `x`, and the machine queue's `(bunx x heavy status)` said it in every repository. A `fix:`, a hint and a next step now say `bunx x …` only where an install links this CLI, else the running CLI by its full path; a wrapper that sets `ULTIMATE_CLI_COMMAND` is named instead. The lines that said `bunx biome` and `bunx tsc`, two more names of other packages, are gone too (#1922).
- `@ultimat3/cli`: a fix rendered twice, as by `x verify merge`, no longer says `bunx bunx x` for a command in brackets (#1967).
- `@ultimat3/mcp`: `errors.explain` spells its fix as every other answer does, `bunx x …` in an app.
