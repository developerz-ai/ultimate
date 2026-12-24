# Unreleased

### Highlights

- **Data that could be lost, or shown wrongly, is right now.** A write queued offline no longer waits for ever behind one the server refuses. An edit form rendered on the server shows the stored text, so saving it no longer erases it. A cached read inside a transaction is not kept after a rollback, and behind a read replica a cached page is filled from the primary. A second command beside `x dev` no longer costs its embedded database.
- **A double click on a form can be one submission**, with no script on the page: `useFormKey()`. Upgrade in one deploy and add the hidden field in the next, because a server still on the release before refuses it.
- **Six indexes on the framework's own tables.** The migrate step builds them, and writes to a table wait while its index builds. With millions of rows in one, run [one command](https://github.com/developerz-ai/ultimate/wiki/Upgrading#3330-build-the-six-indexes-ahead) before the deploy.
- **Look for `LEAK` in `x verify`.** It names a query, an action or a mail that shows one tenant the users of another, out of the framework's `x_users`. A warning on 33.x, red in 34.0.0.
- **A member invite asks for a sign-in first** when the account at its address never verified it and can already be signed in to. Pass the `session` to `memberInvite.accept()`; what `x g invite` writes does.

### Added

- `@ultimat3/action`: `useFormKey()` and `FORM_KEY_FIELD`. A copy of a post that arrives while the first runs, or within 10 seconds after it, writes nothing and lands on the same page. An edited, refused or failed form, one sent later and one sent from another org are always sent (#1841). [How to add it](https://github.com/developerz-ai/ultimate/wiki/Actions#one-submission-per-rendered-form).
- `@ultimat3/action`: `useActionAnswer()` answers `repeated: true` on the success of a post that was such a copy.
- `@ultimat3/action`: an idempotency store of your own may implement `endLost`, take `reserve`'s third argument `leaseMs`, and answer `lapsed` and `settledMs`. All optional; `useFormKey()` protects a form once it does.
- `@ultimat3/ai`: `GenerateResult.turn` and `AiMessage.thinking`, both optional: an answer that came with thinking says how to send it back.
- `@ultimat3/cli`, `@ultimat3/render`: `budget: { js: '60kb', query: { edit: '1' } }` weighs a page at `?edit=1`, so an island only a query shows is counted. Refused where the page is never given it: a `static` route, or a parameter an `isr` route does not list in `revalidate.query` (#1870).
- `@ultimat3/cli`: the build and the `budgets` step warn (`X_BUDGET_UNMEASURED`) when the page they weighed was a not-found page, or lacked a declared island that takes it over its budget. The warning carries the edit (#1870).
- `@ultimat3/cli`: `x dev` and the `boundaries` step warn about a route file nothing will serve: a page outside `site/` and `app/`, or a file exporting `GET` or `POST`. The warning prints the move that fixes it.
- `@ultimat3/cli`: `x db migrate` names each difference when an entity is ahead of the migrations, with the `x db gen` that records it. `--json` lists them under `data.ahead`.
- `@ultimat3/core`, `@ultimat3/cli`: `checkEnv(schema).warnings`, and `data.warnings` of `x env check --json`, list the required strings a process boots with and cannot use (#1842).
- `@ultimat3/core`: `cutText(text, max, from?)` cuts a text to a length and never through a character.
- `@ultimat3/core`: `@ultimat3/core/page` exports what a formatter reads: `DEFAULT_LOCALE`, `assertLocale`, `cachedFormatter`, `canonicalLocale`, `isIsoDateTime`, `directionOf`, `localizePath`, `safeUrl` and `renderFixLiteral`.
- `@ultimat3/db`: `withPrimaryReads(fn)` reads the primary for an answer kept past the request, and does not count as a write. `transactionRevision()` numbers the stretch of the open transaction a value was read in.
- `@ultimat3/http`: `ctx.sharedDocument` is `true` while an `isr` or `static` page renders. `ctx.readActor()` asks the authenticator again, after a write that may have moved its caller.
- `@ultimat3/http`: the problem document of `X_IDEMPOTENCY_CONFLICT` carries `meta.reason`: `in-flight` or `payload-mismatch`.
- `@ultimat3/jobs`: enqueueing a job no `defineApi()` lists logs `X_JOB_UNREGISTERED`, once per job, with its file and the import that registers it. No worker could ever run such a row, and nothing said so (#1844). A custom driver whose queue only its own process reads says `stored: false` and is not warned about.
- `@ultimat3/realtime`: `useRefusedWrites()` answers the queued writes the server refused for good, each with its input and the server's error, until the page calls `dismiss(key)`. They survive a reload. `mayHaveLanded: true` means the write may have been saved first: have the person look before sending it again.
- `@ultimat3/realtime`: `new ChannelHub({ maxTopicsPerActor })`, the distinct channel topics one caller may hold on a node. Default 2,048, and it grows with `realtime.maxSocketsPerActor`; past it, `X_SUBSCRIPTION_LIMIT` with the scope `actor`.
- `@ultimat3/schema`: `SchemaNode.sampledAs`, what a generated value is drawn from where a node says less than its parser holds. Never published in OpenAPI or an MCP schema.
- `@ultimat3/storage`: `copy(from, to, { ifAbsent: true })` copies only onto a key that holds nothing, else `X_STORAGE_OBJECT_CHANGED`. `copy(key, key)` answers the object as it is on every disk.
- `@ultimat3/testing`: an exercise entry takes `globalUsers: '<why>'`, for a directory every tenant may read out of `x_users`.
- `@ultimat3/testing`: a `proven` tenant proof carries `unjudged?: string` when the call was clean but touched a framework table (`x_sessions`, `x_api_keys`, …) the pass holds no row of the other tenant in: the tables, each with why. `x exercise` and `x verify` print one warning naming them.
- `@ultimat3/testing`: `tenantProofWarnings(records)` and `isSimFaultLine(line)`.

### Changed

- `@ultimat3/admin`: a column an `entity({ indexes })` entry opens with, or the one after the tenant, is a filter of its list, and a sort key when it is text. A `sensitive`, `hidden` or sealed column is not.
- `@ultimat3/auth`: a member invite opened in a request that is not signed in to the invited account is `X_UNAUTHENTICATED` when that account never verified its address and can already be signed in to. The link stays valid. Outside a request it joins and logs `auth.member_invite.accepted_without_session`.
- `@ultimat3/auth`: a client's metadata document that cannot be read (no answer, 5xx, 429) keeps the document last read for up to an hour. A 404 still makes the client unknown.
- `@ultimat3/cli`: `x --help`, `x --version` and the start of every other command load 350 modules, from 1,183: 382 to 125 ms of CPU. `x errors explain <CODE>` takes 1.47 s of CPU, from 3.90 (`As of 2026-12-24`, 8 cores, the least of 9 to 12 runs).
- `@ultimat3/cli`: a rendered page no longer builds a descriptor of every action and query. On the reference app, CPU per request: `/settings` 5.50 to 3.87 ms, `/posts/board` 10.10 to 8.07 ms (`As of 2026-12-24`, the least of 5 rounds).
- `@ultimat3/jobs`: a process outside development and test that runs on the in-memory queue logs `jobs.driver.in-process` once: a restart loses every waiting job, and a separate worker never runs one.
- `@ultimat3/jobs`: a `webhook()` with no `timeout` logs `webhook.no_timeout` at its first delivery.
- `@ultimat3/jobs`: `JobExecution.cancelled` is `@deprecated`: 34.0.0 answers `outcome: 'cancelled'` for that run.
- `@ultimat3/jobs`: the `fix:` of `X_DRIVER_UNAVAILABLE` for a missing queue names `x dev` or the image's entry, and under test the test's own queue. It no longer suggests a memory queue for `runtime.ts`.
- `@ultimat3/mail`: an address that is not one `local@domain` is warned about in `to`, `cc`, `bcc` and `replyTo`, on every driver and in production (`fake.mail.recipient`), and an SMTP `MAIL_FROM` with no domain when the driver is built. The line never quotes the address. 34.0.0 refuses them (#1866).
- `@ultimat3/realtime`: `live.change_gap` is `info` when nobody was on the node, as when `sync` starts before the new replicator on a rolling deploy, and `warn` when somebody was. `channelGaps` counts a member too slow to take the notice yet; it read 0 (#1871).
- `@ultimat3/realtime`: a channel that lists no `records` logs `channel.tenant_unchecked` once when its policy seats an actor on another tenant's value of a tenant param. The seat is still granted.
- `@ultimat3/realtime`: a `sync` node whose database is away writes one failure line per outage and one when it ends, not one per refused query. The error monitor still gets each.
- `@ultimat3/storage`: the local and memory disks warn about metadata s3 cannot carry in production too, once per field (`fake.storage.metadata`). 34.0.0 refuses it on every disk (#1866).

### Fixed

- `@ultimat3/action`: a process killed inside a keyed handler no longer holds its `Idempotency-Key` for 24 hours. Once the run could not be going any more (75 s by default), a retry is `X_IDEMPOTENCY_REPLAYED_FAILURE`: the first attempt may have committed, and it is never run again under that key.
- `@ultimat3/action`: a write that committed while its request's deadline passed is recorded under its key; the key answered 409 for a day. A replayed failure carries `x-ultimate-replayed: 1`, as a replayed success does. A replay behind a read replica carries the primary's position, so the page that follows shows the row.
- `@ultimat3/action`: a streamed action slows down with its client. The handler waits at its `yield` with at most 64 KiB made ahead, where one client that stopped reading made a process hold over half a gigabyte in six seconds. A first chunk yielded at once can no longer be lost.
- `@ultimat3/admin`: a fraction typed into a whole-number column's filter is `X_ADMIN_FILTER_INVALID`, a 400 naming the parameter.
- `@ultimat3/ai`: an `agent()` on the Messages API keeps the model's thinking between tool turns, so it answers a tool's result knowing why it asked. A stored transcript without it loads as before.
- `@ultimat3/ai`, `@ultimat3/mcp`: a tool result, a provider's error and a chunk of text are never cut through an emoji, which made `jsonb` refuse the whole transcript. A tool description that ends without a full stop is given one before `Declared refusals:`.
- `@ultimat3/auth`, `@ultimat3/action`, `@ultimat3/admin`: six indexes for reads that scanned the framework's own tables. At 100,000 rows (`As of 2026-12-24`): an account's provider links 12 to 0.3 ms, a page of an org's API keys 50 to 1 ms, one person's keys 19 to 0.1 ms, deleting a user 74 to 0.7 ms, exporting a person from the audit trail 26 to 1.4 ms, a rare admin's audit entries 30 to 0.1 ms (#1860).
- `@ultimat3/auth`: a SAML name keeps every character the identity provider issued, and only the XML white space around it is dropped.
- `@ultimat3/auth`: a client identified by a metadata document stays known when the person whose request was reading it closes the page. The `fix:` for a session that has ended names `auth.adapter.listSessions(userId)`, which an app can call.
- `@ultimat3/cache`: bytes survive the cache. A `Uint8Array` was itself on the miss and a plain object on every hit; it, every other typed array, a `Buffer`, a `URL`, `NaN`, `-0` and `undefined` in an array come back as written, from every tier. Caching an `Error`, a `RegExp` or a `Promise` says so once per kind (`cache.value.lossy`).
- `@ultimat3/cli`: `x repro --write` spells a string with an apostrophe in double quotes, as Biome keeps it, so the test it writes passes `lint` as written.
- `@ultimat3/cli`: no second command opens the embedded database a live `x dev` holds, which could empty it once that `x dev` was killed. `x dev` answers `x jobs list`, `x status`, `x tasks list` and the dev MCP server's reads itself; `x token`, `x cache clear` and every other command that would open it is `X_DEV_ALREADY_RUNNING`.
- `@ultimat3/cli`: an entity that throws at import no longer ends `x dev`. The finding, with its file, line and code frame, is on screen, and `x doctor` names that module, not a false `X_DB_DRIFT` whose printed fix dropped its table.
- `@ultimat3/cli`: a save of `app.config.ts` restarts `x dev`. It printed `reloaded app.config.ts` and applied nothing.
- `@ultimat3/cli`: a key left as `⟦key⟧` by `x i18n sync` is reported with the place to replace it, not the sync again. A key one slip away from a defined one is reported at its call, with the key it meant, and is no longer written to the catalog.
- `@ultimat3/cli`: the fix for a route that reads the database names a query in the slice the page belongs to. It named a second resource, which conflicted with every file of the first.
- `@ultimat3/cli`: `x db migrate` finishes an index build of the framework's own that takes over 10 seconds, builds again one that a failed `create index concurrently` left INVALID, and logs when it builds one somebody had dropped. Beside a live `x dev`, which builds none, it says which is missing.
- `@ultimat3/cli`: a unique index, check or foreign key that no entity declares is no longer advised away. `X_DB_INDEX_UNDECLARED` and `X_DB_SCHEMA_UNDECLARED` say that it enforces a rule and lead with the declaration to paste into the entity; a drop is offered for a copy, or for a rule removed on purpose (#1869).
- `@ultimat3/cli`: `x upgrade` names each file a codemod left without its change, and why. `dockerignore-tests` adds the lines that are missing to a file that has some, and `motion-guards-error` and `repo-unbounded-error` keep the `allow` rows of `guards/shipped.json` (#1870).
- `@ultimat3/cli`: the shipped guards `unawaited-enqueue` and `internal-href` report less that is right: a web stream's `enqueue()` and a link ending in a value that holds a slash are gone from their lists. `X_NATIVE_FORM_UNANSWERED` sees a handler that answers with `setRedirect()`, itself or through the app's own helpers (#1868).
- `@ultimat3/cli`: `x doctor` and `x upgrade` no longer call a `bin/check.ts` that reads the build it makes a superseded workaround (#1868).
- `@ultimat3/cli`: an error in the function an effect reads its signals with, or in an effect made outside `render`, stays in its island and is reported once, where the route's islands are built as one group.
- `@ultimat3/cli`: a route that renders a frame's island beside two or more others downloads Solid once: 75,985 to 41,934 B on one frame island and two page islands (`As of 2026-12-24`).
- `@ultimat3/cli`: an island that did not change is built once for your tests, not again on every second run.
- `@ultimat3/cli`: an `e2e` run and `x db reset` start the scratch database behind the schema dump from the snapshot kept in `.x`. Each of them built a new one.
- `@ultimat3/cli`: `x exercise` prints the crashes it simulates as one line, `exercise.simulated-crashes`, with the count. A red step read as a database that was down.
- `@ultimat3/cli`: a live suite that skips itself because its service is not configured is reported as skipped. The warning no longer calls it a file with no test and advises deleting it.
- `@ultimat3/core`: `API_KEY="   "`, or a value still holding the `<value>` a fix line prints, boots with one `env.unusable` warning that names the variable and never its value. The next major refuses it (#1842).
- `@ultimat3/core`: `readCookie` and `readCookies` trim only the space and tab RFC 6265 allows, so a name is read exactly as the browser sent it.
- `@ultimat3/db`: a visitor who hangs up during a read on the replica is not taken for a replica outage. Three of them switched a healthy replica off for ten seconds.
- `@ultimat3/entity`, `@ultimat3/schema`: a generated input over a `decimal()`, `url()` or `json(schema)` column, a `t.slug` or a `t.cursor` is one its parser takes, so `x exercise` no longer reports `X_CONTRACT_DRIFT` for it (#1845).
- `@ultimat3/i18n`: a browser that sends `zh-CN` gets an app's `zh-Hans`, and `zh-TW` its `zh-Hant`. An exact tag, a spelled script and the plain language still win.
- `@ultimat3/jobs`: `exportRows()` writes an empty string in a csv as `""`, so `importRows()` reads it back as one and not as `null`. A `null` in a one-column csv, which every reader skips, is logged as `jobs.export.blank_line`.
- `@ultimat3/mail`: a display name you quoted yourself, `"García, Ana" <…>`, arrives without its quotes. Inbound mail with a comment beside its charset, boundary or transfer encoding is read, not refused.
- `@ultimat3/manifest`: the fix of `X_MANIFEST_BREAKING` clears the break for an app at `0.x`: it leads with `bun pm pkg set version=1.0.0 && x manifest` (#1867).
- `@ultimat3/notify`: a digest window no longer holds back the channels after it. Each channel fires at its own `wait` from the event. A run parked by an earlier version finishes with every channel reached once.
- `@ultimat3/query`: a `cache:` query read inside an open transaction is answered by that transaction, its own writes included, and stores nothing. Rows of a transaction that rolled back were served to everybody for the whole `ttlMs`. The request memo keeps to the same rule for every query.
- `@ultimat3/query`, `@ultimat3/render`: with `DATABASE_REPLICA_URL` set, a cached query and an `isr` page on a tag are filled from the primary. Filled from a replica a few milliseconds behind, they kept the old rows until the next write or their lease ended.
- `@ultimat3/realtime`: the offline outbox no longer stops behind a write the server will never accept. A final refusal leaves the head at once and is reported; a write still running, a rate limit and a dropped connection wait, and are asked about again without a reload. A write queued while the outbox re-reads the disk is sent by the same pass.
- `@ultimat3/realtime`: a live query subscribed while the database is away asks again by itself, with a growing delay. One channel `row` loader that never answers no longer stops the re-authorization of every other socket on the node.
- `@ultimat3/render`: a server page writes the form state Solid's types allow. `<textarea value>`, `<select value>`, `defaultValue`, `defaultChecked` and `defaultSelected` were dropped, so an edit form showed empty boxes. `class` takes a list or an object, and `textContent` and `innerText` are written as text.
- `@ultimat3/render`: a visitor who starts an `isr` render and leaves no longer fails everybody who joined it.
- `@ultimat3/storage`: an s3 `put()` or `copy()` whose answer is lost is no longer reported as refused while the object is stored. The disk looks at the key: the call resolves, or is `X_STORAGE_WRITE_OUTCOME_UNKNOWN` with `meta.sentSize` and `meta.sentEtag` to compare. Nothing is sent again.
- `@ultimat3/storage`: of two confirms of one upload at once, one moves the file and the other is told where it is; `uploadFlow()` answers both with the attached file. `completeUpload` may be asked twice.
- `@ultimat3/storage`: `contentType: ''`, what a browser says of a file it does not know, is stored as `application/octet-stream` on every disk.
- `@ultimat3/testing`: `x exercise` and `x verify` find a member directory that shows other tenants' users out of `x_users`: a warning that opens with `LEAK`, red in 34.0.0. A directory scoped to the org is `proven` (#1843).
- `@ultimat3/testing`: `leaseE2eBrowser()` replaces a shared browser that died, so one timed-out test no longer fails the suites after it.
- `@ultimat3/ui`, `@ultimat3/money`, `@ultimat3/time`, `@ultimat3/i18n`, `@ultimat3/effects`: an island that shows a price, a date or a component no longer carries core's error titles: about 5.9 kB less each on the reference app, 2.2 kB gzipped (`As of 2026-12-24`).
- `@ultimat3/ui`: `uiCatalog(t)` cuts the design system's strings once per translator, 266.5 to 0.14 us a call (`As of 2026-12-24`).
