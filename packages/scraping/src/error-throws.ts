// One constructor per failure mode, so a throw site is one call and every `cause`/`fix` pair for
// a code is written once. Nothing here interpolates an `unknown` into a cause: an exception from
// a browser is rendered through core's `renderThrowable`, which is the rule `bun run error-render`
// enforces.

import {
  isFixShellSafe,
  isRetryableStatus,
  renderFixShellArg,
  renderThrowable,
} from '@ultimat3/core';
import type { CaptureClip } from './capture-clip';
import { ScrapeError } from './errors';
import { SECRET_PLACEHOLDER } from './secrets';
import { endpointLabel, urlSecretValues } from './url-secrets';

/**
 * Two shapes of the same failure, one code. `name` is the driver a definition ASKED for; `scrape`
 * is passed when there is no driver at all to name — and that is the reachable case, so the cause
 * has to read as one. It said `no scrape driver named "orders.daily" is installed`, naming the
 * scrape as a driver, which sends its reader hunting for a driver nobody ever declared.
 */
export const driverUnknown = (
  name: string | undefined,
  installed: readonly string[],
  scrape?: string,
): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_DRIVER_UNKNOWN',
    cause:
      scrape === undefined
        ? `no scrape driver named "${name ?? 'none'}" is installed; installed: ${installed.join(', ') || 'none'}`
        : `scrape "${scrape}" has no browser driver: apps/<app>/runtime.ts names no scrapeDriver and the definition declares no driver; installed: ${installed.join(', ') || 'none'}`,
    fix: 'export const runtime = { scrapeDriver: localBrowser() }   # apps/<app>/runtime.ts — or pass driver: fakeBrowser() on the scrape() definition',
    meta: { driver: name ?? 'none', ...(scrape === undefined ? {} : { scrape }) },
  });

/**
 * The launcher's own words with every credential-bearing part of `url` cut out. A library's
 * connect error repeats the URL it was handed — `Unexpected server response: 401 for wss://…
 * ?token=…` — so naming scheme and host in the cause is not enough on its own.
 */
const renderWithout = (thrown: unknown, url: string): string => {
  let text = renderThrowable(thrown);
  const values = [...urlSecretValues(url)].sort((a, b) => b.length - a.length);
  for (const value of values) text = text.split(value).join(SECRET_PLACEHOLDER);
  return text;
};

/**
 * SCHEME AND HOST ONLY, for every CDP URL — a fixed one included. A provider's connect URL carries
 * its access token in the query or the path, this error's cause is written to the dead-letter row
 * and printed by `x jobs show`, and a `cdpUrl` read from the environment is that same URL. The
 * host is what tells a reader which endpoint refused; nothing after it is theirs to print.
 */
export const cdpAttachFailed = (cdpUrl: string, thrown: unknown): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_CDP_ATTACH_FAILED',
    cause: `the CDP endpoint ${endpointLabel(cdpUrl)} refused the attach: ${renderWithout(thrown, cdpUrl)}`,
    fix: 'curl "$CDP_URL/json/version" to confirm the endpoint answers, then pass that webSocketDebuggerUrl to remoteBrowser({ cdpUrl })',
    meta: { cdpUrl: endpointLabel(cdpUrl) },
  });

/**
 * The resolver itself failed — the provider's API, not the browser it would have handed over. The
 * same code and the same retryable classification: "no browser to attach to yet" is one fact,
 * whichever call discovered it.
 */
export const cdpResolveFailed = (scrape: string, thrown: unknown): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_CDP_ATTACH_FAILED',
    cause: `the CdpResolver on remoteBrowser({ cdpUrl }) could not rent a browser for scrape "${scrape}": ${renderThrowable(thrown)}`,
    fix: "run the resolver's own request by hand against the provider to see its answer, then correct the credential or the endpoint the resolver passed to remoteBrowser({ cdpUrl }) uses",
    meta: { scrape },
  });

