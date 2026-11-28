// The X_* codes owned by @ultimat3/scraping, and — the half that carries the weight — their
// retry classification. A scraper's whole operational question is "was that the site being slow
// or the site being different?", so every code here is registered as `retryable` or `terminal`
// once, in this file, rather than re-decided by whichever `catch` saw it.

import type { ErrorRetry } from '@ultimat3/core';
import { registerErrorCodes, registerErrorRetry, UltimateError } from '@ultimat3/core';

/** Codes this package declares and owns. */
export const SCRAPE_OWNED_ERROR_CODES = [
  'X_SCRAPE_DRIVER_UNKNOWN',
  'X_SCRAPE_CDP_ATTACH_FAILED',
  'X_SCRAPE_BROWSER_UNREACHABLE',
  'X_SCRAPE_BROWSER_MISSING',
  'X_SCRAPE_PROFILE_LOCKED',
  'X_SCRAPE_HOST_BLOCKED',
  'X_SCRAPE_SELECTOR_MISSING',
  'X_SCRAPE_NOT_ACTIONABLE',
  'X_SCRAPE_TIMEOUT',
  'X_SCRAPE_WEDGED',
  'X_SCRAPE_WATCHDOG_STOPPED',
  'X_SCRAPE_PAGE_CRASHED',
  'X_SCRAPE_OUTPUT_INVALID',
  'X_SCRAPE_YIELD_COLLAPSED',
  'X_SCRAPE_YIELD_HISTORY_MISSING',
  'X_SCRAPE_DOWNLOAD_TIMEOUT',
  'X_SCRAPE_ROBOTS_DISALLOWED',
  'X_SCRAPE_FIXTURE_MISSING',
  'X_SCRAPE_FIXTURE_STALE',
  'X_SCRAPE_REMOTE_REQUIRED',
  'X_SCRAPE_RECOVER_REFUSED',
  'X_SCRAPE_SECRET_EXPOSED',
  'X_SCRAPE_CAPTURE_INVALID',
  'X_SCRAPE_HTTP_FAILED',
  'X_SCRAPE_BODY_TOO_LARGE',
  'X_SCRAPE_REDIRECT_LOOP',
  'X_SCRAPE_AUTH_FAILED',
  'X_SCRAPE_SESSION_EXPIRED',
  'X_SCRAPE_PROMPT_UNANSWERED',
  'X_SCRAPE_BLOCKED',
  'X_SCRAPE_KEY_INVALID',
  'X_SCRAPE_EGRESS_UNSUPPORTED',
  'X_SCRAPE_EGRESS_IN_PAYLOAD',
  'X_SCRAPE_LAUNCH_ARGS_INVALID',
  'X_SCRAPE_PDF_OPTIONS_INVALID',
  'X_SCRAPE_PDF_ORIGIN_MISSING',
  'X_SCRAPE_PDF_ROUTE_INVALID',
  'X_SCRAPE_PDF_ROUTE_FAILED',
  'X_SCRAPE_PDF_BUSY',
  'X_SCRAPE_LAUNCHER_INCOMPLETE',
  'X_SCRAPE_FRAME_OUT_OF_PROCESS',
] as const;

/**
 * `X_NOT_IMPLEMENTED` is `@ultimat3/core`'s, listed because it shipped in this exported list and a
 * code never leaves one. Nothing in this package raises it any more: since 2026-11-15 every port
 * method answers on every driver (`port-complete.test.ts`). `X_ENV_MISSING` is core's too: a
 * declared secret with no value in the environment is a missing environment variable, not a
 * scraping concept needing its own code. No title is kept here for either — one code, one owner,
 * or the two copies drift.
 */
export const SCRAPE_BORROWED_ERROR_CODES = ['X_NOT_IMPLEMENTED', 'X_ENV_MISSING'] as const;

export const SCRAPE_ERROR_CODES = [
  ...SCRAPE_OWNED_ERROR_CODES,
  ...SCRAPE_BORROWED_ERROR_CODES,
] as const;

export type ScrapeOwnedErrorCode = (typeof SCRAPE_OWNED_ERROR_CODES)[number];
export type ScrapeErrorCode = (typeof SCRAPE_ERROR_CODES)[number];

