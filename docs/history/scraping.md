# @ultimat3/scraping — history

The reasoning moved out of [`packages/scraping/CLAUDE.md`](../../packages/scraping/CLAUDE.md) (plan 101,
slice 17 f, `As of 2026-09-23`), verbatim and under its original headings. A record of why, never
a current fact: the rules that still hold are in that file, and where the two disagree it wins.

## Tier 5, and why not lower

The cost is real and worth stating: `cli` is also tier 5, so a CLI command that drives a browser
needs a declared `cli -> scraping` edge in `scripts/lib/tiers.ts`. **Declared 2026-08-21**, when
`x shot` became its first importer.

Moving this package down to 4 was considered at that point and refused, which is the decision this
section exists to survive: tier 4 is what today's imports allow, so the move would have deleted the
exception line — but it would also have foreclosed `recover: 'agent'`, and a table with one fewer
line is not worth a capability. The reasoning that retired `admin -> ui` does not transfer: `ui` was
at 5 by accident, this package is at 5 on purpose.


## The rules this package enforces on itself

| Rule | Enforced by |
|---|---|
| no wait outside `clock.ts` | `clock-discipline.test.ts` scans `src/*.ts` for `setTimeout`/`setInterval`/`Bun.sleep`. `http.ts` and `robots-fetch.ts` are pinned as the exceptions — the two files that dial the platform's `fetch`, each for one `AbortSignal.timeout` handed to it. The exemption covers `AbortSignal.timeout` only; a real timer in either still offends |
| the fake never drifts from the real driver | `driver-parity.test.ts` runs one suite against `fake`, `fixture` and the puppeteer path, and pins the one honest divergence (no layout engine offline, so no box and no hit-target) |
| an unrecorded request throws | `html-target.ts` and `http-recorded.ts` — an offline driver that fell through to the network would make a green suite secretly live. **One request escapes this and it is the robots read**: `fakeBrowser`/`fixtureBrowser` under the default `robots: 'obey'` fires a real `fetch` at `https://<host>/robots.txt` before the first navigation, because the gate is built in `scrape-run.ts` and knows nothing about which driver `open()` will be. Measured 2026-08-19: one egress per origin per run, and under `bun test` the sealed network's refusal is swallowed by `robotsFetcher`'s `catch { return undefined }` — which the gate reads as "no restrictions". Green either way, which is the whole problem. Declare `robots: { ignore: '<reason>' }` on an offline scrape → `wiki/Known-Gaps.md` |
| `allowHosts` is enforced, never advisory | `intercept.ts` is the single decision, asked by every driver AND by the HTTP leg, before a byte leaves |
| a REDIRECT is a request nobody screened, so this leg follows it itself | `http.ts` sends `redirect: 'manual'` and walks the chain hop by hop (`http-redirect.ts`), re-asking `interceptVerdict`, `RobotsGate.assertAllowed`, `pace` and `cookieHeaderFor` for **every** hop, bounded by `MAX_REDIRECT_HOPS` (`X_SCRAPE_REDIRECT_LOOP`, terminal). Until 2026-09 the call carried the platform default: an allow-listed endpoint answering `302 → http://169.254.169.254/…` read the metadata service THROUGH the allow list, the gates having all been asked about the URL the caller wrote — and `res.url`, `network.push` and the robots read all named that URL, so nothing in the run said where the body came from. `responseOver` and the ring now carry the FINAL url. The CDP leg never had the hole, because interception fires per hop there, and this file's header claims parity with it (`http.test.ts`). **Two halves of that takeover were the platform's and had to be re-performed here, `As of 2026-09-06`:** a credential the caller set is dropped at the first CROSS-ORIGIN hop and stays dropped for the rest of the chain (`authorization`, `proxy-authorization`, a hand-written `cookie` — the fetch standard DELETES the header rather than re-deciding, so `A -> B -> A` does not hand the bearer back), and a `301`/`302` rewrites a `POST` and nothing else — "everything but GET/HEAD loses its body" turned a `PUT` into a bodyless `GET`, which is the caller's write silently not happening, answered 200 by a URL that stored nothing (`http-redirect-follow.test.ts`, `http-redirect.test.ts`) |
| a `javascript:` URL is refused, not treated as hostless | `hosts.ts`'s `REFUSED_SCHEMES`. It shared a line with `about:`/`data:`/`blob:` — all four have no host, and that is the whole resemblance: the other three are inert content, this one executes in the current document's origin with the session's cookies. Deleting it from the hostless set is NOT sufficient on its own, which is what the test pins: `javascript:` is not a special scheme, so `javascript://api.test/%0afetch('/admin')` parses with hostname `api.test` and an allow list naming that host would have MATCHED it (`hosts.test.ts`) |
| the robots read is deadlined and capped | `robots-fetch.ts` is the ONE default `/robots.txt` read, with `DEFAULT_ROBOTS_TIMEOUT_MS`, `DEFAULT_ROBOTS_MAX_BYTES` and the session's proxy when there is one (`robots-fetch.test.ts`). The proxy is a RESOLVER, not a string, and `ScrapeSession.proxy` is where it comes from: the gate is an argument to `driver.open()` while the exit is a driver option resolved inside it, so a value passed at construction could only ever be the one nobody has yet — the read left from the worker's IP while every page load left through the proxy, and an origin reachable ONLY through the proxy read as "no robots.txt", which is allow-everything (`scrape-run.test.ts`, `driver-cdp.test.ts`). `timeoutMs`, `signal` and `proxy` are each independently optional; the deadline and the cap are not. `scrape-run.ts` supplies the run's page timeout and `ctx.signal` — the gate caches one promise per origin, so a read with no deadline parks every later navigation to that origin where `ctx.signal` cannot reach it |
| the exit is a DRIVER option, and `SessionInit.proxy` is a lie | `driver.ts:30` declares `proxy?: string` with the comment "BOTH transports dial through it" and **nothing dials through it**: `scrape-run.ts:103` builds the whole `SessionInit` without the key, `driver-cdp.ts` reads its own `options.proxy` (explicitly, `// options.proxy and not init.proxy`), and the fake and fixture drivers read neither. Setting it changes no exit IP. It is the same shape as the robots read the proxy resolver just closed, one field over — the seam declares a capability the only caller never passes. Pass `localBrowser({ proxy })` / `remoteBrowser({ proxy })` and read `ScrapeSession.proxy` back → `wiki/Known-Gaps.md` **Closed `As of 2026-10-01` (plan 101 slice 12):** `scrape({ egress: (input, ctx) => … })` is resolved in the worker and reaches the driver as `SessionInit.proxy`, which now wins over the driver's own `proxy` in `localBrowser`, the HTTP leg and the robots read; a fixed `cdpUrl` handed a different exit is `X_SCRAPE_EGRESS_UNSUPPORTED`. The paragraph before this sentence is the record of the defect, kept as written |
| a remote robots pattern cannot stall the worker | `robots.ts`'s `patternMatches` WALKS the pattern (`*` and `$`, no compilation), so a wildcard-dense rule from a scraped site is linear instead of catastrophic backtracking on the worker's only thread (`robots.test.ts` pins the walk against the compiled oracle it replaced, plus a deadline assertion) |
| robots is enforced on BOTH legs | `http-recorded.ts` takes the gate too (`http-recorded.test.ts`) — the offline leg is the one every test runs, so a `Disallow:`ed endpoint that only the live leg refuses is a rule no suite can see |
| a session cookie reaches one host | `cookie-scope.ts`, RFC 6265 §5.1.3/§5.1.4, pinned in `cookie-scope.test.ts`. The jar is `browser.cookies()` — every domain the session touched — so the boundary is a dot in both directions: `evilbank.test` is not `bank.test`, and a host-only cookie is not a subdomain's |
| a launched browser is never orphaned | `driver-cdp.ts`'s `opened()` rolls back with `browser.close()` on any throw between the launch and the `WedgeGuard` (`driver-cdp.test.ts`) — `runScrape`'s `finally` cannot close a session `open()` never returned |
| restored `localStorage` lands on its ORIGIN | `cdp-target.ts` defers the storage half to the first navigation that reaches `session.origin` (`cdp-target.test.ts`); `restore()` runs on `about:blank`, which has no storage to write to and is not the site |
| a capture's framing is decided ONCE, before any driver | `page-over-target.ts` calls `assertCaptureFraming` — the single constructor of a capture request — so `cdp-target.ts` and `html-target.ts` cannot disagree about `clip` + `fullPage`, a zero-area rectangle or a clip on a PDF. Every one of those is `X_SCRAPE_CAPTURE_INVALID`, **terminal**: the rectangle is the caller's own literal and attempt 2 passes the identical one. What is deliberately NOT checked is the viewport — nothing in `src/` sets or reads one, so the answer would cost a round trip and would refuse the below-the-fold component the crop exists for (`capture-clip.ts`). The offline drivers answer different deterministic bytes per rectangle, because CI has no Chrome and a fake that ignored the clip would let a driver that drops it pass every test |
| a theme picture is taken by emulating the PREFERENCE, never by setting an attribute | `page.colorScheme(scheme)` → `ScrapeTarget.setColorScheme` → CDP `Emulation.setEmulatedMedia`'s `prefers-color-scheme` (`color-scheme.ts`, `cdp-target.ts`). Setting `data-theme` on the document models the OUTCOME of a theme decision and the component owns that: one resolving `'system'` deletes or overwrites the attribute on mount, AFTER the document is parsed, so the harness is silently overruled. Measured on `examples/dummy` (#338) — `x shot --island` photographed every state in both themes and `<state>-light.png` and `<state>-dark.png` came back BYTE-IDENTICAL, same md5, out of two addresses that really did serve `data-theme="light"` and `data-theme="dark"`. REQUIRED on `ScrapeTarget` where `CdpPageLike.emulateMediaFeatures` is optional, for `setOfflineMode`'s reason, and the launcher without it is `X_NOT_IMPLEMENTED` by name. **ACCEPTED offline where `setOfflineMode` is REFUSED**, which is the one asymmetry between them: an offline *assertion* is reachable on a driver that answers content, and a colour preference has none — the only thing it could be wrong about is a picture, so `html-target.ts` answers different deterministic bytes per scheme exactly as it already does per `clip`, and a fake returning one constant for both themes is what let the defect ship. `'no-preference'` is a CLEAR and not a third value — `colorSchemeFeatures` sends CDP's EMPTY feature list, its own reset, because an explicit `prefers-color-scheme: no-preference` is an OVERRIDE. Measured on Chrome 150 headless: the two are indistinguishable on a machine with no preference and diverge on one that has a real preference, where the override forces the light answer and the reset gives the machine's own back |
| which HTTP statuses the second leg may repeat is CORE's, never this package's | `error-throws.ts`'s `httpFailed` reads `isRetryableStatus` from `@ultimat3/core` — the framework's one table (`>= 500` plus 408, 409, 425, 429). This package shipped the FIFTH copy of it (`status !== 429`) and the copy had drifted: a 408, a 409 and a 425 were `terminal` here while `cache`, `mail` and `ai` called the same status retryable, and terminal is not a label — `nextRetryForError` dead-letters the run on the attempt that threw, so a scrape spent a five-attempt policy on one request timeout. The 4xx WINDOW stays local because it is the range the override speaks for: a sub-400 non-ok (a 304) keeps the code's registered `retryable` rather than earning an early dead letter from a table that never classified it (`errors.test.ts`) |
| a frame verb reaches the FRAME | `cdp-target.ts` and `html-target.ts` both build a frame target by SPREADING the parent's, so every verb nobody overrides silently acts on the parent document. `clear` was missed on the CDP side — `frame.fill()` emptied the parent's same-named field and merely APPENDED to the frame's, which is how an iframe'd SSO login submits `oldUserNEWUSER` — and all four act-verbs were missed offline, where ONE shared overlay meant a value typed into a frame read back out of `page.values()`. Fixed 2026-08-24; `driver-parity-frames.test.ts` drives `fill`, `type`, `select`, `click` and `query` through a frame on all three drivers, against a parent and a frame carrying the SAME ids, which is the only shape in which the defect is visible at all |
| the browser's own keys are read, never refused by name | `browser-record.ts` is the one reader for a string map that came out of a browser — element `attrs`, `localStorage`. `t.record()` refuses `__proto__`/`constructor`/`prototype`, right for a request body and wrong for a DOM: `<div constructor="Foo">` refused a whole `query()`, and `guard()` then re-labelled it `X_SCRAPE_BROWSER_UNREACHABLE`, registered RETRYABLE. Null-prototype for `headerRecord`'s reason |
| a permanent refusal is never re-labelled retryable | `cdp-target.ts`'s `guard()` passes `X_NOT_IMPLEMENTED` **and `X_VALIDATION_FAILED`** through — the first means "this build does not have the feature", which a browser cannot produce; the second means the browser ANSWERED and its answer did not match the shape this driver reads it with, and attempt five reads the same DOM. Everything else is wrapped as `X_SCRAPE_BROWSER_UNREACHABLE`. `instanceof UltimateError` is the naive version and is wrong: it would unwrap an `X_SCRAPE_TIMEOUT` raised while the socket was already dead, and that wrap is what makes a disconnect legible (`cdp-target-surface.test.ts` pins both sides). The half this package cannot close: `X_NOT_IMPLEMENTED` is core's code and nobody classifies it, so `classifyThrown` reads it as unclassified and the job's attempt count still governs — `registerErrorRetry({ X_NOT_IMPLEMENTED: 'terminal' })` belongs in `@ultimat3/core`, beside the code it names, not in a second package's table. **`X_VALIDATION_FAILED` is the identical open half**, one tier down in `@ultimat3/schema` |
| an uncaught page exception is OBSERVED, and is not a crash | `cdp-target.ts` subscribes to `pageerror` beside `console` and `request` — puppeteer's `PageEvent.PageError` ("an uncaught exception happens within the page"), which is NOT `PageEvent.Error` ("the page crashes") one line below it and must never reach `crashed`: that latch answers `X_SCRAPE_PAGE_CRASHED`, registered `terminal`, for a page that still renders. Until 2026-08-21 nothing in the package subscribed to it at all, so an island that threw was invisible to `page.console()` and to `x shot`'s verdict alike. `ScrapeTarget.pageErrors` is a REQUIRED ring — the offline target builds one and never pushes to it (`driver-parity.test.ts` pins the divergence: no JS engine offline), because an optional one would let a driver be silent about errors it can see. Entries go through `pageErrorEntry()` (`rings.ts`), which is what keeps a stack — the field that names the island — and truncates it at `MAX_PAGE_ERROR_CHARS` |
| a `Promise`-typed method REJECTS, never throws | `cdp-target.ts`'s `download()` returns `Promise.reject(…)`, `html-target.ts`'s is `async`, and `page-over-target.ts` forwards through an `async` method so a third-party `ScrapeTarget` that throws synchronously still reaches the caller's `.catch()`. A synchronous throw from a promise-typed method jumps over `page.download().catch(…)` entirely |
| `page.url()` is the TARGET's, never a cached seed | `page-over-target.ts` spreads `...frame` and must override `url` with it. `ScrapeFrame` resolves its target asynchronously while `url()` is synchronous, so a frame can only answer from a `lastUrl` refreshed on its last wait — the PAGE holds its target and has no such excuse. Without the override every `page.url()` answered the construction seed, `about:blank`, before and after `goto`: `x shot` reads it as `finalUrl`, and `packages/cli/src/shot-verdict.ts:191` gates `ok` on `requestedUrl === finalUrl`, so **every route of every app** reported `ok: false` and "redirected to about:blank". `auth.ts:87` handed the same string to a `PromptHandler`. `driver-parity.test.ts` asserts it on all three drivers; nothing had ever called `page.url()` |
| a fired watchdog still QUITS | `watchdog.ts` keeps `stopped` (the watch loop) and `shuttingDown` (the teardown) as two latches. They were one, so `shutdown()` returned on its first line after a fire and never called `quit()`. `localBrowser()` hid it — the fire's `kill()` reaches a pid — while `remoteBrowser()`, the primary path, has `browser.process() === null`, so the paid remote session ran until its provider timed it out. `watchdog.test.ts` covers shutdown-after-fire, both quit outcomes |
| the fire ENDS the run, on an attached browser too (`As of 2026-11`, plan 101 slice 25) | The row above fixed `shutdown()` after a fire, and that was not enough: `shutdown()` runs from `close()`, which runs in `runScrape`'s `finally`, which a call blocked on the CDP socket never reaches — `evaluate` takes no signal. Probe: a fire on `remoteBrowser()` was `{ fired: true, aborted: true, quits: 0, kills: 1 }`, the kill reaching nothing. One adopter's run kept driving the site for minutes after its guard fired. The fire now runs kill → `quit()` (unawaited, under `graceMs`, a second kill past it) → abort, and `shutdown()` awaits that same memoised teardown, so `quit()` runs once (`shuttingDown` is gone). The closed socket rejects the pending call, and `cdp-target.ts`'s `guard()` would have re-labelled that `X_SCRAPE_BROWSER_UNREACHABLE`; it reads `CdpTargetInit.ended` — the fired guard's reason, late-bound because the target is built before the guard — first, so the run ends `X_SCRAPE_WEDGED` with the fix that names `idleMs`. The clock also missed real work: `cookies`, `session`, `screenshot`, `pdf` reported nothing (they hold the target and skipped `watched()`), and an app's own CDP channel could not report at all, so that adopter routed keep-alives through `page.evaluate`. `reported()` covers the page-level verbs; `ScrapePage.activity()` is the app's statement, the idle clock only, no usage (`driver-cdp-wedge.test.ts`, `page-activity.test.ts`, `watchdog.test.ts`) |
| the watch loop is never floating | `void watch().catch(…)` ends the run with `X_SCRAPE_WATCHDOG_STOPPED` through `watchdogStopped()`, rather than becoming an unhandled rejection with the guard silently dead behind it. `ScrapeClock` is a seam an app implements and `kill()` is a driver's, so the loop runs third-party code. Its OWN code and not `X_SCRAPE_WEDGED`: an exact `cause:` cannot rescue a wrong title, and `x errors explain X_SCRAPE_WEDGED` sends the reader to a page that is fine. **Terminal** where the wedge is retryable — the clock is the definition's and attempt 2 reaches the same one, so retrying is five browser launches and five arrivals at a login for no chance of a different answer. The ceiling's own `clock.sleep` is caught too: `close()` runs in `runScrape`'s `finally` and may never throw |
| Chrome is never needed for `bun test` | `fakeBrowser`/`fakePage` run on Bun's own `HTMLRewriter` |