/**
 * What separates "there is no browser" from "the browser stopped answering". Both arrive at the
 * same `catch` around `launch()` (`driver-cdp.ts`), and only one of them is worth a second attempt.
 *
 * Matched on the LAUNCHER'S OWN WORDS rather than on a flag this function could be passed, because
 * the launch site hands it one `unknown` and nothing else. Every entry below is a message a browser
 * library or the kernel emits for a browser that is not there, and none of them is producible by a
 * page that merely went away mid-run — which is what keeps the split honest at `cdp-target.ts`'s
 * call site, where the browser demonstrably existed.
 *
 * Lowercase, and compared against a lowercased render, so a library re-capitalising its own message
 * does not silently turn a permanent misconfiguration back into five retries.
 */
const BROWSER_ABSENT_SIGNS: readonly string[] = [
  // puppeteer-core ships no browser and has no default: this is its whole message when nothing was
  // configured — ``An `executablePath` or `channel` must be specified for `puppeteer-core```.
  'must be specified',
  // `spawn /usr/bin/google-chrome ENOENT` — an executablePath naming a file that is not there,
  // which is what a CHROME_PATH left over from another machine is.
  'enoent',
  // The binary is there and this uid may not execute it. Attempt 2 runs as the same user.
  'eacces',
  // The two spellings puppeteer has shipped for "I looked for a browser and found none".
  'could not find chrome',
  'could not find browser',
  'was not found at the configured executablepath',
];

const browserIsAbsent = (thrown: unknown): boolean => {
  const text = renderThrowable(thrown).toLowerCase();
  return BROWSER_ABSENT_SIGNS.some((sign) => text.includes(sign));
};

/**
 * A launch or a page call that failed. TWO codes, because the two failures have opposite answers.
 *
 * `X_SCRAPE_BROWSER_UNREACHABLE` is transport and stays retryable: a browser that was there is
 * gone, and attempt 2 may find it back.
 *
 * `X_SCRAPE_BROWSER_MISSING` is a misconfiguration and is terminal. Its fix used to read "raise
 * watchdog: { idleMs } on the scrape() definition … otherwise re-run once the browser host is
 * back", which on the `x shot` path names a definition that does not exist and an act that never
 * helps — while the retry table spent five browser launches proving it.
 */
export const browserUnreachable = (driver: string, thrown: unknown): ScrapeError =>
  browserIsAbsent(thrown)
    ? new ScrapeError({
        code: 'X_SCRAPE_BROWSER_MISSING',
        cause: `the ${driver} driver has no browser to launch: ${renderThrowable(thrown)}`,
        fix: 'localBrowser({ launcher, executablePath: env.CHROME_PATH })   // after installing a Chrome or Chromium — or attach to one somebody else is running: remoteBrowser({ cdpUrl: env.SCRAPE_CDP_URL })',
        meta: { driver },
      })
    : new ScrapeError({
        code: 'X_SCRAPE_BROWSER_UNREACHABLE',
        cause: `the ${driver} browser stopped answering: ${renderThrowable(thrown)}`,
        fix: 'watchdog: { idleMs: 300_000 }   // on the scrape() definition if the site is genuinely slow — otherwise re-run once the browser host is back',
        meta: { driver },
      });

export const profileLocked = (profileDir: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_PROFILE_LOCKED',
    cause: `another browser process holds the profile at ${profileDir}`,
    // `profileDir` is the app's — `localBrowser({ profileDir })`, and a multi-tenant run composes
    // it from a tenant id — and this is the one line in this package that leads with `rm`.
    //
    // A COMMAND or PROSE, never a mixture of the two, and both halves were wrong. The trailing
    // sentence was bare text after an `rm` operand, so pasting the line deleted `once`, `no`,
    // `browser` and four more names out of the current directory; and for a path a shell would
    // read, the placeholder that replaced it — `<the profile directory …>` — is redirection
    // syntax rather than a path, so the "command" could not run at all. So the safe branch puts
    // the explanation behind a `#` and the unsafe one drops the command entirely.
    fix: isFixShellSafe(profileDir)
      ? `rm -f ${renderFixShellArg(profileDir, '')}/SingletonLock   # only once no browser is using it, or give this run its own localBrowser({ profileDir })`
      : "localBrowser({ profileDir: '<a directory of its own>' })   // or, once no browser is using it, delete the SingletonLock file inside the profile directory the cause names",
    meta: { profileDir },
  });