export const SCRAPE_ERROR_TITLES: Readonly<Record<ScrapeOwnedErrorCode, string>> = {
  X_SCRAPE_DRIVER_UNKNOWN: 'no browser driver is installed for this run',
  X_SCRAPE_CDP_ATTACH_FAILED: 'the CDP endpoint refused the attach',
  X_SCRAPE_BROWSER_UNREACHABLE: 'the browser went away mid-run',
  X_SCRAPE_BROWSER_MISSING: 'there is no browser on this machine for the driver to launch',
  X_SCRAPE_PROFILE_LOCKED: 'another process holds this browser profile',
  X_SCRAPE_HOST_BLOCKED: 'the page asked for a host allowHosts does not list',
  X_SCRAPE_SELECTOR_MISSING: 'the selector never appeared inside its window',
  X_SCRAPE_NOT_ACTIONABLE: 'the element is present and cannot be acted on',
  X_SCRAPE_TIMEOUT: 'the step exceeded its wall-clock budget',
  X_SCRAPE_WEDGED: 'the browser stopped answering and was killed',
  X_SCRAPE_WATCHDOG_STOPPED: 'the wedge watchdog stopped measuring and the run was ended',
  X_SCRAPE_PAGE_CRASHED: 'the renderer process died',
  X_SCRAPE_OUTPUT_INVALID: 'the extracted rows do not match the extract schema',
  X_SCRAPE_YIELD_COLLAPSED: 'the run succeeded and returned far too little',
  X_SCRAPE_YIELD_HISTORY_MISSING:
    'a maxDrop is declared and no history store can supply its baseline',
  X_SCRAPE_DOWNLOAD_TIMEOUT: 'the download never landed',
  X_SCRAPE_ROBOTS_DISALLOWED: 'robots.txt disallows this path',
  X_SCRAPE_FIXTURE_MISSING: 'the fixture driver has no recording for this request',
  X_SCRAPE_FIXTURE_STALE: 'the recording is older than the fixture max age',
  X_SCRAPE_REMOTE_REQUIRED: 'this driver needs a cdpUrl and was given none',
  X_SCRAPE_RECOVER_REFUSED: 'the recovery hook declined to recover this failure',
  X_SCRAPE_SECRET_EXPOSED: 'an artifact would have carried a secret this run typed',
  X_SCRAPE_CAPTURE_INVALID: 'the capture names a framing no picture can be taken with',
  X_SCRAPE_HTTP_FAILED: 'the site answered the HTTP leg with a non-2xx status',
  X_SCRAPE_BODY_TOO_LARGE: 'the HTTP response body passed its byte cap',
  X_SCRAPE_REDIRECT_LOOP: 'the HTTP leg followed its hop limit of redirects without an answer',
  X_SCRAPE_AUTH_FAILED: 'the credentials were rejected',
  X_SCRAPE_SESSION_EXPIRED: 'the restored session is no longer valid and nothing can renew it',
  X_SCRAPE_PROMPT_UNANSWERED: 'a login step asked for a code and nothing answered',
  X_SCRAPE_BLOCKED: 'the site refused this client — the identity is spent',
  X_SCRAPE_KEY_INVALID: 'the key chord names no key a browser can press',
  X_SCRAPE_EGRESS_UNSUPPORTED: 'this driver cannot give the session the exit the run asked for',
  X_SCRAPE_EGRESS_IN_PAYLOAD: 'the run exit carries a credential that is also in the job payload',
  X_SCRAPE_LAUNCH_ARGS_INVALID:
    'the launch options carry arguments this driver cannot hand the browser',
  X_SCRAPE_PDF_OPTIONS_INVALID:
    'the PDF request names no single page size a print engine can lay out',
  X_SCRAPE_PDF_ORIGIN_MISSING: 'pdf() has no origin to render the route on',
  X_SCRAPE_PDF_ROUTE_INVALID: 'a pdf() route is not a path on this app',
  X_SCRAPE_PDF_ROUTE_FAILED: 'the route pdf() printed answered an error status',
  X_SCRAPE_PDF_BUSY: 'every pdf() render slot stayed busy past the queue deadline',
  X_SCRAPE_LAUNCHER_INCOMPLETE:
    "the launcher's page or browser lacks a method the driver forwards to",
  X_SCRAPE_FRAME_OUT_OF_PROCESS:
    'the frame runs in another renderer process the page session cannot read',
};

// One unconditional call, so a second package claiming one of these codes throws
// X_ERROR_CODE_DUPLICATE instead of losing silently to whichever module imported first.
registerErrorCodes(
  Object.fromEntries(Object.entries(SCRAPE_ERROR_TITLES).map(([code, title]) => [code, { title }])),
  { owner: 'framework' },
);

/**
 * The retry table, which is this package's most load-bearing declaration: a worker reads it to
 * decide whether attempt 2 is worth running, and both wrong answers cost real money.
 *
 * The rule used, stated once: **retryable means the same code, run again, has a real chance of a
 * different answer.** Transport, budget and liveness faults qualify. Everything that says "the
 * page is not the page this scraper was written against" does not — attempt 5 hammers a site with
 * a request that cannot succeed, and on an authenticated target that is how three wrong attempts
 * lock an account. `X_SCRAPE_YIELD_COLLAPSED` is deliberately terminal for the same reason: a run
 * that returned nothing is a human's problem, not a queue's.
 */
