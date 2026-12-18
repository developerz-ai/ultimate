### Fixed

- The `@ultimat3/core` barrel loads in a browser-only bundle (Vite, Tauri) with no shim: nothing calls `node:path` at module load.
- An app Sass member that clashes with a ui token, through `@forward` or `@use … as *`, is one `X_SASS_MEMBER_CLASH` naming both definitions and the edit. It replaces one `X_PRERENDER_FAILED` per page.
- `openapi.json` keeps every method when a query and actions share a path; a true clash is `X_OPENAPI_METHOD_CLASH`.
- `x g job` targets a queue the app's worker serves. `budgets` rebuilds stale stats, the lockfile and `app.config.ts` included, before measuring.
- Shipped guards anchor findings at `path:line`. False positives fixed:
  - `raw-colour`: `tan()`, `url(#id)`;
  - `untranslated-string`: `<code>`, `<pre>`, `<kbd>`, `<samp>`, entities;
  - `native-confirm`: a method named `confirm`.
- `x g sign-in --oidc`'s boot guard judges only the env it is handed.
- `NatsTransport.close()` closes a dial that is asserting the presence bucket and waits for it (bounded). A dial landing after close closes itself.
- `serveApp({ role })` passes the resolved `ROLE` to the app.
- Test files that reach a database get a 20 s default deadline in every file; before, a preload `setDefaultTimeout` reached only the first file on Bun 1.4.5. Each run's storage folder (`ULTIMATE_TEST_STORAGE_ROOT`) is removed after the run, and the built-in storage disk writes there under test.
- `pr-ready` reads every review, not the last 100, and counts an unreported required status as unfinished.
- **Two apps on one NATS account no longer receive each other's change feed.** Every framework subject on NATS (change feed, channels, device claims, `x.cache.invalidate`) names its app (`x.app.<app>.…`), and presence keys start with it. A rolling deploy bridges old and new nodes through 32.x (`NATS_LEGACY_SUBJECTS`, default on).
- A NATS client whose parser loses the protocol framing reconnects at once, logging one coded line with no payload bytes, instead of sitting unread until the next ping (up to 20 s).
- The shipped `state-colour` guard no longer loops forever on a Sass sheet with a nested interpolation (`#{t.role('c-#{$n}')}`) or an unclosed quote. It hung the `boundaries` step at 100% CPU with no heartbeat (#1775).