## Secrets and sessions

- **Each part of that key is ENCODED, never collapsed, and the spelling changed 2026-08-24.** A
  `replaceAll(/[^a-zA-Z0-9._-]+/g, '-')` turned every run of unsafe characters into one `-`, so
  `alice@corp.com` and `alice-corp.com` were ONE key, `acct/1` and `acct-1` were one key, and
  tenants `acme corp` and `acme-corp` were one key space — account A's cookies and `localStorage`
  restored into a run acting as B, with `auth.validate()` answering true because the session IS
  valid, for the wrong account. Every segment is now `<sanitised>.<16 hex of sha256(raw)>`:
  readable for a bucket listing, injective for identity. Traversal was never what the collapse
  bought — `assertSafeKey` refuses a `..` segment and still does.
  **Migration: every stored session key changes.** A record written under the old spelling is not
  found under the new one, which reads as a cache miss, not a failure: the run logs in again and
  writes the new key. One extra login per stored session, and the old objects are orphaned until
  the bucket's lifecycle rule collects them. Nothing to run.

- **Redaction is by VALUE and covers four surfaces, each with a caller.** `safeHtml` (page HTML),
  `safeConsole` (`page.console()`), `safeNetwork` (`page.network()` URLs), `safePageErrors`
  (`page.pageErrors()`), plus `X_SCRAPE_HTTP_FAILED`'s cause, which redacts at its throw site in
  `http.ts` because the body is gone by the time anything else could — `HttpTransportInit.secrets`
  and `RecordedHttpInit.secrets` are what carry the bag to both legs. Until 2026-08-24 three of
  those four had NO caller while `secrets.ts`'s header claimed all four. What is still not
  redacted, deliberately: any other error's `cause`/`meta` URL, a value shorter than
  `MIN_REDACTABLE_LENGTH` (a 3-character PIN is a substring of ordinary prose), and pixels — which
  is why a typed secret TAINTS the page and captures are refused outright.