export const SCRAPE_ERROR_RETRY = {
  X_SCRAPE_CDP_ATTACH_FAILED: 'retryable',
  // Retryable, and it now means ONLY what its title says: a browser that was there and stopped
  // answering. It used to be raised for a launch that failed because there was no browser to
  // launch at all, which the same run repeated five times — `X_SCRAPE_BROWSER_MISSING` below is
  // that half, split out and terminal.
  X_SCRAPE_BROWSER_UNREACHABLE: 'retryable',
  X_SCRAPE_TIMEOUT: 'retryable',
  X_SCRAPE_WEDGED: 'retryable',
  X_SCRAPE_DOWNLOAD_TIMEOUT: 'retryable',
  // Retryable AND it burns the session first (`scrape-run.ts`). Retrying a block on the SAME
  // persisted identity re-trips it every time: the flagged cookies are the thing being refused,
  // so the retry has to arrive as somebody else or it is arithmetic, not a retry.
  X_SCRAPE_BLOCKED: 'retryable',
  // Non-2xx is transient far more often than not (408, 429, 502, a deploy). A 4xx that is
  // genuinely permanent is thrown with a per-instance `terminal` override, which `UltimateError`
  // supports — one code, and the throw site decides, because the same status is both at different
  // sites. WHICH 4xx are permanent is not decided here: `httpFailed` reads core's
  // `isRetryableStatus`, the framework's one table, so this leg cannot drift from `cache`, `mail`
  // and `ai` again — it had, on 408, 409 and 425.
  X_SCRAPE_HTTP_FAILED: 'retryable',
  // Everything below is terminal, and each one is listed rather than left to the default so that
  // deleting a line is a visible decision.
  X_SCRAPE_DRIVER_UNKNOWN: 'terminal',
  // TERMINAL where its sibling `X_SCRAPE_BROWSER_UNREACHABLE` is retryable, and the difference IS
  // the reason the two codes are separate. "The browser host went away" is transport — attempt 2
  // may find it back. "There is no browser binary on this box, or none was configured" is a
  // MISCONFIGURATION: attempt 2 spawns the same absent path, five times, on a five-attempt policy,
  // and on an authenticated target that is five arrivals at a login for no chance of a different
  // answer. Measured on `x shot`, where there is no `scrape()` definition to raise a watchdog on
  // and re-running never helps. The repair is an install or an `executablePath`, so a human decides.
  X_SCRAPE_BROWSER_MISSING: 'terminal',
  X_SCRAPE_PROFILE_LOCKED: 'terminal',
  X_SCRAPE_HOST_BLOCKED: 'terminal',
  X_SCRAPE_SELECTOR_MISSING: 'terminal',
  X_SCRAPE_NOT_ACTIONABLE: 'terminal',
  // A renderer that died takes its tab's state with it. Every retry so far in this package is a
  // retry of an attempt that could still be somewhere; this one cannot, and a re-run of a
  // half-submitted form is the incident, not the recovery.
  X_SCRAPE_PAGE_CRASHED: 'terminal',
  X_SCRAPE_OUTPUT_INVALID: 'terminal',
  // A response size is a property of the endpoint, not of the moment: attempt 2 buffers the same
  // gigabyte and dies the same way. The fix is a number on the request, so a human decides it.
  X_SCRAPE_BODY_TOO_LARGE: 'terminal',
  // A chain that does not settle is a property of the endpoint and of the session that reaches it,
  // not of the moment: attempt 2 restores the same cookies and walks the same ten hops. The
  // reachable case is a login redirecting to a page that redirects back to the login, and the
  // repair is a credential or a URL — a human's edit, not a queue's second try.
  X_SCRAPE_REDIRECT_LOOP: 'terminal',
  X_SCRAPE_YIELD_COLLAPSED: 'terminal',
  // A declaration error, raised by `scrape()` before any attempt exists — there is no run to
  // retry, and the same definition would refuse identically forever.
  X_SCRAPE_YIELD_HISTORY_MISSING: 'terminal',
  // A declaration error too, and the early dead letter is the CORRECT answer here: the rectangle
  // is the caller's own literal, attempt 2 passes the identical one, and a retry is a browser
  // launch and a login for no chance of a different verdict. Refused before any driver runs, so
  // there is no half-done capture to resume.
  X_SCRAPE_CAPTURE_INVALID: 'terminal',
  // TERMINAL where its sibling `X_SCRAPE_WEDGED` is retryable, and the difference IS the reason
  // the two codes are separate. A wedge is the site or the browser being slow — the definition of
  // "run it again and it may go differently". This is the guard's own loop dying on code the
  // DEFINITION supplied: a `SleepClock` an app wrote, reached identically on attempt 2. Retrying
  // launches a real browser five times to die at the first poll, and on an authenticated target
  // that is five arrivals at a login for no chance of a different answer — the rule this whole
  // table is written to, stated at the top of it. The fix is an edit, so a human decides.
  X_SCRAPE_WATCHDOG_STOPPED: 'terminal',
  X_SCRAPE_ROBOTS_DISALLOWED: 'terminal',
  X_SCRAPE_FIXTURE_MISSING: 'terminal',
  X_SCRAPE_FIXTURE_STALE: 'terminal',
  X_SCRAPE_REMOTE_REQUIRED: 'terminal',
  // A fact about the launcher's shape, checked when the session opens: attempt 2 launches the same
  // library and finds the same method missing. The repair is an upgrade, so a human decides.
  X_SCRAPE_LAUNCHER_INCOMPLETE: 'terminal',
  // Site isolation put the frame in its own process, and that is the browser's configuration —
  // attempt 2 lays the same page out the same way. The repair is a launch flag.
  X_SCRAPE_FRAME_OUT_OF_PROCESS: 'terminal',
  X_SCRAPE_RECOVER_REFUSED: 'terminal',
  X_SCRAPE_SECRET_EXPOSED: 'terminal',
  // THE hard rule of this package. A site that locks an account after three wrong attempts turns
  // a retrying framework into the thing that destroys the user's account — so a rejected
  // credential is terminal, always, and no retry policy, recovery hook or backoff can reach it.
  X_SCRAPE_AUTH_FAILED: 'terminal',
  X_SCRAPE_SESSION_EXPIRED: 'terminal',
  X_SCRAPE_PROMPT_UNANSWERED: 'terminal',
  // A declaration error, for `X_SCRAPE_CAPTURE_INVALID`'s reason: the chord is the caller's own
  // literal, attempt 2 passes the identical string, and a retry is a browser launch for no chance
  // of a different parse. Refused before any key goes down, so no modifier is left held.
  X_SCRAPE_KEY_INVALID: 'terminal',
  // The exit is a function of the run's INPUT and the driver is a constant of the deploy: attempt
  // 2 computes the same exit and meets the same driver. Dialling the driver's own exit instead
  // would be the retry that "works", as a different client — which is the failure this code names.
  X_SCRAPE_EGRESS_UNSUPPORTED: 'terminal',
  // The payload is the row: every remaining attempt reads the same credential out of it.
  X_SCRAPE_EGRESS_IN_PAYLOAD: 'terminal',
  // The args are the deploy's own literal: attempt 2 launches with the same list and is refused
  // the same way. Launching anyway is the retry that "works" from the worker's own address.
  X_SCRAPE_LAUNCH_ARGS_INVALID: 'terminal',
  // The request is the caller's literal, refused before any driver sees it: attempt 2 asks for the
  // same two sizes and is refused identically.
  X_SCRAPE_PDF_OPTIONS_INVALID: 'terminal',
  // The deploy's environment and the declaration's own `route()`: attempt 2 reads the same ones.
  X_SCRAPE_PDF_ORIGIN_MISSING: 'terminal',
  X_SCRAPE_PDF_ROUTE_INVALID: 'terminal',
  // The page answered an error: a 503 mid-deploy is the moment, so a `.job()` run tries again.
  // The throw site narrows a 4xx to terminal — a missing record is missing on attempt 2 too.
  X_SCRAPE_PDF_ROUTE_FAILED: 'retryable',
  // Every slot busy is the moment, never the request: the same render fits once one ends.
  X_SCRAPE_PDF_BUSY: 'retryable',
} as const satisfies Readonly<Record<ScrapeOwnedErrorCode, 'retryable' | 'terminal'>>;

registerErrorRetry(SCRAPE_ERROR_RETRY);

export interface ScrapeErrorInit {
  readonly code: ScrapeErrorCode;
  readonly cause: string;
  readonly fix: string;
  readonly meta?: Readonly<Record<string, unknown>> | undefined;
  /**
   * Per-instance override of the table above, for the one case where a code is genuinely both:
   * a 429 and a 404 share `X_SCRAPE_HTTP_FAILED`, and only the throw site knows which it saw.
   */
  readonly retry?: ErrorRetry | undefined;
}

export class ScrapeError extends UltimateError {
  override readonly name = 'ScrapeError';

  constructor(init: ScrapeErrorInit) {
    super({
      code: init.code,
      cause: init.cause,
      fix: init.fix,
      meta: init.meta,
      ...(init.retry === undefined ? {} : { retry: init.retry }),
    });
  }
}

export function isScrapeError(value: unknown): value is ScrapeError {
  return value instanceof ScrapeError;
}

/** True when the failure is one a second attempt could survive — the table above, read back. */
export function isRetryableScrapeError(value: unknown): boolean {
  return isScrapeError(value) && value.retry !== 'terminal';
}
