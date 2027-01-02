# @ultimat3/scraping

Browser automation as a **job**. `scrape()` returns a `JobHandle` — one row of
`PRIMITIVE_FACTORIES` in `@ultimat3/core`, the derived list of every factory that ships. There is
no ninth primitive, and no ordinal here to go stale when the next factory lands.

`bun add @ultimat3/scraping` · guide: [Scraping](https://github.com/developerz-ai/ultimate/wiki/Scraping)

```ts
import { t } from '@ultimat3/schema';
import { scrape, storageSessionStore } from '@ultimat3/scraping';
import { disk } from '@ultimat3/storage';

const orderPage = t.object({
  rows: t.array(t.object({ id: t.string, total: t.number })),
  hasMore: t.boolean,
});

export const dailyOrders = scrape({
  name: 'orders.daily',
  input: t.object({ orgId: t.uuid, day: t.string }),
  extract: t.object({ id: t.string, total: t.number }),
  idempotencyKey: ({ orgId, day }) => `orders:${orgId}:${day}`,
  tenant: ({ orgId }) => orgId,
  allowHosts: ['shop.example.com', '*.api.example.com'],
  block: ['image', 'media', 'font'],
  rate: 1,
  robots: 'obey',
  secrets: ['SHOP_PASSWORD'],
  expect: { minRows: 1, maxDrop: 0.5 },
  auth: {
    // A thunk: the app's disks exist once boot ran `defineStorage()`, after this module loaded.
    store: storageSessionStore(() => disk('sessions')),
    login: async ({ page, secrets, prompt }) => {
      await page.goto('https://shop.example.com/login');
      await page.fill('#user', 'ops@example.com');
      await page.fill('#pass', secrets.get('SHOP_PASSWORD'));
      await page.click('#submit');
      await page.fill('#otp', await prompt('sms code'));
    },
    validate: async ({ page }) => (await page.count('#logout')) > 0,
  },
  async run({ page, http, step }) {
    await page.goto('https://shop.example.com/orders');
    const rows: { id: string; total: number }[] = [];
    for (let pageNumber = 1; ; pageNumber += 1) {
      // One `step.run` per page: a killed worker resumes at the page it stopped on. What a step
      // persists is a CURSOR — never a page, never a live handle, never a session.
      const batch = await step.run(`page:${pageNumber}`, async () =>
        (await http.request(`https://api.example.com/orders?page=${pageNumber}`)).parse(orderPage),
      );
      rows.push(...batch.rows);
      if (!batch.hasMore) break;
    }
    return rows;
  },
});
```

## Why a job

| A scrape has | So it is |
|---|---|
| an input schema, a tenant, a retry policy, a timeout, a queue, a concurrency cap | a `job` |
| a **required** idempotency key | a `job` — re-logging into a bank after a worker kill is the exact bug; three wrong attempts locks the account |
| `step.run` checkpoints, because recovery must resume at the broken page | a `job` |

It therefore inherits `.enqueue()`, the worker's cancellation, the dead-letter path, `x jobs show`
and its manifest row without a line of code here.

## The two transports, one session

Drive the **browser** through login, 2FA and navigation; then reverse-engineer the site's own JSON
endpoints and pull the bulk over **HTTP**. `http` is session-bound, never a bare `fetch`: the
browser's cookies, headers and proxy, the same `allowHosts`, the same robots gate, the same rate
limit, the same cancellation. `page.session()` exposes the handoff so an author can see what
carried over. A page with no `localStorage` (Chrome's error page, `about:blank`, a sandboxed document)
answers an empty `storage` and an empty `origin`, and the HTTP leg works from it.

The jar is scoped per request, RFC 6265: a cookie stored for `bank.test` is sent to `bank.test`
and to nothing else — not `evilbank.test`, not `sub.bank.test` — and only a domain-scoped
`.bank.test` reaches subdomains. `SessionSnapshot.headers` is the one field the real driver cannot
fill (CDP exposes no read for it, and `driver-parity.test.ts` pins that): a token the HTTP leg must
carry goes on the request, `http.request(url, { headers })`.

It is one jar, the browser's, in both directions. A `Set-Cookie` the HTTP leg receives is kept there
(RFC 6265 §5.3: its own host and the domains above it, `Secure` only over TLS), on every hop of a
redirect: a login over `http` is a login, a rotated token is the one the next request sends, and the
page reads the same session. A cookie the browser refuses is dropped alone and logged by name at
`debug` (`scrape.cookie.refused`). A transport of your own over `httpOverFetch()` passes
`storeCookies`; without it the leg only reads.

`text()` and `json()` read the charset the page is written in, by the WHATWG order: byte order mark,
`content-type`, the `<meta>` or XML declaration in a page's first 1,024 bytes, then UTF-8.

Both legs replay from **one** fixture directory (`fixtureBrowser(dir)`), so a hybrid run — browser
login, session handoff, HTTP bulk fetch — is tested end to end. Both legs apply the same robots
gate, offline included: `goto()` and every HTTP request are refused on a disallowed path, each HTTP
redirect too. A page the browser reaches any other way — a click, a form, a script, a popup, a
redirect — is asked of the same rules; on this major it opens, and the run logs
`scrape.robots.disallowed` once per scraper, origin and rule. The next major refuses it. To keep
opening it, declare `robots: { ignore: '<reason>' }`. A subresource and the document of an
`<iframe>` are not asked.

The robots gate follows RFC 9309 §2.3.1: a `4xx` robots.txt is **unavailable** (no rules); a `5xx`,
a network error or the deadline is **unreachable**, which refuses every path on the origin
(`X_SCRAPE_ROBOTS_DISALLOWED`) and is not cached. A file past the 500 KiB cap is parsed up to its last whole line inside the cap (RFC 9309 §2.5); with no line end inside the cap it is unreachable. A `429` is a `4xx` the RFC calls unavailable; this
gate treats it as unreachable anyway — our stricter policy, since a server that is rate-limiting
the crawler has not said "no rules". Rules and paths are compared as §2.2.2 says (`%62` is `b`), a
group with no rules allows everything, and `/robots.txt` itself is always allowed. A hand-written `fetchText` answers the text,
`undefined` (no file) or `{ unreachable: '<why>' }` — `RobotsAnswer`. An offline scrape declares
`robots: { ignore: 'offline fixture' }`: under the sealed test network its robots read is
unreachable.

## A session a service is built on

One connection, one run at a time, on its own exit, in a browser rented for that run — with a
person or an OTP source answering the site mid-run and a `usage` block on the result. Every piece
is a field on `scrape()` or on its driver; there is no second factory.

```ts
import { t } from '@ultimat3/schema';
import type {
  CdpLauncherLike,
  CdpResolver,
  PromptRequest,
  ScrapeDriver,
  ScrapeUsage,
} from '@ultimat3/scraping';
import {
  answerPrompt,
  eventPrompt,
  fixtureBrowser,
  remoteBrowser,
  scrape,
  storageSessionStore,
} from '@ultimat3/scraping';
import { disk } from '@ultimat3/storage';