## The port made complete — 2026-11-15 (plan 101-finished, slice 06 S1)

Thirteen `NotImplementedError` refusals sat on the port: eleven in `cdp-target.ts`, two in
`html-target.ts`. A port method one driver cannot honour is a second path, so each was implemented
or moved to a check that runs before any verb. `port-complete.test.ts` now calls every
`ScrapeTarget` member on the offline and the browser driver, on a page and on a frame.

**The offline drivers answer `accessibility()`; they used to refuse.** The refusal's reason was
"a fake that read `role=` off the markup would pass a test against a `<div onclick>`". That holds
for reading the attribute ALONE, not for the HTML-AAM mapping: an explicit `role`, else the
element's implicit one, and the name in accname order (`aria-labelledby`, `aria-label`,
`<label for>`, `alt`, content, `title`, `placeholder`). A `<div onclick>` maps to no role and no
name there too, so the finding survives. What the mapping cannot see is CSS and script — the
divergence, stated in `html-a11y.ts` and on the wiki. One measured difference: Chrome 157 reports
`generic` for a plain `<div>`, where the mapping answers `''`; both say "not a control".

**`download()` takes the file off the WIRE.** Measured on Chrome 157: the browser-level `Fetch`
domain, paused at the Response stage for `Document` requests, hands over the body
(`Fetch.getResponseBody`) BEFORE Chrome decides to download it; `Browser.downloadWillBegin` then
names it by URL. So the body is captured for any document response that is an attachment or not a
page (`<a download>` sends no `Content-Disposition`), held bounded, and paired by URL. Chrome's own
copy is `deny`ed. The rejected design — `Browser.setDownloadBehavior` to a directory — reads a file
off the BROWSER's disk, which on `remoteBrowser()` is somebody else's. A script-made `blob:`
download has no network leg and is read through the page's own `fetch`.

