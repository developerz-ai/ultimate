// One constructor per way the browser-backed e2e page refuses. Every cause below quotes a value
// that came out of a BROWSER or out of a test's own `toString()`, so every one of them is
// rendered rather than interpolated.

import { renderCauseValue, renderFixLiteral, UltimateError } from '@ultimat3/core';
import type { E2eSelection } from './e2e-selection';
import { selectionCall } from './e2e-selection';
// Bare: the titles these constructors' codes render with are registered there.
import './e2e-error-codes';

// renderFixLiteral is JSON.stringify: raw '<' and JS line separators in browser text could break out
// of the code-shaped fix. Escape those three characters so the value stays data. Local by
// convention (see packages/mcp/src/catalog-errors.ts); causes still use renderCauseValue.
const codeFixLiteral = (value: string, placeholder: string): string =>
  renderFixLiteral(value, placeholder)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');

/** A page URL is uncontrolled text; a fix line has to parse after one lands inside it. */
const URL_PLACEHOLDER = '<the url the cause names>';

/**
 * The closure never left the test process. `PageLike.evaluate` takes a function and CDP takes a
 * string, so the only thing that can cross is `Function.prototype.toString()` — and a function
 * with no readable source, or one expecting an argument nothing in the page will pass, has no
 * honest string form at all.
 */
export class E2eEvaluateUnsupportedError extends UltimateError {
  constructor(input: { readonly reason: string; readonly source: string }) {
    super({
      code: 'X_E2E_EVALUATE_UNSUPPORTED',
      cause: `page.evaluate() was given a function that ${input.reason}: ${renderCauseValue(input.source)}`,
      fix: 'page.evaluate(() => document.title)   # a zero-parameter arrow whose body names only page globals',
    });
  }
}

/**
 * The closure crossed and then named something the page has never heard of. This is the failure
 * the whole `evaluate` seam is built around: `const wanted = 3; page.evaluate(() => rows === wanted)`
 * sends the source, so the page receives the NAME `wanted` and a `ReferenceError`. Reported with
 * the binding's own name, because "it threw in the browser" sends the reader to the app.
 */
export class E2eEvaluateCapturedError extends UltimateError {
  constructor(input: { readonly binding: string; readonly source: string }) {
    const binding = codeFixLiteral(input.binding, '<the binding the cause names>');
    super({
      code: 'X_E2E_EVALUATE_CAPTURED',
      cause: `page.evaluate() ran ${renderCauseValue(input.source)} in the browser and ${renderCauseValue(input.binding)} is not defined there — a closure sends its source, never its scope`,
      fix: `page.evaluate(() => document.querySelectorAll("script[src]").length)   # write the value into the closure literally; the page has no binding named ${binding}`,
    });
  }
}

/**
 * The expression ran and the PAGE threw — the app's own failure, not the driver's. Kept apart from
 * the two above so the reader is sent to the app rather than to the test's closure.
 */
export class E2eEvaluateThrewError extends UltimateError {
  constructor(input: { readonly thrown: string; readonly url: string }) {
    super({
      code: 'X_E2E_EVALUATE_THREW',
      cause: `the expression page.evaluate() ran threw inside the browser: ${renderCauseValue(input.thrown)}`,
      fix: `x dev — then open ${codeFixLiteral(input.url, URL_PLACEHOLDER)} and run the same expression in the console; the throw is the page's`,
    });
  }
}

/**
 * Nothing matched. The fix is the retrying assertion and not a longer sleep: `toBeVisible()` looks
 * again to a budget, while `click()` resolves the selection once — so a test that raced the render
 * is asserting in the wrong order rather than waiting for the wrong length of time.
 */
export class E2eLocatorEmptyError extends UltimateError {
  constructor(input: { readonly selection: E2eSelection; readonly url: string }) {
    const call = selectionCall(input.selection);
    super({
      code: 'X_E2E_LOCATOR_EMPTY',
      cause: `${call} matched no element on ${renderCauseValue(input.url)}`,
      fix: `await expect(${call}).toBeVisible() before acting on it — that assertion retries to a budget, click() resolves once`,
    });
  }
}

/**
 * More than one matched and the caller asked to ACT. Never raised by `count()` or `isVisible()`:
 * an assertion handed an ambiguous locator has an answer, and refusing there would turn a question
 * into a crash. A click has no such answer — one of them is about to be pressed.
 */