declare const puppeteer: CdpLauncherLike;
/** Set where recordings stand in for the browser: `bun test`, `x dev`, the app's own gate. */
declare const fixtures: string | undefined;
/** The app's own provider client, and its own "a prompt is pending" row. Neither ships. */
declare const provider: {
  create(request: {
    tag: string | undefined;
    proxy: string | undefined;
    signal: AbortSignal | undefined;
  }): Promise<{ id: string; connectUrl: string; priceCents: number }>;
  end(id: string): Promise<void>;
};
declare function promptPending(request: PromptRequest): Promise<void>;
/** The app's own rows: the exit is a `.sealed()` column on the connection, read by id. */
declare function exitOf(connectionId: string): Promise<string | undefined>;
declare function recordRun(run: {
  runId: string;
  connectionId: string;
  outcome: string;
  code?: string | undefined;
  usage?: ScrapeUsage | undefined;
}): Promise<void>;

// A browser rented per session. `release` runs exactly once, whatever the run did.
const rent: CdpResolver = async ({ runId, egress, signal }) => {
  const rented = await provider.create({ tag: runId, proxy: egress, signal });
  return {
    cdpUrl: rented.connectUrl,
    release: () => provider.end(rented.id),
    cost: { minor: rented.priceCents, currency: 'USD' },
  };
};

const browser: ScrapeDriver =
  fixtures === undefined
    ? remoteBrowser({ launcher: puppeteer, cdpUrl: rent })
    : fixtureBrowser(fixtures);

const waitForAnswer = eventPrompt({ timeout: 300_000 });

export const syncAccounts = scrape({
  name: 'accounts.sync',
  // IDS only. A proxy URL carries its account, and the input is the queue row.
  input: t.object({ connectionId: t.uuid, orgId: t.uuid }),
  extract: t.object({ id: t.string }),
  idempotencyKey: ({ connectionId }) => `accounts:${connectionId}`,
  tenant: ({ orgId }) => orgId,
  allowHosts: ['bank.example'],
  driver: browser,
  // The exit THIS run leaves through, looked up IN THE WORKER under the job's tenant. Both legs
  // and the robots read dial it.
  egress: ({ connectionId }) => exitOf(connectionId),
  // One session per connection: a second run of the same one is `failed`, X_JOB_KEY_BUSY.
  concurrency: { key: ({ connectionId }) => connectionId, limit: 1, whenBusy: 'fail' },
  auth: {
    // Declaring a store IS what persists the session — sealed under the app's master key.
    store: storageSessionStore(() => disk('sessions')),
    key: ({ connectionId }) => connectionId,
    login: async ({ page, prompt }) => {
      await page.goto('https://bank.example/login');
      await page.fill('#otp', await prompt('sms code'));
    },
  },
  // Say a prompt is pending, then wait for its answer on the job event bus — browser open.
  prompt: async (request) => {
    await promptPending(request);
    return waitForAnswer(request);
  },
  async run({ page, http }) {
    await page.goto('https://bank.example/accounts');
    const body = await (await http.request('https://bank.example/api/accounts')).parse(
      t.object({ rows: t.array(t.object({ id: t.string })) }),
    );
    return body.rows;
  },
  // How the run ENDED, told at least once: the report's usage (a re-drive's may be absent), or the
  // code it failed with.
  async onSettled(settled) {
    if (settled.input === undefined) return;
    const run = { runId: settled.runId, connectionId: settled.input.connectionId };
    await recordRun(
      settled.outcome === 'completed'
        ? { ...run, outcome: settled.outcome, usage: settled.result?.usage }
        : { ...run, outcome: settled.outcome, code: settled.code, usage: settled.usage },
    );
  },
});

/** The body of the app's own policy-checked action: the event name is not an authorization. */
export const answer = (input: { runId: string; index: number; answer: string }) =>
  answerPrompt(input);