export const hostBlocked = (url: string, allowed: readonly string[]): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_HOST_BLOCKED',
    cause: `the page requested ${url}, and allowHosts lists ${allowed.join(', ') || 'nothing'}`,
    fix: `allowHosts: [${allowed.map((host) => `'${host}'`).join(', ')}, '<the host above>']   // on the scrape() definition`,
    meta: { url, allowed },
  });

export const selectorMissing = (selector: string, url: string, waitedMs: number): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_SELECTOR_MISSING',
    cause: `"${selector}" never appeared on ${url} within ${String(waitedMs)}ms`,
    fix: `page.waitFor(selector, { timeout: ${String(waitedMs * 2)} })   // raise the timeout — or open the run's page.html artifact and re-derive the selector`,
    meta: { selector, url, waitedMs },
  });

export const notActionable = (selector: string, reason: string, waitedMs: number): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_NOT_ACTIONABLE',
    cause: `"${selector}" is present and ${reason} after ${String(waitedMs)}ms`,
    fix: 'page.waitFor(selector, { state: "enabled" })   // wait for the state that unblocks it — or dismiss whatever overlays it before the click',
    meta: { selector, reason, waitedMs },
  });

/**
 * Declared, and structurally unable to fire. `maxDrop` is a fraction of a TRAILING MEDIAN, and the
 * only source of one is a `history:` store — with none, `guardYield` reads an empty array and the
 * `MIN_BASELINE_RUNS` gate is true forever, so the alarm never raises `X_SCRAPE_YIELD_COLLAPSED`
 * on any run. Two halves that must be set together, where setting one alone did nothing and
 * nothing said so.
 */
export const yieldHistoryMissing = (scrapeName: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_YIELD_HISTORY_MISSING',
    cause: `scrape "${scrapeName}" declares expect.maxDrop with no history: store, so there is no baseline to measure a drop against and the alarm can never fire`,
    fix: `history: memoryYieldHistory()   // on scrape("${scrapeName}") for a test, or your own YieldHistory in production — or drop expect.maxDrop and keep expect.minRows, which needs no baseline`,
    meta: { scrape: scrapeName },
  });

export const scrapeTimeout = (what: string, ms: number): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_TIMEOUT',
    cause: `${what} exceeded its ${String(ms)}ms budget`,
    fix: "timeout: '15m'   // raise it on the scrape() definition — or split the pass so each step.run stays inside one budget",
    meta: { what, ms },
  });

export const wedged = (what: string, idleMs: number): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_WEDGED',
    cause: `${what} produced no browser activity for ${String(idleMs)}ms, so the process was killed`,
    fix: 'watchdog: { idleMs: 300_000 }   // on the scrape() definition if the site is genuinely this slow — or call page.activity() from the channel the framework cannot see (your own CDP session, a warm-up); otherwise re-run — the browser was closed and its session is gone',
    meta: { what, idleMs },
  });

/**
 * The watchdog's SECOND way of ending a run, and its OWN code rather than `X_SCRAPE_WEDGED`.
 *
 * An exact `cause:` cannot rescue a wrong title. A reader who hits this runs
 * `x errors explain X_SCRAPE_WEDGED`, reads "the browser stopped answering and was killed", and
 * goes to investigate a page that is fine — the browser never stopped answering, the guard's own
 * loop died on code the DEFINITION supplied. Two events with two different subsystems and two
 * opposite fixes are two codes, and the classifications differ with them: a wedge is retryable,
 * this is terminal (`errors.ts`).
 *
 * Reachable through the `SleepClock` seam and the driver's `kill()`, both of which a third party
 * writes. Leaving the loop dead and quiet is the alternative, and that is incident #1 with no
 * guard armed at all.
 */
export const watchdogStopped = (what: string, thrown: unknown): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_WATCHDOG_STOPPED',
    cause: `the wedge watchdog for ${what} stopped measuring browser activity: ${renderThrowable(thrown)}`,
    fix: "import { systemClock } from '@ultimat3/core';   // then clock: systemClock, or drop the custom clock: from the scrape() definition and any clock: line in apps/<app>/runtime.ts — systemClock is the only SleepClock whose sleep() cannot reject — then re-run",
    meta: { what },
  });