**A launcher's missing method is refused at session OPEN, not at the call.** The first cut made
the methods required in `CdpPageLike`; that breaks compile for a launcher written against 31.x, and
breaks wait on `next`. So the port type stays optional, `cdp-complete.ts` checks every forwarded
verb when `cdpTarget` is built (`X_SCRAPE_LAUNCHER_INCOMPLETE`, terminal, every missing member
named), and `CompleteLauncher` is the required shape the built-in launchers are declared as.

**A frame reads its own accessibility tree.** Measured on Chrome 157: `Page.getFrameTree` gives
the frame id, `DOM.getFrameOwner` its `<iframe>`, `DOM.describeNode({ pierce: true })` its
`contentDocument`, pushed to a node id the query is scoped to. A cross-site frame under site
isolation is in another renderer: absent from the page session's tree, and its target cannot be
reached through the library's session shape. It is refused as `X_SCRAPE_FRAME_OUT_OF_PROCESS`;
`--disable-site-isolation-trials` keeps such a frame in process (measured). An earlier cut removed
the method from `ScrapeFrame` instead — a compile break, withdrawn for the reason above.

**Two download fixes, the same day.** The first cut queued up to eight finished files and handed out
the oldest: a download nobody asked for, or one that landed after its `download()` timed out, then
answered the NEXT trigger — off by one from there on. Now a click, key or navigation marks the
catcher (`cdp-target.ts`'s `TRIGGER_VERBS`; never `evaluate`, so a read between a click and its
`download()` keeps the click's file); files begun before the mark are dropped, and `download()`
takes the newest, clearing the rest. The offline drivers agree: every click re-arms, to nothing
when it downloads nothing. And the first cut read every non-page document body whole
(`Fetch.getResponseBody`), uncapped, even with no `download()` pending — a page with
`<iframe src="/big.bin">` could exhaust the worker. Now a declared length over `maxDownloadBytes`
is never read, an undeclared one is read only for an attachment, streamed with a running count and
failed at the cap, and the held bodies are bounded by bytes as well as count (`cdp-download-read.ts`).

## Moved out of the package's CLAUDE.md — 2026-12-30

**The raw-CDP launcher, since 31.0.0.** `cdp-launch*.ts`, `cdp-connection.ts`, `cdp-pipe.ts`, `cdp-wire-watch.ts`, `cdp-errors.ts` moved from
`@ultimat3/testing`: `pdf()` prints at RUNTIME and a runtime package cannot import a test one. The
four `X_CDP_*` codes are registered by `cdp-error-codes.ts`; testing lists them in `E2E_ERROR_CODES`
and registers only its own. These files speak raw CDP over Bun's own pipe and `WebSocket` — no
puppeteer type, so the puppeteer rule below does not reach them.

**Never `mock.module('puppeteer-core')`.** Observed failure: `mock.module` replaces the module for the whole run, `bun test` does not fully
serialise test files, and a mock installed in one file leaked into a concurrently-running file's
assertions. Use the **injected launcher** instead — `cdp-fake.ts`'s `fakeCdpLauncher()` is a value,
and a value cannot leak. `driver-parity.test.ts` runs the real driver's code path through it.

## Where a secret stands in a text: 2027-01 (33.6)

Until 33.6 the text was read as a whole, up to three times, and so was the value, and the two compared
after each. Five leads were one mistake, that the whole text takes one reading:

| Text | Value | What went wrong |
|---|---|---|
| `100%41caf%C3%A9` | `41café` | `%41` was an `A` before anybody asked where the value begins |
| `abcd ef` | `abcd+ef` | the value's own plus was read as a space |
| `caf&eacute;-42`, `it\'s`, `caf%E9` | `café…`, `it's` | the readings were one pattern, and it held six names |

Now each character of the text is asked what it may stand for (`secret-spellings.ts`, one table), and the
value is followed from the place its own first character is at (`secret-search.ts`), one sweep over the
escapes. CPU for 1 MB with three secrets, before and after: a page 14 and 32 ms, a page made of nothing but
escapes 0.3 and 1 s. The worst is a secret with two backslashes side by side on a page of nothing but
backslashes, 6 s a megabyte; it grows with the length, not with its square.

Before the release a review found two places that looked only so far. A `%` with no hex digit behind it was
passed over, so `ab%%34%31xyz` kept `abAxyz`; and the base64 character in front of the value was looked for 18
characters back, so one written with more zeros than that stayed. Both lengths are gone. The readings are
now each reader's own, an address, HTML and a script in every order up to three, because a shared one took `&#6`
out of `&#6%35;` before the address had its turn; and where an escape ends is kept from the one sweep.
`secret-readers.test.ts` draws texts and decodes them with other decoders: what those make the value of is found. It
costs up to twice the CPU above on a page or a text of escapes, and 2.6 s for a megabyte of bare `%`, which was
skipped before. Measured on a busy machine.

A second review found `\v` missing. The table then held what JSON has, `\x`, `\u{}` and the signs, so it was settled
against the grammars: JavaScript's single escapes, `\0`, octal, a letter or sign that means nothing there, and a
line that goes on in the next, which stands for no character and is a step of the value's that takes none (a
key on several lines of a script is `\n\` and a line break after each). JSON has a subset, HTML and addresses
had all of theirs. `CSS.escape('4x')` is `\34 x`, and a page prints that in the error of a selector, so a style's
hex digits are read as well, as the last reader only: a reader of its own would double the work on every
backslash. Not taken: a style's `\n` for `n`, which no writer writes, and `\1` to `\7`, controls in either. An
inner address no longer makes a space of a `+`; only the last reading does.

## The traffic of an idle Chrome: 2027-01 (33.6)

Chrome 159, a fresh profile, 35 s on `about:blank` behind a counting proxy: 41.6 MB with the flags of 33.5,
41.0 of it from `optimizationguide-pa.googleapis.com`; 0.51 MB with the three of `NO_TRAFFIC_OF_ITS_OWN`
(`cdp-launch.ts`). `localBrowser()` on puppeteer 25.19 was 0.05 MB already: the library passes its own
`--disable-features` and joins an app's to it, so `launch-args.ts` adds none.