```

| Field | Rule |
|---|---|
| `egress` | `(input, ctx) => string \| undefined`, sync or async, called in the WORKER under the job's tenant — so the input carries an id and a row carries the exit. An exit whose password is also in the input rode the queue payload and is refused before the browser opens: `X_SCRAPE_EGRESS_IN_PAYLOAD`, terminal. Reaches the driver as `SessionInit.proxy` and wins over the driver's `proxy`. A URL with credentials never reaches the process arguments: a launched browser gives them to the exit when the EXIT asks, over the browser's own session, and never to a site that answers 401 |
| `remoteBrowser({ cdpUrl })` | a fixed URL, or a `CdpResolver`: called once per `open()` with `{ scrape, runId, egress, signal }`; `release()` runs once — in `close()` after the browser is quit, or at once when the attach fails. A `release()` that throws is logged `scrape.browser.release_failed` (`code`, `driver`, `origin` as scheme and host) through `SessionInit.logger`, which every driver now requires. A fixed URL handed a different exit is `X_SCRAPE_EGRESS_UNSUPPORTED` |
| `concurrency` | the job's own field, passed through: a number, or `{ key, limit, whenBusy }` |
| `failureLogLevels` | severity overrides by code for `scrape.failed` only, for example `failureLogLevels: { X_SCRAPE_HOST_BLOCKED: 'warn' }`. Levels: `trace`, `debug`, `info`, `warn`, `error`, `fatal`. A run that was stopped, not failed, stays `info`; failures without a matching override log at `error`. The logger's threshold still applies |
| `auth.store` | `storageSessionStore(() => disk('sessions'), { prefix?, keySource? })` — a THUNK, read per call: a scrape is declared when its module loads and the app's disks exist after boot. Seals with core's `seal()`, purpose `SESSION_SEAL_PURPOSE`. Anything in the bucket that is not its own sealed record for that key is burned — except a record sealed under a key this process does not hold yet (`X_SEAL_KEY_UNKNOWN`, a rotation rolling out), which is skipped and kept for the pods that do; no master key is `X_SEAL_KEY_MISSING` before the browser opens. `artifacts.storage` is the same thunk |
| `onSettled` | the job's own hook (`@ultimat3/jobs`), with what a scrape adds: `completed` hands over the `ScrapeReport`; `dead-lettered` / `dropped` / `refused` carry `code` and the last attempt's `usage` (`undefined` for `refused` — the body never ran). After the row is settled, under the job's tenant, **at least once** across a crash — a re-drive (`redriven: true`) hands a completion only the stored usage measurements or `undefined`, and any other ending `usage: undefined`: write it to be repeated — and a hook that throws changes nothing |
| `run({ progress, finalAttempt })` | the job's own, passed through |
| `prompt` | `eventPrompt({ timeout, pollMs?, bus?, keySource?, env? })` polls the event bus in process — never `step.waitForEvent`, which would close the browser. An in-memory bus (`stored: false`) is refused outside development and test (`X_DRIVER_UNAVAILABLE`): the answer comes from another process. Event `promptEventName(runId, index)`; answered by `answerPrompt({ runId, index, answer })`, sealed for that one name. Timeout is `X_SCRAPE_PROMPT_UNANSWERED` |
| the bus | the **stored** one (`postgresEventBus`) wherever the worker and the answering process differ. Every `x` boot installs it |

`PromptRequest` carries the run's `input` and `runId` — what ties a prompt to the app's own row
for the run — and `index`, `clock`, `signal` and `keepAlive()` beside `label`, `scrape` and `url`:
what any handler that waits needs: wait on the run's clock, stop on the run's
signal, and call `keepAlive()` between polls so the wedge watchdog and a rented browser both keep
seeing activity. `auth.login` and `auth.validate` are handed `runId` beside `input`.

`ScrapeReport.usage` is `{ browserMs, navigations, httpRequests, bytesIn, promptsAnswered,
browserCost? }`. `bytesIn` is the HTTP leg's response bodies; `browserCost` is the resolver's
`cost`, a `Money` value parsed at the boundary, so a float is refused. The counts ride the
`scrape.ok` and `scrape.failed` log lines too — a failed run has no report and was billed anyway,
which is why `onSettled` hands a failed run its last attempt's `usage`. No quota reads them.

### The clock, and a test's

A run waits on the PROCESS's clock — `@ultimat3/core`'s `ambientClock()`, the system's unless
`clock` in `apps/<app>/runtime.ts` says otherwise — unless its definition pins one with `clock:`.
Since 31.0.0 the clocks are core's `SleepClock`s; this package has none of its own. A test
replaces the process clock through core's installer, which answers its release:

```ts
import { noWaitClock } from '@ultimat3/core';
import { installClock } from '@ultimat3/core/adapter';