export const pageCrashed = (url: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_PAGE_CRASHED',
    cause: `the renderer for ${url} died mid-run, so this attempt's page state is gone`,
    fix: 'concurrency: 1   // lower it on the scrape() definition, or raise the container memory limit in docker-compose.prod.yml — a crashed renderer is out of memory far more often than it is a bug',
    meta: { url },
  });

export const outputInvalid = (name: string, detail: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_OUTPUT_INVALID',
    cause: `scrape "${name}" produced rows its extract schema rejects: ${detail}`,
    fix: "align the extract schema with the page — the run's page.html artifact holds the markup the rows came from",
    meta: { scrape: name },
  });

export const downloadTimeout = (ms: number, url: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_DOWNLOAD_TIMEOUT',
    cause: `no download landed within ${String(ms)}ms of the trigger on ${url}`,
    fix: `page.download({ timeout: ${String(ms * 2)} })   // raise the timeout — or confirm the trigger is the element that starts the download`,
    meta: { ms, url },
  });

/**
 * The silent-green alarm. A scraper that succeeds and returns nothing stays green for weeks, and
 * every field of this cause is there so the first read answers "was it always this low, or did it
 * fall off a cliff today?" without opening a dashboard.
 */
export const yieldCollapsed = (input: {
  readonly scrape: string;
  readonly rows: number;
  readonly reason: 'min-rows' | 'drop';
  readonly minRows?: number | undefined;
  readonly baseline?: number | undefined;
  readonly maxDrop?: number | undefined;
}): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_YIELD_COLLAPSED',
    cause:
      input.reason === 'min-rows'
        ? `scrape "${input.scrape}" returned ${String(input.rows)} rows and declares expect.minRows ${String(input.minRows)}`
        : `scrape "${input.scrape}" returned ${String(input.rows)} rows against a trailing median of ${String(input.baseline)}, past the ${String(Math.round((input.maxDrop ?? 0) * 100))}% drop expect.maxDrop allows`,
    fix: "open the run's page.html artifact and compare it with the extract selectors — a collapse is the page changing far more often than the data changing",
    meta: {
      scrape: input.scrape,
      rows: input.rows,
      reason: input.reason,
      minRows: input.minRows,
      baseline: input.baseline,
      maxDrop: input.maxDrop,
    },
  });

/** `rule` is the `Disallow:` path that decided; absent when the file could not be read at all. */
export const robotsDisallowed = (url: string, agent: string, rule?: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_ROBOTS_DISALLOWED',
    cause: `robots.txt disallows ${url} for user-agent "${agent}"`,
    fix: "robots: { ignore: '<the written reason this run is permitted>' }   // on the scrape() definition — or scrape a path robots.txt allows",
    meta: { url, agent, ...(rule === undefined ? {} : { rule }) },
  });

export const fixtureMissing = (url: string, dir: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_FIXTURE_MISSING',
    cause: `the fixture driver has no recording of ${url} under ${dir}, and an offline driver never reaches the network`,
    fix: `{ "url": ${JSON.stringify(url)}, "html": "…" }   // a recording file under ${dir} — or point fixtureBrowser() at the directory that already holds it`,
    meta: { url, dir },
  });

export const fixtureStale = (url: string, ageMs: number, maxAgeMs: number): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_FIXTURE_STALE',
    cause: `the recording of ${url} ${
      Number.isFinite(ageMs)
        ? `is ${String(Math.round(ageMs / 86_400_000))} days old`
        : 'has a recordedAt that is not a date'
    } and fixtureBrowser declares maxAge ${String(Math.round(maxAgeMs / 86_400_000))} days`,
    fix: `fixtureBrowser(dir, { maxAge: ${String(maxAgeMs * 2)} })   // with the reason an old recording still proves something — or re-record the fixture directory`,
    meta: { url, ageMs, maxAgeMs },
  });

