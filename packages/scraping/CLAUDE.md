# @ultimat3/scraping — boundary

Tier 4. May import tiers 0-3. Never sideways, never upward.

| Rule | Detail |
|---|---|
| Exports | `src/index.ts`, explicit, no `export *` — and complete enough that a third party implements `ScrapeDriver` from it alone. A driver author needing a deep import means the seam is not a seam |
| Errors | `src/errors.ts` owns the codes and their **retry classification**; `src/error-throws.ts` owns one constructor per failure mode, `src/error-throws-session.ts` the session ones (the first file is at its size ceiling) |
| Files | one responsibility each, tests beside the source |
| Dependencies | `@ultimat3/action` (`pdf()`, a factory over `action`), `@ultimat3/core`, `@ultimat3/jobs`, `@ultimat3/schema`, `@ultimat3/storage`, `@ultimat3/time` (`parseDuration`); `@ultimat3/policy` for tests only. **No third-party runtime dependency at all** |
| Entry points | `.`, `./adapter` (the `scrapeDriver` port), `./cdp` (the raw-CDP launcher and connection — `cdp.ts`, imports `core` only, so `@ultimat3/testing`'s barrel and `x shot` load nothing else for it) |
| Opt-in suite | `session.job.test.ts` — the pg driver and the stored event bus on a real Postgres (`TEST_DATABASE_URL`, its own database), a second OS process publishing the answer. Skips without the env. No `@ultimat3/db` here, so its `PgExecutor` is `Bun.SQL` with `prepare: false` and a hand-written array literal |

Commands: `bun test ./packages/scraping/` from the repo root, `bunx tsc --noEmit -p tsconfig.json`.

Public docs: [`wiki/Scraping.md`](../../wiki/Scraping.md) — the only public surface. A capability this file
claims and that page does not carry is a capability an app author cannot find.

## Tier 4, its floor

`jobs` is tier 3, so tier 4 is the lowest its imports allow, and it sits there. It sat at 5 to
reserve room for `recover: 'agent'` to import `@ultimat3/ai`; 26.0.0 deleted that variant (#709). A
recover hook is a function — one that asks a model is the app's own, wrapping `llm()` (axiom 8).

`@ultimat3/testing` (tier 5) imports `./cdp`, downward; nothing at tier 4 imports it, so no sideways edge exists.

## The raw-CDP launcher lives here since 31.0.0

`pdf()` prints at RUNTIME, and a runtime package cannot import a test one. `cdp-error-codes.ts`
registers the four `X_CDP_*` codes. Raw CDP, no puppeteer type.

## puppeteer-core is NOT a dependency

`docs/idea/18-build-vs-wrap.md` permits a library at a driver/transport seam only. This package
goes one step further and takes **no** dependency: `cdp-port.ts` declares the library's shape
structurally, and the app passes its own `puppeteer` in (`localBrowser({ launcher: puppeteer })`)
— the same shape as `s3Driver({ client })` taking an `S3ClientLike`.

Neither driver rides Bun's WebSocket client (#1410): `localBrowser` forces `pipe: true`,
`remoteBrowser` hands `connect({ transport })` (`cdp-socket.ts`) and refuses connection options.
Raw `cdpConnect` still does.

**No puppeteer type may appear outside `cdp-*.ts` and `driver-cdp.ts`.** `ScrapePage`, `ScrapeTarget` and `ScrapeDriver` are the
vocabulary, and a `Page`, `ElementHandle` or `CDPSession` reaching them makes the seam decorative.

## NEVER `mock.module('puppeteer-core')`

It leaks into concurrently running test files. Inject the launcher: `cdp-fake.ts`'s
`fakeCdpLauncher()` is a value (`driver-parity.test.ts`).

## The rules this package enforces on itself

| Rule | Enforced by |
|---|---|
| no wait outside `clock.ts` | `clock-discipline.test.ts` scans `src/*.ts` for `setTimeout`/`setInterval`/`Bun.sleep`. `http.ts` and `robots-fetch.ts` are pinned as the exceptions — the two files that dial `fetch`, one `AbortSignal.timeout` each. The exemption covers `AbortSignal.timeout` only; a real timer in either still offends. The raw-CDP launcher's files and `cdp-socket.ts` are pinned BY NAME (`PROCESS_DEADLINE_FILES`): their deadlines are on a child Chrome or a socket, the OS's time |
| a PDF is the app's own route, never an error page | `pdf()` (`pdf-action.ts`) joins `route()` onto the origin and refuses anything that leaves it (`X_SCRAPE_PDF_ROUTE_INVALID`); `pdf-render.ts` reads the document's status after `load` + `document.fonts.ready` and refuses 4xx/5xx (`X_SCRAPE_PDF_ROUTE_FAILED`), and closes the browser it launched in a `finally` (`pdf-render.test.ts`, `pdf-action.test.ts`). At most `maxConcurrent` browsers live per renderer (`pdf-slots.ts`, queue bounded, `X_SCRAPE_PDF_BUSY`), the request's signal kills its own, and `pdf-fence.ts` sends headers to the route's origin only and blocks every other origin (`pdf-render-slots.test.ts`, `pdf-render-fence.test.ts`) |
| the fake never drifts from the real driver | `driver-parity.test.ts` runs one suite against `fake`, `fixture` and the puppeteer path, and pins the one honest divergence (no layout engine offline, so no box and no hit-target) |
| an unrecorded request throws | `html-target.ts` and `http-recorded.ts`. **One request escapes: the robots read** (the gate is built in `scrape-run.ts`, blind to the driver). Under `bun test` the sealed network refuses it: unreachable, so `X_SCRAPE_ROBOTS_DISALLOWED`. Declare `robots: { ignore: '<reason>' }` on an offline scrape → `wiki/Known-Gaps.md` |
| `allowHosts` is enforced, never advisory | `intercept.ts` is the single decision, asked by every driver AND by the HTTP leg, before a byte leaves. The CDP driver asks it at the BROWSER too (`armBrowser`: `Fetch` on `browser.target()`), so a popup is screened (`cdp-arm-targets.test.ts`). A wildcard-admitted name is resolved and pinned on the HTTP leg and robots read (`pinned-host.ts`), and screened on the browser leg (`browser-dial.ts`). What interception never sees, a WebSocket and a `speculationrules` load, a LAUNCHED browser is told at its resolver (`host-resolver-rules.ts`, `.e2e.test.ts`). Open: rebinding, `'*'`, a remote or proxied browser (`wiki/Known-Gaps.md`) |
| `fetch` is handed web addresses only | `pinned-host.ts` `isFetchedScheme`: Bun's opens `s3://` with the worker's own keys, and a site's redirect read the app's bucket (`http-redirect-follow.test.ts`) |
| a REDIRECT is a request nobody screened, so this leg follows it itself | `http.ts` sends `redirect: 'manual'` and walks the chain (`http-redirect.ts`), re-asking `interceptVerdict`, `RobotsGate.assertAllowed`, `pace` and `cookieHeaderFor` for **every** hop, bounded by `MAX_REDIRECT_HOPS` (`X_SCRAPE_REDIRECT_LOOP`, terminal); the ring carries the FINAL url. A caller's credential is dropped at the first cross-origin hop and stays dropped; only a `POST` is rewritten on `301`/`302` (`http-redirect-follow.test.ts`, `http-redirect.test.ts`) |
| a `javascript:` URL is refused, not treated as hostless | core's `host-rules.ts` `REFUSED_SCHEMES`. It runs in the current origin, and `javascript://api.test/%0a…` parses with hostname `api.test` (`host-rules.test.ts` in core) |
| the robots read is deadlined, capped and screened | `robots-fetch.ts` is the ONE default `/robots.txt` read: `redirect: 'manual'`, each hop asked of `allowHosts` (`MAX_ROBOTS_REDIRECTS`), with `DEFAULT_ROBOTS_TIMEOUT_MS`, `DEFAULT_ROBOTS_MAX_BYTES` and the session's proxy — a RESOLVER read from `ScrapeSession.proxy`, because the exit is resolved inside `driver.open()`, after the gate is built. `scrape-run.ts` supplies the page timeout and `ctx.signal`: the gate caches one promise per origin (`robots-fetch.test.ts`, `scrape-run.test.ts`, `driver-cdp.test.ts`) |
| the exit is the RUN's, and a driver that cannot dial it refuses | `scrape({ egress })` → `SessionInit.proxy`, which wins over a driver's own `proxy`. `driver-cdp.ts`'s `exitFor()` is the one precedence; the session REPORTS it (offline ones too, so the robots read leaves through it). A fixed `cdpUrl` handed a different exit, is `X_SCRAPE_EGRESS_UNSUPPORTED` (terminal) — never a silent dial of the driver's constant. Credentials never reach `--proxy-server`, which `launch-args.ts` appends AFTER the caller's args; a caller proxy switch is `X_SCRAPE_LAUNCH_ARGS_INVALID`. `cdp-proxy-auth.ts` answers a challenge whose source is the PROXY, never `page.authenticate()`: that sent them to any site saying 401 (`egress.test.ts`) |
| the exit is resolved in the WORKER, and a credential that rode the payload is refused | `egress(input, ctx)` is awaited in `runScrape` under the job's tenant. `credentialInPayload()` reads the exit's password against the run's own input — through `secret-scan.ts`'s `containsSecret`, every window compared whole, never `.includes(password)` (`bun run secret-compare`); a hit is `X_SCRAPE_EGRESS_IN_PAYLOAD`, **terminal**, thrown BEFORE `driver.open()`. Shorter than `MIN_REDACTABLE_LENGTH` is not checked (`scrape-service.test.ts`) |
| a rented browser is released EXACTLY once | `cdp-resolver.ts`'s `acquireCdp()` latches `release`. `remoteBrowser.open()` releases on every throw after the rental exists (`runScrape`'s `finally` cannot close a session `open()` never returned); `close()` quits the browser FIRST, then releases; neither can throw (`cdp-resolver.test.ts`) |
| a stored session is SEALED, and nothing else in the bucket is read | `storageSessionStore` writes `{ sealed }` through core's `seal()` (purpose `SESSION_SEAL_PURPOSE`) — never WebCrypto here (`scripts/seal-calls.ts`). `load()` resolves the key ring FIRST and outside every catch: no key is `X_SEAL_KEY_MISSING` before the browser opens, never "no session". An unsealed, unopenable or other-key record is BURNED — no migration, no legacy read — except `X_SEAL_KEY_UNKNOWN` (mid-rotation): skipped, kept; the record's own `key` is compared because the purpose is one constant (`session-seal.test.ts`) |
| a prompt wait keeps the session, and never suspends the run | `event-prompt.ts` polls `EventBus.find` in process; `step.waitForEvent` would end the attempt and close the browser. Between polls it calls `PromptRequest.keepAlive()` — one `page.count()` — so the wedge watchdog and a rented browser see activity. Only an answer published AFTER the ask is consumed (the run id is the same on every attempt); "after" is read on the bus's own clock (`bus.now()`), never the worker's. The answer is sealed with the EVENT NAME as purpose (`event-prompt.test.ts`, `session.job.test.ts`) |
| how a run ended reaches the app through the JOB's `onSettled`, never a second hook | `scrape()` wraps it: a live completion carries the `ScrapeReport`. Replays carry only its projected `usage`; a failed ending carries the last attempt's `usage`, kept by run id in `usage.ts` (`rememberFailedUsage` / `takeFailedUsage`, bounded at 256, taken on EVERY ending). Recorded only when the definition declares `onSettled` (`scrape-service.test.ts`) |
| a disk is a THUNK | `storageSessionStore(() => disk(…))` and `artifacts.storage` are read per call: a scrape is declared at module evaluation, the app's disks exist after `defineStorage()`. A driver value is a compile error |
| the clock is the PROCESS's unless the definition pins one | `definition.clock ?? ambientClock()` — core's `SleepClock`, none of this package's own (v31); a test swaps it with `installClock` (`@ultimat3/core/adapter`), core's `noWaitClock` for a run that waits on the test itself (`frozenClock()` runs a budget out in microtasks) |
| the driver is installed by the boot, never by the app | `installScrapeDriver` is on `@ultimat3/scraping/adapter` only (`adapter.test.ts`); the app names `scrapeDriver` in `apps/<app>/runtime.ts` |
| usage is counted where activity is reported | `SessionInit.usage` → `PageContext.usage` (`goto`), `HttpTransportInit.usage` / `RecordedHttpInit.usage` (one per hop, body bytes). `bytesIn` is the HTTP leg ONLY — the CDP port has no sizes. `browserCost` is parsed with `t.money` in `acquireCdp()` (`usage.test.ts`) |
| a remote robots pattern cannot stall the worker | `robots.ts`'s `patternMatches` WALKS the pattern, never compiles it: linear on a wildcard-dense rule (`robots.test.ts`) |
| robots is enforced on BOTH legs | `http-recorded.ts` has the gate (`http-recorded.test.ts`) |
| a page reached WITHOUT `goto()` is asked, and only warned about | `robots-watch.ts`, called by `cdp-arm.ts` (a tab's own document, per redirect hop) and `html-target.ts`. Never awaited. The next major refuses (`robots-watch.test.ts`) |
| an offline page answers what a browser answers | `html-tree.ts` builds the standard's document; `html-pages-fixture.ts` is one table of elements and one of names put to it (`html-query.test.ts`, `html-a11y.test.ts`) and to a real Chrome (`real-chrome.e2e.test.ts`): a new rule is a row there |
| a session cookie reaches one host | `cookie-scope.ts`, RFC 6265 §5.1.3/§5.1.4, pinned in `cookie-scope.test.ts`. The jar is `browser.cookies()` — every domain the session touched — so the boundary is a dot in both directions: `evilbank.test` is not `bank.test`, and a host-only cookie is not a subdomain's. The HTTP leg's own `Set-Cookie` goes back INTO that jar, one call per cookie (`set-cookie.ts`, `driver-cdp-jar.test.ts`) |
| a launched browser is never orphaned | `driver-cdp.ts`'s `opened()` rolls back on a throw before the `WedgeGuard` (`driver-cdp.test.ts`). Its profile names its owner; the next launch removes a dead one's of the same boot and PID namespace, not a restarted container's (`profile-owner.ts`) |
| a stop ends the call in flight | `until-stopped.ts`: `goto`, `download`, the launch or attach itself (`stopped-open.test.ts`); a call made after it goes through, a sign-out (`stopped-run.test.ts`) |
| restored `localStorage` lands on its ORIGIN | `cdp-target.ts` defers the storage half to the first navigation that reaches `session.origin` (`cdp-target.test.ts`); `about:blank`, an error page and a sandboxed document have none: `NO_STORAGE`, never a throw |
| a capture's framing is decided ONCE, before any driver | `page-over-target.ts` calls `assertCaptureFraming`: `clip` + `fullPage`, a zero-area rectangle or a clip on a PDF is `X_SCRAPE_CAPTURE_INVALID`, **terminal**; the viewport is deliberately not checked (`capture-clip.ts`). So is a PDF layout (`pdfLayoutOf`). Offline drivers answer distinct bytes per rectangle and layout |
| a theme picture is taken by emulating the PREFERENCE, never by setting an attribute | `page.colorScheme(scheme)` → CDP `Emulation.setEmulatedMedia` (`color-scheme.ts`, `cdp-target.ts`): a component overwrites `data-theme` on mount (#338). ACCEPTED offline (different bytes per scheme). `'no-preference'` sends CDP's EMPTY feature list, a reset |
| which HTTP statuses the second leg may repeat is CORE's | `httpFailed` reads `isRetryableStatus` from `@ultimat3/core`, never a local table. A sub-400 non-ok keeps the code's registered `retryable` (`errors.test.ts`) |
| a frame verb reaches the FRAME | both targets build a frame target by SPREADING the parent's, so every document verb, `accessibility` included (`cdp-a11y-frame.ts`), is overridden (`driver-parity-frames.test.ts`: all three drivers, a parent and a frame with the SAME ids) |
| the browser's own keys are read, never refused by name | `browser-record.ts` is the one reader for a string map that came out of a browser (element `attrs`, `localStorage`), never `t.record()`, which refuses `constructor` and would refuse a whole `query()` over it. Null-prototype |
| a permanent refusal is never re-labelled retryable | `cdp-target.ts`'s `guard()` passes `X_VALIDATION_FAILED` and `X_SCRAPE_FRAME_OUT_OF_PROCESS` through and wraps everything else as `X_SCRAPE_BROWSER_UNREACHABLE`, never by `instanceof UltimateError`, which would unwrap a timeout raised on a dead socket (`cdp-target-surface.test.ts`) |
| an uncaught page exception is OBSERVED, and is not a crash | `pageerror` never reaches the `crashed` latch (`X_SCRAPE_PAGE_CRASHED`, terminal). `ScrapeTarget.pageErrors` is a REQUIRED ring, empty offline (`driver-parity.test.ts`); entries go through `pageErrorEntry()` (`rings.ts`) |
| a `Promise`-typed method REJECTS, never throws | `async` on both targets' `download()` and on `page-over-target.ts`'s forwards, so a third-party `ScrapeTarget` that throws synchronously still reaches the caller's `.catch()` |
| `page.url()` is the TARGET's, never a cached seed | `page-over-target.ts` spreads `...frame` and must override `url`: `packages/cli/src/shot-verdict.ts` gates `ok` on it (`driver-parity.test.ts`) |
| the fire ENDS the run | `watchdog.ts`: kill → `quit()` → abort, one teardown `shutdown()` shares; `guard()` prefers `CdpTargetInit.ended` (`X_SCRAPE_WEDGED`); each verb and `page.activity()` touch (`driver-cdp-wedge.test.ts`) |
| the watch loop is never floating | `void watch().catch(…)` ends the run with `X_SCRAPE_WATCHDOG_STOPPED` (**terminal**), never an unhandled rejection. The ceiling's own `clock.sleep` is caught too: `close()` runs in a `finally` and may never throw |
| a page being replaced is no dead browser | `document-replaced.ts`: `guard()` marks it (`meta.documentReplaced`), `page-over-target.ts` asks a READ again inside its budget; an act, `evaluate` included, is never repeated (`document-replaced.test.ts`) |
| a dialog is always answered | `dialogs.ts` decides; `cdp-dialogs.ts` answers the first page, `cdp-site-tabs.ts` a tab the site opened, over the browser's own session: the library has no page of it until its scripts ran. A launcher's own wins until `answerDialogs()` removes it (`dialogs.test.ts`, `real-chrome.e2e.test.ts`) |
| a file, a trigger, the front: per TAB | `cdp-tab-book.ts`: one record a tab. A corner is a row in `cdp-tab-book.test.ts` |
| new `ScrapeTarget` and `ScrapePage` members are OPTIONAL until a major | `popup`, `dialogs`, `answerDialogs` (33.5): an app's own compile; a callback gets `RunPage`: `asRunPage()` gives a page without them refusals (`scrape-run.test.ts`). Ours have every one (`port-complete.test.ts`) |
| a run's error carries no secret | `safe-failure.ts`, where it LEAVES the run, before `recover`: built AGAIN from redacted text, never cleaned (`safe-failure.test.ts`) |
| one failed run, one line | `scrape.failed`, with its `step`, a failed `open` too. `failure-level.ts`: a stop, read off the run's SIGNAL, is `info`; else the code's row in `failureLogLevels`, or `error` (`failure-level.test.ts`) |
| no port method of OUR two targets is refused | `port-complete.test.ts`, page and frame. `cdpTarget` checks the launcher's page/browser first (`cdp-complete.ts`, `X_SCRAPE_LAUNCHER_INCOMPLETE`); `CompleteLauncher` types the built-ins. `download()` is off the wire, byte-capped (`cdp-download*.ts`); offline `accessibility()` is HTML-AAM (`html-a11y.ts`), offline `offline()` fails navigations |
| Chrome is never needed for `bun test` | `fakeBrowser`/`fakePage` read markup (`html-*.ts`) |

## Every numeric bound here is screened, and `??` is not the screen — `As of 2026-08-26`

`NaN` is not nullish, so no `??` default fires for it, and `Math.min`/`max`/`floor` PROPAGATE it. `finiteOption`/`finiteCount` from `@ultimat3/core`
are the one form — never a local copy, `scripts/flight-copies.ts` — and
`bun run finite-bounds` is the ratchet. It cannot see a required option with no `??`, nor a value parsed from text (`page-timeout.ts`).

Measured: [`scraping-finite-bounds.md`](../../docs/history/scraping-finite-bounds.md).

**The floors are claims, each asserted.** `0` is legal where a caller means something by it: `page.waitFor({ timeout: 0 })` is one look and
no wait, `watchdog.graceMs: 0` declines the polite close, `auth.maxAge: 0` restores nothing,
`expect.minRows: 0` is the declaration this package asks a legitimately-zero scrape to write. A
SESSION default of `0` (`pageTimeout`, `fakePage({ timeoutMs })`) is refused, because it is every
wait and every navigation already out of time. `<file>-bounds.test.ts` beside each source holds both
sides, and flipping a floor turns exactly one of them red.

**Two comparisons fail closed instead** (this one, `http-recorded.ts`'s `recordedAt`): `restorableSession`'s
`age` comes from `found.savedAt`, which is a string in a bucket that `parseSessionState` only checks
is a string. `!(age <= limit)` and never `age > limit` — the same test for every finite age, the
opposite one for a `NaN`.

## Logging

Structured lines go through `ctx.logger` (core's `Logger`) — this package ships **call sites and a
field vocabulary, never a sink**. `ScrapeEventFields` is a CLOSED type, which is the mechanism that
keeps a session cookie out of a log line: there is no key to put one in. Secrets are additionally
boxed by core's `Secret`, and sessions are summarised by `sessionDigest()` — counts and an origin,
never a value.

## Secrets and sessions

- `secrets:` on the definition holds **names**; values are resolved in the worker, per attempt.
- A `Secret` typed into a page **taints** it: `screenshot()` and `pdf()` then refuse
  (`X_SCRAPE_SECRET_EXPOSED`). Pixels cannot be redacted after the fact; `page.html()` can, and is.
- A session is credential material: tenant-scoped key, never logged, never an artifact. The key is
  ALWAYS `sessionKeyFor({ scrape, tenant, discriminator })` — `auth.key` supplies the
  discriminator and never the whole key, or two tenants naming one account share one authenticated
  session, and a key that is also a storage path goes unsanitised (`scrape-run.test.ts`).
- **Each part of that key is ENCODED, never collapsed** — every segment is
  `<sanitised>.<16 hex of sha256(raw)>`: readable in a listing, injective for identity
  (`alice@corp.com` and `alice-corp.com` are two keys). `assertSafeKey` still refuses `..`.
- **`profileDir` in the `rm -f` fix goes through `renderFixShellArg`** (`As of 2026-09-06`).
  `X_SCRAPE_PROFILE_LOCKED` is the one line in this package that tells a reader to paste an `rm`,
  and the directory is the app's — `localBrowser({ profileDir })`, composed from a tenant id on a
  multi-tenant run — so a `$(…)` in it runs before `rm` does. A path a shell would read becomes
  `<the profile directory the cause names>`; the directory itself stays in the `cause`.
- **Values learned MID-RUN are redacted too**: `ScrapeSecrets.conceal(value)` adds to the same
  set `redactSecrets` reads (a module-private `WeakMap` — no way to read one back). Callers: a
  prompt answer (`scrapePrompt`), an `egress` URL's password (`runScrape`, and `exitFor()` for a
  driver's own `proxy`), every credential-bearing part of a CDP URL (`remoteBrowser`).
  `url-secrets.ts` is the one split of a URL into what may be printed (`endpointLabel`: scheme and
  host) and what may not (`urlSecretValues`: credential-shaped query values and path segments only). `X_SCRAPE_CDP_ATTACH_FAILED` prints the label for a
  fixed URL as for a resolved one, and cuts those values out of the launcher's own message
  (`cdp-redaction.test.ts`).
- **Redaction is by VALUE, both sides read as an address, HTML and JSON (`secret-spellings.ts`), on five surfaces, each with a caller**: `safeHtml`,
  `safeConsole`, `safeNetwork`, `safePageErrors`, `safeDialogs`, plus `X_SCRAPE_HTTP_FAILED`'s cause (redacted at
  its throw site; `HttpTransportInit.secrets` / `RecordedHttpInit.secrets` carry the bag), and the error a run ends with. Not
  redacted, deliberately: an error the body caught itself, values shorter than
  `MIN_REDACTABLE_LENGTH`, and pixels — which is why a typed secret TAINTS the page.
- Burn and tombstone compare a `version` first: another run's newer record is kept; a failed post-login save is logged, not fatal (`session-race.test.ts`).
- The refusal tombstone is read BEFORE `reuse` is honoured: `reuse: false` means "do not restore
  this session", never "present the rejected credential again" (`auth.ts`).
- `X_SCRAPE_AUTH_FAILED` is registered `terminal`, so `executeJob` dead-letters it on the attempt
  that threw it (`packages/jobs/src/retry-classification.ts` — `nextRetryForError`). It ALSO writes
  a refusal into the session record, which is a different distance: `restorableSession()` reads it
  before `driver.open()`, so a replay or a manual requeue refuses without spending a browser, a CDP
  attach or a request. The classification makes it terminal; the tombstone makes it cheap.
- The classification is load-bearing, not documentation: `classifyThrown` honours a `terminal` only
  for a code that is REGISTERED, so every owned code goes through `registerErrorRetry` in
  `errors.ts` — `errors.test.ts` fails if one is added without a classification.

Why each rule above is shaped the way it is: [`docs/history/scraping.md`](../../docs/history/scraping.md).