const release = installClock(noWaitClock); // in a beforeEach
release(); // in the afterEach
```

| Clock (`@ultimat3/core`) | Sleeping | For |
|---|---|---|
| `systemClock` | waits | production |
| `noWaitClock` | one turn of the event loop, whatever was asked; `now()` and deadlines are real | a test whose run waits on something that really happens in the same process — an answer the test publishes |
| `frozenClock()` | advances virtual time and yields a microtask | a test of a timeout: thirty seconds pass in none |

The browser is chosen the same way: `scrapeDriver` in `apps/<app>/runtime.ts`, which the boot
installs through `installScrapeDriver` on `@ultimat3/scraping/adapter` (the `.` barrel has no
setter); a definition's own `driver:` overrides it.

A third-party driver takes part by reading three `SessionInit` fields: dial `proxy` or throw
`egressUnsupported()`, pass `usage` to `pageOverTarget` and its HTTP transport, and answer
`browserCost` on the session it returns.

## Reading elements, frames, and the network condition

| Read | Answers |
|---|---|
| `page.values(selector)` | `ElementValue[]` — tag, text, value, attrs. The projection row assembly wants |
| `page.query(selector)` | `ElementSnapshot[]` — the same matches PLUS `visible`, `enabled`, and the layout `box`/`hitTarget` a driver with a layout engine can answer. The read for a decision ABOUT an element |
| `page.frame(nameOrSelector)` | a `ScrapeFrame`, re-resolved on every call through it |
| `page.popup()` | the tab the last click, key or navigation opened, as a `ScrapeTab`: every verb, and `close()` |
| `page.offline(enabled)` | cuts the BROWSER's network, or restores it |
| `page.colorScheme(scheme)` | what the browser reports as the user's OS colour preference — `'light'`, `'dark'`, or `'no-preference'` to CLEAR the override |

`query()` exists because there is exactly one definition of "visible" in this framework and it is
the port's. A caller that had to compute its own wrote
`display !== 'none' && visibility !== 'hidden' && opacity !== '0'` a second time, which is the
copy axiom 1 forbids.

**An act scrolls its element into view; a read does not.** The `actionable` wait (every `click`,
`type`, `fill`, `select`, `focus`, and `waitFor` at its default state) calls
`ScrapeTarget.query(selector, { reveal: true })`, which scrolls the first match to the viewport's
centre before measuring — `elementFromPoint` answers nothing off-screen, so an element below the
fold read as covered. `text()`, `count()`, `values()` and `query()` never move the page. A target
with no layout engine ignores `QueryOptions` (`cdp-target-reveal.test.ts`,
`cdp-snapshot.e2e.test.ts`).

**A read outlives the page it was sent to.** While a click replaces the document, a browser rejects a
read already on its way. `document-replaced.ts` asks it again of the next one, inside the read's own
timeout; `evaluate()` and the acts are sent once, and say `meta.documentReplaced`
(`document-replaced.test.ts`).

**A tab the site opened is a page.** Two rules, each over the one record a tab has (`cdp-tab-book.ts`).
`page.popup()` answers the tabs its page opened since the last trigger before the call, in the order they
opened, each once, none that closed (`cdp-popups.ts`). A file is the tab's whose frame it began in, its opener's while
the run has not taken that tab, and `download()` answers the one that began last of those read since the trigger
(`cdp-download.ts`). The tab comes in the same vocabulary, host rules, network ring, dialogs and taint.
Chrome delivers no input to a tab behind another, so a verb brings its own tab to the front first. Offline it is an `<a target="_blank">`, which stands in for its opener until
`popup()` takes it, or a recorded `popups` entry, loaded by the click (`popup.test.ts`).

**Every dialog is answered**, by this package or by a launcher that listens for them itself. An unanswered `alert()` holds the page until the watchdog fires, so one
is accepted as it opens, a question gets no, and `page.answerDialogs()` says otherwise. A tab the site
opened is answered through the browser's own session (`cdp-site-tabs.ts`): the library has no page for
it until its document ran. `page.dialogs()` lists them, a recording's `dialogs` offline. The text of a
`prompt` goes to the site the run took the page to (`ownSite`), never to a frame or a tab of another, nor
where a link led on to (`cdp-dialog-frames.ts`, `real-chrome.e2e.test.ts`).
A launcher's own `dialog` listener keeps them until `answerDialogs()` removes it: one it leaves open holds the
page, and it is listed with no `answer` (`dialogs.test.ts`).

**A frame verb reaches the FRAME.** `fill`, `type`, `select`, `clear`, `click` and `query` through
a `ScrapeFrame` handle all address that frame's own document — never the parent's, even when the
two carry the same ids, which is what an iframe'd SSO login looks like. `driver-parity-frames.test.ts`
drives all six through a frame on all three drivers. The one thing an offline driver cannot do is
NAVIGATE a frame: a recorded frame is one static document, so a click inside one moves nothing
(and, in particular, never moves the parent).

**`page.offline()` cuts a network on every driver, never a resolved no-op.** The browser driver
sets the browser's own condition; the offline drivers fail every navigation while it is set
(`X_SCRAPE_BROWSER_UNREACHABLE`, what a browser's failed navigation carries). Patching `fetch` in a
test process cannot reach a browser's own requests, and a driver that quietly answered "done" would
let "a like taken offline is queued" pass against an app that was online for the whole test.

**No page verb is `X_NOT_IMPLEMENTED` on any driver.** `download()` takes the bytes off the wire
(`cdp-download.ts`, local and remote alike), never past `localBrowser({ maxDownloadBytes })`
(`DEFAULT_MAX_DOWNLOAD_BYTES`, 25 MiB), and answers the LAST trigger's file only; `accessibility()` offline is the HTML-AAM mapping of
the markup (`html-a11y.ts`), and on a frame handle it reads the frame's document on every driver
(`cdp-a11y-frame.ts`; a cross-site frame under site isolation is `X_SCRAPE_FRAME_OUT_OF_PROCESS`).
A launcher missing a verb the target forwards to is `X_SCRAPE_LAUNCHER_INCOMPLETE` when the session
opens (`cdp-complete.ts`); `CompleteLauncher` types a launcher that has them all.
`port-complete.test.ts` calls every port member on every driver, on a page and on a frame.

**`page.colorScheme()` sets the INPUT to a theme decision, never its outcome.** An attribute on the
document — `data-theme`, `class="dark"` — is the outcome, and the component owns it: one that
resolves `'system'` itself overwrites or deletes the attribute on mount, so a harness that set it is
silently overruled. Measured on `examples/dummy`, `As of 2026-08`: `x shot --island` photographed
every state in both themes and the two files came back byte-identical, same md5, from two addresses
that really did serve different documents. Emulating the preference is what reaches a component that
decides for itself; set the attribute as well for one that reads a theme it does not own.

**`'no-preference'` CLEARS the override, and is not a third value.** CDP treats an explicit
`prefers-color-scheme: no-preference` as an override and an EMPTY feature list as a reset, so that
is what this sends. Measured on Chrome 150 headless, `As of 2026-08`: after either one,
`(prefers-color-scheme: dark)` is false and `(prefers-color-scheme: light)` is true — the same
answers an untouched page gives. They diverge on a browser that has a real preference, where the
override forces the light answer and the reset gives the machine's own back, which is what this
value promises. (`no-preference` left the `prefers-color-scheme` query itself in 2020, so nothing
matches it in any of those readings.)

Accepted and RECORDED on the offline drivers rather than refused, which is the opposite of
`offline()` — and the line between them is which side of a capture the verb is on. An offline
*assertion* is reachable on a driver that answers content, so a resolved `setOfflineMode` would let
it pass against an app that never went offline; a colour preference has no such assertion, and the
only thing it could be wrong about is a picture. So the offline drivers answer **different
deterministic bytes per scheme**, exactly as they already do per `clip` — a fake returning one
constant for both themes is precisely what let the defect above ship.

## What the page reports back, and the one thing a picture cannot say

Four bounded rings, read off `ScrapePage`. Bounded because a ten-thousand-page run that kept
every line holds the whole browsing history in the worker's heap — and each read says how much the
bound threw away, so a count taken from one is never quietly a floor.

| Read | Answers |
|---|---|
| `page.console()` | `ConsoleLine[]` — what the page LOGGED |
| `page.pageErrors()` / `page.pageErrorsDropped()` | `PageError[]` — what the page THREW and nobody caught, with the `stack` when the exception carried one |
| `page.network()` / `page.networkDropped()` | `NetworkEntry[]` — every request, refusals included |
| `page.dialogs()` / `page.dialogsDropped()` | `PageDialog[]` — what an `alert`, `confirm` or `prompt` said, and what it was answered |

None of the four reads is activity; every verb that reaches the browser is, `cookies()`,
`session()`, `screenshot()` and `pdf()` included. Work on a channel the page cannot see — the app's
own CDP session, a long warm-up — is reported with `page.activity()`: the wedge watchdog's idle
clock only, no usage counted. When the watchdog fires it closes the browser then, not at unwind,
so a call blocked on an attached browser's socket rejects as `X_SCRAPE_WEDGED`.

All four are **redacted by value** on the way out, the same pass `page.html()` makes: a login
endpoint fetched with the password in its query string, or a site that logs the credential it
rejected, would otherwise put the value in `page.network()`/`page.console()` verbatim and from
there into the stored failure artifact — percent-encoded, form-encoded or HTML-escaped as much as
raw, since a password in a query string is never the raw string. The HTTP leg's
`X_SCRAPE_HTTP_FAILED` cause is redacted too, at its throw site. Values shorter than `MIN_REDACTABLE_LENGTH` are not — a 3-character PIN is
a substring of ordinary prose — and pixels never can be, which is why a typed secret TAINTS the
page and `screenshot()`/`pdf()` are refused outright.

`console()` and `pageErrors()` are separate streams because they are separate events: an island
that throws during hydration calls no console method, so a scrape reading the console alone sees a
page that looks silent and is broken — and a screenshot of it is a picture of the server-rendered
markup, indistinguishable from one that worked.

Empty is a legitimate answer, never a missing method: the offline drivers parse markup and execute
none of it, so nothing there can throw. `ScrapeTarget.pageErrors` is a **required** ring for the
same reason — a third-party driver that could omit it would be silent about errors it can see.
Entries are built with `pageErrorEntry()`, which truncates at `MAX_PAGE_ERROR_CHARS`: the ring
bounds the count, and one `Maximum call stack size exceeded` is thousands of frames.

### A picture of ONE component

`page.screenshot({ clip: { x, y, width, height } })` crops to a rectangle in the page's own
coordinate space — the space `getBoundingClientRect()` answers in. It exists because the reader of
a scrape's screenshot is increasingly a vision model, whose pixels are the scarce resource: a
whole-viewport picture spends them on everything that is not the component under review.

| Framing | Answer |
|---|---|
| neither | the viewport, exactly as before the clip existed — byte for byte |
| `fullPage: true` | the whole document |
| `clip` | that rectangle |
| **both** | `X_SCRAPE_CAPTURE_INVALID` — a browser honours one of the two without saying which |
| `clip` with no area, or entirely in negative coordinates | `X_SCRAPE_CAPTURE_INVALID` — a blank picture that reads as a successful capture is the failure this exists to remove |
| `clip` on `page.pdf()` | `X_SCRAPE_CAPTURE_INVALID` — a print engine paginates the document and has no crop |

### A PDF laid out as asked

`page.pdf(layout)` takes `PdfRequest`: `format` (`PDF_FORMATS` — `a4`, `letter`, …) **or**
`widthMm` + `heightMm`, `marginMm: { top, right, bottom, left }`, `printBackground`,
`preferCssPageSize` (the document's own `@page`), and `headerHtml` / `footerHtml` (Chrome's print
templates). `pdf-request.ts` checks it once, before any driver, beside the clip rule: two sizes,
half a size, a size beside `preferCssPageSize` or a non-finite measure is
`X_SCRAPE_PDF_OPTIONS_INVALID` (422, terminal). The CDP driver forwards the layout in puppeteer's
words (`pdf-print.ts`: `'210mm'`, `'A4'`, a blank template for the band the caller left empty); the
offline drivers stamp it into deterministic bytes, so a dropped field fails a test. `As of 2026-11`.

A rectangle **below the fold is accepted**. It is not checked against a viewport: this package
neither sets nor reads one, and a component under the fold is the case a component crop is for.

The offline drivers honour it, so the crop is provable with no Chrome — `fakeBrowser()` answers
different deterministic bytes per rectangle, which is what lets a component screenshot be tested
on a machine with no browser — the case CI is.

## A route printed to PDF — `pdf()`, a factory over `action`

```ts
import type { Ctx } from '@ultimat3/core';
import { can } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { pdf } from '@ultimat3/scraping';
import { disk } from '@ultimat3/storage';