export const remoteRequired = (driver: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_REMOTE_REQUIRED',
    cause: `the ${driver} driver attaches to a browser somebody else started and was given no cdpUrl`,
    fix: 'remoteBrowser({ cdpUrl: env.SCRAPE_CDP_URL })   // or localBrowser({ launcher }) to start one in this container',
    meta: { driver },
  });

export const recoverRefused = (name: string, reason: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_RECOVER_REFUSED',
    cause: `the recover hook on scrape "${name}" declined this failure: ${reason}`,
    fix: "widen recover() to handle this failure, or drop recover: and let the job's retry policy own it",
    meta: { scrape: name, reason },
  });

export const secretExposed = (artifact: string, url: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_SECRET_EXPOSED',
    cause: `a ${artifact} of ${url} was requested after a secret was typed into this page, and pixels cannot be redacted afterwards`,
    fix: 'await page.html()   // instead — page HTML is redacted by value and password fields are blanked — or take the capture before the secret is typed',
    meta: { artifact, url },
  });

/**
 * A non-2xx from the HTTP leg. The per-instance override that `errors.ts` reserves for this code:
 * the code is registered `retryable`, and only a PERMANENT status downgrades an instance.
 *
 * Which 4xx are permanent is `@ultimat3/core`'s `isRetryableStatus` and not this package's opinion.
 * Scraping had the framework's fifth copy of that table and it had drifted: `status !== 429` alone
 * made a 408, a 409 and a 425 terminal here while `cache`, `mail` and `ai` all called them
 * retryable — and terminal is not documentation, it dead-letters the run on the attempt that threw
 * it (`packages/jobs/src/retry-classification.ts`), so a scrape burned a five-attempt policy on one
 * request timeout. Nothing about a SCRAPE argues for a different answer: the statuses that could,
 * 401 and 403, are permanent in core's table too and stay terminal here.
 *
 * The 4xx window stays because it is the range this override speaks for. A sub-400 non-ok — a 304
 * is the reachable one — keeps the code's registered `retryable`: an early dead-letter on a status
 * no table in the framework classifies is the expensive way to guess.
 */
export const httpFailed = (url: string, status: number, body: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_HTTP_FAILED',
    cause: `${url} answered ${String(status)}: ${body}`,
    fix: 'page.network()   // lists every URL the page actually fetched: confirm the endpoint the browser leg calls is the one this request names',
    meta: { url, status },
    retry: status >= 400 && status < 500 && !isRetryableStatus(status) ? 'terminal' : 'retryable',
  });

/**
 * The body outgrew its cap. `AbortSignal.timeout` bounds TIME, not bytes — a 30s stream at 50MB/s
 * is a 1.5GB allocation — so a hostile or merely paginated endpoint could OOM-kill the worker
 * mid-run, taking every other job on it with it.
 */
export const bodyTooLarge = (url: string, readBytes: number, maxBytes: number): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_BODY_TOO_LARGE',
    cause: `${url} sent more than ${String(maxBytes)} bytes (${String(readBytes)} read before the read was cancelled)`,
    fix: `http.request(url, { maxBytes: ${String(maxBytes * 2)} })   // raise the cap on this one call — or ask the endpoint for a page instead of the whole collection`,
    meta: { url, readBytes, maxBytes },
  });

/**
 * The chain never settled. Its own code rather than `X_SCRAPE_HTTP_FAILED`, because the two send
 * their reader to different places: that one means the site answered and said no, this one means
 * the site kept pointing somewhere else and the leg stopped asking. `hops` is quoted so the cause
 * is falsifiable against the ring — `page.network()` holds one entry per hop, each with the URL
 * that was really requested rather than the one the caller wrote.
 */
export const redirectLoop = (url: string, lastUrl: string, hops: number): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_REDIRECT_LOOP',
    cause: `${url} redirected ${String(hops)} times without answering; the last hop pointed at ${lastUrl}`,
    fix: 'page.network()   // lists every hop this leg took: request the URL the chain settles on — or repair the session: a chain that never ends is a login redirecting to a page that redirects back to the login',
    meta: { url, lastUrl, hops },
  });