export class E2eLocatorAmbiguousError extends UltimateError {
  constructor(input: { readonly selection: E2eSelection; readonly count: number }) {
    const call = selectionCall(input.selection);
    super({
      code: 'X_E2E_LOCATOR_AMBIGUOUS',
      cause: `${call} matched ${String(input.count)} elements and click() presses exactly one`,
      fix: `${call}.first().click()   # or narrow the selection until it matches one element`,
    });
  }
}

/**
 * `waitForServiceWorker()` gave up. Bounded IN THE PAGE rather than here: an unbounded wait is a
 * test that hangs, and CI then reports a runner timeout with no assertion anywhere in it.
 */
export class E2eServiceWorkerAbsentError extends UltimateError {
  constructor(input: {
    readonly url: string;
    readonly timeoutMs: number;
    /**
     * True when a worker was ACTIVE and the page was reloaded once for it to answer — a first
     * page `clients.claim()` missed (#678) — and the reload was not controlled either.
     */
    readonly reloaded?: boolean | undefined;
  }) {
    super({
      code: 'X_E2E_SERVICE_WORKER_ABSENT',
      cause:
        input.reloaded === true
          ? `a service worker is active for ${renderCauseValue(input.url)} but did not control it, even reloaded once, within ${String(input.timeoutMs)}ms`
          : `no service worker took control of ${renderCauseValue(input.url)} within ${String(input.timeoutMs)}ms`,
      fix: `x build --target static — the worker is generated by the pwa build; then confirm the route at ${codeFixLiteral(input.url, URL_PLACEHOLDER)} registers it, or raise this call's budget: await page.waitForServiceWorker({ timeoutMs: 30_000 })`,
    });
  }
}

/** One coded finding a framework process printed, in core's 3-line contract format. */
export interface InnerFinding {
  readonly code: string;
  readonly cause: string;
  readonly fix: string;
}

const CONTRACT_FINDING = /^\s*(X_[A-Z0-9_]+)\b[^\n]*\n\s+cause: ([^\n]*)\n\s+fix:\s+([^\n]*)/m;

/** The FIRST coded finding in a process's output: the one the run stopped on. */
function innerFinding(output: string): InnerFinding | undefined {
  const match = CONTRACT_FINDING.exec(output);
  if (match === null) return undefined;
  const [, code = '', cause = '', fix = ''] = match;
  return { code, cause: cause.trim(), fix: fix.trim() };
}

/**
 * The app an e2e run spawns (`e2e-app.ts`) did not come up: its reset, its seed, or its boot. The
 * cause carries that process's own output, rendered, because it is the only place the reason is.
 * When that output holds a coded finding — a seed row its entity refuses is `X_INVARIANT_VIOLATED`
 * — its code leads the cause and its fix is this error's: the code stays `X_E2E_APP_FAILED`
 * (shipped codes never change), and `inner` carries the lifted one for a reader that branches.
 */
export class E2eAppFailedError extends UltimateError {
  readonly inner: InnerFinding | undefined;

  constructor(input: {
    readonly step: string;
    readonly output: string;
    /** A literal, for the one step `x dev` cannot diagnose: there being no `x` to run. */
    readonly fix?: string | undefined;
  }) {
    const inner = innerFinding(input.output);
    const lifted =
      inner === undefined
        ? ''
        : ` with ${inner.code}: ${renderCauseValue(inner.cause)}; its output`;
    super({
      code: 'X_E2E_APP_FAILED',
      cause: `${renderCauseValue(input.step)} failed for the e2e app${lifted}: ${renderCauseValue(input.output)}`,
      fix:
        input.fix ??
        inner?.fix ??
        'x dev --json   # boot the same app by hand and read why it would not start; the e2e run used a throwaway ULTIMATE_STATE_DIR, so your own .x is untouched',
    });
    this.inner = inner;
  }
}

/**
 * The page printed an error, or threw one nothing caught, while the test ran. Every such line is
 * quoted back at once, so one run shows them all rather than one per fix.
 */
export class E2eConsoleErrorsError extends UltimateError {
  constructor(input: { readonly errors: readonly string[]; readonly url: string }) {
    const listed = input.errors.map((text) => renderCauseValue(text)).join('; ');
    super({
      code: 'X_E2E_CONSOLE_ERRORS',
      cause: `the page printed or threw ${String(input.errors.length)} error(s) during this test: ${listed}`,
      fix: `x dev   # then open ${codeFixLiteral(input.url, URL_PLACEHOLDER)} with the browser console open; each error is the page's to fix`,
    });
  }
}