/** The app's own short-lived signer for the print route — never the framework's. */
declare function printToken(ctx: Ctx): string;

export const invoicePdf = pdf({
  input: t.object({ id: t.uuid }),
  policy: can('invoices:read'),
  route: ({ input }) => `/invoices/${input.id}/print`,       // a PATH on this app, never a URL
  key: ({ input, ctx }) => `invoices/${ctx.actor.orgId}/${input.id}.pdf`,
  storage: () => disk('documents'),                             // a thunk: read per call
  layout: { format: 'a4', marginMm: { top: 12, bottom: 12 }, printBackground: true },
  headers: ({ ctx }) => ({ authorization: `Bearer ${printToken(ctx)}` }), // the app's own token
});
// → { key, bytes, contentType: 'application/pdf' } — HTTP, OpenAPI, MCP, .job(), .as() included
```

| Rule | Detail |
|---|---|
| it is an `action` | input schema, policy, `rateLimit`, `meter`, `audit` are the action's: refused before a browser starts (`pdf-action.test.ts`). `PRIMITIVE_FACTORIES` row `pdf` |
| only the app's own origin | `route()` must answer a path; a URL, `//host` or a backslash is `X_SCRAPE_PDF_ROUTE_INVALID` (500, terminal). The origin is `APP_URL`, read per call, or `origin: () => …`; neither is `X_SCRAPE_PDF_ORIGIN_MISSING` (500, terminal) |
| an error page is never a document | the page's own status is read after `load` and `document.fonts.ready`: 4xx/5xx is `X_SCRAPE_PDF_ROUTE_FAILED` (502; a 4xx terminal, a 5xx/429 retryable) |
| the layout is checked where `pdf()` is written | `pdfLayoutOf`, as `page.pdf()`: `X_SCRAPE_PDF_OPTIONS_INVALID` at module load |
| one browser per render | `chromePdfRenderer()` launches Chrome through `@ultimat3/scraping/cdp`, prints over raw CDP (`Page.printToPDF`, `pdf-render.ts`, `pdf-cdp-params.ts`) and closes it in a `finally`; no browser outlives a request, none is shared between tenants. A pool is a measured next step, not shipped |
| a bounded number of browsers | at most `maxConcurrent` (default 2 — each Chrome is 150-300 MB) per renderer, and every `pdf()` naming no `renderer` shares ONE. The rest queue for `queueTimeoutMs` (default `timeoutMs`) on the clock, then `X_SCRAPE_PDF_BUSY` (503, retryable) — `pdf-slots.ts`, `pdf-render-slots.test.ts` |
| a dropped request ends its render | the action's `ctx.signal` reaches the renderer: aborted in the queue, it leaves without a slot; aborted mid-print, its browser is killed and the slot freed, and the request's own reason is thrown |
| headers reach the route's origin only | `Fetch.enable` on the page's session (`pdf-fence.ts`): a request to the route's exact origin (scheme, host, port) continues with `headers` added; every other — a user's `<img src="https://elsewhere">`, a redirect off-site, `169.254.169.254` — is failed `BlockedByClient` before it leaves. Never `Network.setExtraHTTPHeaders`, which sent the token everywhere (`pdf-render-fence.test.ts`) |
| the sandbox stays on | the default launch keeps Chrome's sandbox (`pdfLaunchOptions`): a print renders user content. The runtime image ships no Chrome; the app's image supplies it and runs it as non-root, which needs unprivileged user namespaces (or Chrome's setuid helper). A container that cannot grant them fails `X_CDP_LAUNCH_FAILED` quoting "No usable sandbox" — opt out there in one visible line, `chromePdfRenderer({ sandbox: false })`. The e2e driver and `x shot` keep `--no-sandbox` for CI runners |
| the bytes go to storage | `storage().put(key, bytes, { contentType: 'application/pdf' })`; the answer is the key, never the bytes. Serve it with a signed URL |
| tested with no Chrome | `renderer:` takes any `PdfRenderer`; `chromePdfRenderer({ launch })` takes any `{ connection, close }` — `pdf-render.test.ts` drives it over a fake CDP connection |

Open (`As of 2026-11`): the route must be readable by the printing browser — a private one forwards
the app's own short-lived credential through `headers`; no session is minted for it.

## The raw-CDP browser — `@ultimat3/scraping/cdp`

The launcher and connection the e2e driver and `x shot` have used since 22.0.0, moved here from
`@ultimat3/testing` in 31.0.0 because `pdf()` needs them at RUNTIME and testing is a test package.
Its own entry, off `.`, so a caller that only launches loads no job or storage module.
This is every name's one home: `@ultimat3/testing` no longer re-exports them (31.0.0, `X_HELPER_COPY`); its `E2E_ERROR_CODES` still lists the four codes.

| Export | What |
|---|---|
| `findChrome(env)` · `launchChrome({ executable, timeoutMs })` · `launchFoundChrome(env, timeoutMs)` | `CHROME_PATH`, then the platform's install paths; a throwaway profile, the pipe wire, one relaunch |
| `launchReady(options)` · `pageTargetReady(connection, deadlineMs)` · `launchTestMs(launchTimeoutMs)` · `LAUNCH_TEST_MS` | the launch FIXTURE for tests: `launchChrome`, then ready once the page target EXISTS (heard as `Target.targetCreated`, never polled); a test awaiting a launch takes `launchTestMs(…)` as its deadline (`bun run scripts/launch-deadline.ts`, `X_TEST_LAUNCH_DEADLINE`) |
| `cdpConnect({ endpoint, timeoutMs })` · `cdpConnectOver(transport, timeoutMs)` | a CDP connection over a remote WebSocket or any whole-message transport |
| `CdpBrowserMissingError` · `CdpLaunchFailedError` · `CdpCallFailedError` · `CdpTimeoutError` | `X_CDP_BROWSER_MISSING` · `X_CDP_LAUNCH_FAILED` · `X_CDP_CALL_FAILED` · `X_CDP_TIMEOUT`, registered by `cdp-error-codes.ts` |
| `CHROME_CANDIDATES` · `CONTAINER_CHROME_ARGS` · `chromeLaunchFlags` · `LAUNCH_*` · `CLOSE_GRACE_MS` · `LAUNCHED_CLOSE_MS` | the flags and the deadlines, derived, never restated |
| `killTree(pid, platform?)` | everything a group-leading child started, gone and waited for: its POSIX process group (`SIGKILL`, then until the group is empty, bounded by `CLOSE_GRACE_MS`) or its Windows tree (`taskkill /T /F`). The close's own reap, and `@ultimat3/testing`'s `tempTree` disposal |

## What it owns

| Module | Owns |
|---|---|
| `scrape.ts` / `scrape-run.ts` | the factory over `job()`, and one attempt's assembly |
| `page.ts` / `page-over-target.ts` | the driver-blind vocabulary, implemented once |
| `target.ts` / `driver.ts` | the two seams: what a driver answers, and what a session is |
| `driver-cdp.ts` / `cdp-*.ts` | the real browser, over a structural CDP port |
| `dialogs.ts` / `cdp-dialogs.ts` / `cdp-dialog-frames.ts` / `cdp-site-tabs.ts` / `cdp-popups.ts` | JavaScript dialogs and the tabs a site opens |
| `document-replaced.ts` | the moment between two documents: a read asked again, an act never |
| `until-stopped.ts` | a navigation still loading when the run is stopped ends there; one made after the stop goes through |
| `failure-level.ts` | how loud `scrape.failed` is: `failureLogLevels`, and a stopped run at `info` |
| `driver-fake.ts` / `driver-recorded.ts` / `html-target.ts` / `offline-*.ts` | the offline drivers |
| `html-tokens.ts` / `html-references.ts` / `html-tree.ts` / `html-formatting.ts` / `html-rules.ts` | the document a browser builds from an HTML text, by the HTML standard: unclosed elements, character references, document order |
| `html-document.ts` / `html-query.ts` / `html-visible.ts` / `html-a11y.ts` / `html-requests.ts` | what is read from it: selectors (matched by Bun's `HTMLRewriter`), snapshots, visibility, accessibility, the requests a page makes |
| `robots.ts` / `robots-fetch.ts` / `robots-watch.ts` | robots.txt: the rules and the gate, the one read of the file, and the pages reached without `goto()` |
| `page-timeout.ts` | `pageTimeout` as milliseconds, by `@ultimat3/time`'s `parseDuration` |
| `http.ts` / `http-recorded.ts` | the second transport, live and replayed |
| `cookie-scope.ts` / `set-cookie.ts` / `charset.ts` | which cookies a URL may see, which ones a response may set, and the charset a body is written in |
| `intercept.ts` / `pinned-host.ts` / `browser-dial.ts` | `allowHosts`: one name verdict for every driver, then the DNS half for a host a wildcard admitted — resolved and pinned on the HTTP leg and robots read, resolved before release on the browser leg (a private or unresolvable answer is a `refused: 'host'` ring entry). An exact rule and a proxied session are not resolved |
| `auth.ts` / `session-state.ts` | acquire → persist → reuse → validate → burn. The session key encodes each part (`<sanitised>.<digest>`), so two account names that differ only outside `[a-zA-Z0-9._-]` are two sessions. A stored session is sealed. `burnSession(plan, seen)` takes `recordVersion(record)` of the record the run used, so a record another run saved since is not burned |
| `event-prompt.ts` | `eventPrompt()` and `answerPrompt()`: a prompt answered from another process, over the job event bus, with the browser open |
| `cdp-resolver.ts` | a browser rented per session: acquired once, released once |
| `usage.ts` | what one run used, counted where the work happens |
| `secrets.ts` / `secret-search.ts` / `secret-spellings.ts` / `url-secrets.ts` / `browser-record.ts` | what may leave this package — declared secrets, values learned mid-run (`conceal`), the credential-bearing parts of a URL — and how a browser's own string map is read |
| `expect.ts` | the silent-green alarm |
| `watchdog.ts` | the wedge and zombie discipline |
| `pdf-action.ts` / `pdf-render.ts` / `pdf-cdp-params.ts` / `pdf-slots.ts` / `pdf-fence.ts` | `pdf()` over `action`; one page printed over raw CDP; a layout in the protocol's words; the bound on live browsers; the request fence |
| `cdp.ts` / `cdp-launch*.ts` / `cdp-connection.ts` / `cdp-pipe.ts` / `cdp-wire-watch.ts` / `cdp-errors.ts` | `@ultimat3/scraping/cdp`: the raw-CDP launcher and connection (moved from `@ultimat3/testing` in 31.0.0) |
| `capture-clip.ts` | the one framing rule — crop, whole page, or a refusal — checked before any driver sees it |
| `errors.ts` / `error-throws.ts` / `error-throws-session.ts` / `error-throws-tabs.ts` | this package's `X_*` codes and their retry classification |

## Extending it — there is no plugin API, and none is needed

Two mechanisms, both of which the framework already ships:

**1. The driver seam.** `ScrapeDriver` is the extension point, exactly as `jobs`' driver is.
Everything a third-party driver needs is a named export of `src/index.ts`:

```ts
import {
  pageOverTarget,
  type ScrapeDriver,
  type ScrapeHttp,
  type ScrapeSession,
  type ScrapeTarget,
  type SessionInit,
} from '@ultimat3/scraping';

interface MyOptions {
  readonly endpoint: string;
}

// Implement `ScrapeTarget` — every member, all driver-blind; `popup`, `dialogs` and `answerDialogs`
// may wait until the next major — and the vocabulary above it, actionability and frame re-resolution included, comes from `pageOverTarget` unchanged.
declare function myTarget(options: MyOptions, init: SessionInit): Promise<ScrapeTarget>;
declare function myHttp(target: ScrapeTarget, init: SessionInit): ScrapeHttp;

export const myBrowser = (options: MyOptions): ScrapeDriver => ({
  name: 'my-browser',
  async open(init: SessionInit): Promise<ScrapeSession> {
    const target = await myTarget(options, init);
    return {
      driver: 'my-browser',
      page: pageOverTarget(target, {
        clock: init.clock,
        allowHosts: init.rules.allowHosts,
        defaultTimeoutMs: init.timeoutMs,
        secrets: init.secrets,
        robots: init.robots,
        signal: init.signal,
        usage: init.usage,
      }),
      http: myHttp(target, init),
      close: () => target.close(),
    };
  },
});
```

`pageOverTarget` asks robots about `goto()` alone. A driver that sees its own browser's requests asks
`init.robots?.assertAllowed(url)` about the documents a page opens by itself, as the shipped ones do.

**2. Primitives are functions returning values.** An app's house style is a wrapper, not a fork:

```ts
// apps/web/shared/base/bank-scrape.ts — the app's convention, written once
import type { JobHandle } from '@ultimat3/jobs';
import { scrape, type ScrapeDefinition } from '@ultimat3/scraping';
import { disk } from '@ultimat3/storage';

export const bankScrape = <I, R>(over: ScrapeDefinition<I, R>): JobHandle<I> =>
  scrape<I, R>({
    robots: 'obey',
    rate: 0.5,
    block: ['image', 'media', 'font'],
    expect: { minRows: 1, maxDrop: 0.5 },
    artifacts: { storage: () => disk('artifacts') },
    ...over,
  });
```

Nothing downstream can tell the difference: the value is still a `JobHandle`, so the registry, the
manifest and `x jobs show` work on it unchanged.

Where a genuine hook is needed it is a **declared callback field** on the definition — `recover`,
`auth.login`, `auth.validate`, `prompt` — typed, discoverable, one per concern. Never a global
register-a-plugin call ([`docs/idea/19-mechanism-not-convention.md`](../../docs/idea/19-mechanism-not-convention.md)).

## What does NOT ship, and why

| Not shipped | Reason |
|---|---|
| stealth payloads | a framework-shipped payload is a shared, fingerprintable signature handed to every user. Two independent teams reached the same conclusion — one moved stealth into a Chromium fork, another *removed* an injected script because the injection was itself detectable. The hook ships; the payload never does |
| captcha solving | same argument, plus it is not a mechanism — it is a business decision about somebody else's site |
| credential stuffing, lockout-defeating retry | `X_SCRAPE_AUTH_FAILED` is **terminal**, and the refusal is written into the session record so the next attempt fails before reaching a login form. A site that locks an account after three wrong attempts makes a retrying framework the thing that destroys the user's account |
| a `puppeteer-core` dependency | the launcher is passed in (`localBrowser({ launcher: puppeteer })`), the port is structural, and no puppeteer type can reach the vocabulary |

## Errors

Every code carries a cause, a runnable `fix:` and a retry classification — see `src/errors.ts`.
`X_SCRAPE_YIELD_COLLAPSED`, `X_SCRAPE_AUTH_FAILED`, `X_SCRAPE_BLOCKED` and `X_SCRAPE_PAGE_CRASHED`
are the four worth knowing by heart.

`X_SCRAPE_EGRESS_IN_PAYLOAD` is the one that is about the DECLARATION rather than the site: the
exit's password was readable out of the run's own input, so it is in `x_jobs` in the clear.
Enqueue the id of the row that holds the exit, resolve it in `egress`, and rotate the credential.

`X_SCRAPE_CDP_ATTACH_FAILED` names the endpoint by **scheme and host only**, for a fixed `cdpUrl` as
for a resolved one, and cuts every credential-bearing part of the URL out of the launcher's own
message: a provider's connect URL is its access token, and this cause is written to the dead-letter
row.

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `ScrapeError` | any `ScrapeErrorCode` — `SCRAPE_ERROR_CODES` | `src/errors.ts` |

## Boundary

Tier 4. May import tiers 0-3 only — enforced by `bun run scripts/boundaries.ts`.