/**
 * TERMINAL, and the retry table cannot be talked out of it. A site that locks an account after
 * three wrong attempts turns a retrying framework into the thing that destroys the user's
 * account, so this failure ends the run — no backoff, no recovery hook, no second attempt.
 */
export const authFailed = (scrape: string, detail: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_AUTH_FAILED',
    cause: `scrape "${scrape}" was refused by the site's login: ${detail}`,
    fix: 'correct the credential in .env.local for the name listed in secrets: on the scrape() definition — this run will NOT be retried, deliberately: a second wrong attempt is how an account gets locked',
    meta: { scrape },
  });

export const scrapeSessionExpired = (scrape: string, key: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_SESSION_EXPIRED',
    cause: `the stored session ${key} for scrape "${scrape}" failed its validate() probe and the definition declares no auth.login`,
    fix: `auth: { login }   // on scrape("${scrape}") so an expired session can be replaced — or drop auth.validate and let the body handle the logged-out page`,
    meta: { scrape, key },
  });

export const promptUnanswered = (scrape: string, label: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_PROMPT_UNANSWERED',
    cause: `scrape "${scrape}" asked for "${label}" and no prompt handler was declared`,
    fix: `{ prompt: async ({ label }) => await otpFor(label) }   // on scrape("${scrape}") — a code that arrives out of band needs somewhere to come from`,
    meta: { scrape, label },
  });

/**
 * The identity is spent. Retryable — and the run BURNS the session before the retry, because a
 * flagged profile stays flagged and reloading it re-trips the same block every time.
 */
export const blocked = (scrape: string, url: string, detail: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_BLOCKED',
    cause: `scrape "${scrape}" was refused by ${url}: ${detail}`,
    fix: 'rate: 0.5   // lower it on the scrape() definition if this repeats — the session is burned and the next attempt starts a new identity',
    meta: { scrape, url },
  });

/**
 * The crop rectangle's three refusals, one code. Each is a caller's DECLARATION being impossible
 * rather than a site behaving badly, so each names the edit that fixes it — and the alternative in
 * every case is a picture that looks like a successful capture and is not of what was asked for.
 */
const clipText = (clip: CaptureClip): string =>
  `${String(clip.width)}x${String(clip.height)} at ${String(clip.x)},${String(clip.y)}`;

export const captureFramingConflict = (clip: CaptureClip): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_CAPTURE_INVALID',
    cause: `this capture names both fullPage: true and clip ${clipText(clip)}, and a browser silently honours one of them without saying which`,
    fix: 'page.screenshot({ clip })   // drop fullPage: a clip is already the whole request — or page.screenshot({ fullPage: true }) for the whole page',
    meta: { clip: { ...clip }, fullPage: true },
  });

export const captureClipEmpty = (clip: CaptureClip, reason: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_CAPTURE_INVALID',
    cause: `the clip ${clipText(clip)} ${reason}, so the capture would answer a blank picture that reads as a success`,
    fix: "await page.query('<selector>')   // measure the element first: it answers a box with a positive width and height — pass that rectangle as clip",
    meta: { clip: { ...clip } },
  });

export const captureClipOnPdf = (clip: CaptureClip): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_CAPTURE_INVALID',
    cause: `page.pdf() was given the clip ${clipText(clip)} and a PDF has no crop rectangle — the print engine paginates the whole document`,
    fix: 'page.screenshot({ clip })   // for one component — or page.pdf() with no clip for the document',
    meta: { clip: { ...clip } },
  });

/**
 * A chord that cannot be pressed. Refused before ANY key goes down, which is the reason it is a
 * parse and not a try: `press()` holds every modifier, presses the key, then releases — and a
 * chord refused halfway through would leave `Control` held on the page for every later verb.
 * Terminal for `X_SCRAPE_CAPTURE_INVALID`'s reason: the chord is the caller's own literal.
 */
export const keyInvalid = (chord: string, reason: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_KEY_INVALID',
    cause: `the key chord ${JSON.stringify(chord)} ${reason}`,
    fix: "page.press('Meta+K')   // a chord is zero or more of Meta, Control, Alt, Shift joined by '+' and then the key — 'Escape', 'Shift+Tab' — in the browser's own key names",
    meta: { chord },
  });
