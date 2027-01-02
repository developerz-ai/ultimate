// The answer a browser's own `<form method="post">` gets from an action declaring `native`: a 303
// to a path, the outcome left in a flash (`action-answer.ts`) — or, declared `download`, the
// output as a small text file (`native-download.ts`). Read by the HTTP projection alone —
// the same action answers `fetch`, the typed client, MCP and `.job()` exactly as it always did.

import { CLIENT_NAVIGATION_REFUSED_HEADER } from '@ultimat3/core';
import type { RedirectStatus, UltimateRequest } from '@ultimat3/http';
import {
  acceptsHtml,
  factsOf,
  hostlessPath,
  redirect,
  reportLateFault,
  takeRedirect,
} from '@ultimat3/http';
import type { AnyAction } from './action';
import type { ActionAnswer, ActionAnswerIssue } from './action-answer';
import {
  answerIssues,
  echoedValues,
  newSubmissionId,
  withSubmission,
  withValues,
  writeActionAnswer,
} from './action-answer';
import { defOf } from './invoke';
import { holdsSecret } from './landing-secret';
import type { NativeDownload } from './native-download';
import { downloadResponse } from './native-download';

/** What a refusal's path is chosen from: the stable code, its status, the fields it named. */
export interface ActionRefusal {
  readonly code: string;
  readonly status: number;
  readonly issues: readonly ActionAnswerIssue[];
  /**
   * This post's submission id: the one `ctx.submission.id` holds in the handler, and, when the post
   * lands on a path on this site, the redirect carries as `?x_answer=`, the flash cookie ends in,
   * and `useSubmissionId()` reads on the page that follows (a landing on another origin carries
   * neither the id nor a flash, and has no page of ours to read it). Always set by the framework; typed optional so an `ActionRefusal` built by hand
   * (a test) need not carry one. A refusal by the input schema runs no handler, so this is the one
   * place such a refusal can learn it.
   */
  readonly submission?: string;
}

/**
 * `native:` on an action. `success` names the page a submission lands on; `refusal` the page a
 * refused one lands on — omitted, the form's own page (the same-origin `Referer`).
 */
export interface NativeAnswer<TOutput> {
  readonly success: (output: TOutput) => string;
  readonly refusal?: (refusal: ActionRefusal) => string;
  /**
   * Codes of 500 and over that come back to the form as a refusal does, each registered and listed once
   * (`X_ACTION_ERRORS_INVALID`): the service behind the action is down, and the person who pressed the
   * button reads that on their form and not on an error page. Every other caller is answered as before,
   * and the monitor and the log hear of it as of any failure. A 4xx needs no mention.
   */
  readonly shows?: readonly string[];
  /**
   * The output as a small text FILE instead of a landing: a submission that succeeds is answered
   * `download(output)` as a `200` attachment (`no-store`, no redirect, no flash) — what a page
   * offers to save something it shows once. `undefined` lands on `success(output)` as without it.
   */
  readonly download?: (output: TOutput) => NativeDownload | undefined;
  /**
   * The fields a refused form gets back, by name: `useActionAnswer(…).values` holds the text the
   * person sent for them, and the page puts it in its boxes. Named one by one because it travels in
   * the flash cookie (this site's, `HttpOnly`, read once, a minute at most); a credential's name is
   * never sent back, listed or not. With the client router on the page its own form is filled as it was.
   */
  readonly echo?: readonly string[];
}

/** The schema-erased view `AnyActionDef` holds; method syntax keeps the parameter bivariant. */
export interface AnyNativeAnswer {
  success(output: unknown): string;
  refusal?(refusal: ActionRefusal): string;
  readonly shows?: readonly string[];
  download?(output: unknown): NativeDownload | undefined;
  readonly echo?: readonly string[];
}

const FORM_TYPES = ['application/x-www-form-urlencoded', 'multipart/form-data'];

/**
 * A browser's form submission — its own, or the client router's on its behalf: it asks for a
 * page (`text/html`, the sniff `@ultimat3/http`'s error page answers on) and sends a form body.
 * A `fetch` of JSON is neither, so the typed client is never answered with a redirect.
 */
export function isNativeFormPost(req: UltimateRequest): boolean {
  if (!acceptsHtml(req.raw)) return false;
  const type = (req.header('content-type') ?? '').toLowerCase();
  return FORM_TYPES.some((form) => type.startsWith(form));
}

/** Does this action declare `native`? The `manifest` step's question, without the definition. */
export function answersNatively(target: AnyAction): boolean {
  return defOf(target).native !== undefined;
}

/**
 * Where a 303 may go, or `undefined`. A target on this origin is its path, query and fragment,
 * never starting `//` (`hostlessPath`). A SCHEME-LESS target that resolves to another origin —
 * `//evil.test`, `/\evil.test`, `\\evil.test`, a leading space — is a path built from a request
 * value that a browser reads as a host: never followed. An absolute `http(s):` URL is the app's own
 * explicit choice (an OAuth client's callback) and kept as written — `@ultimat3/http` leads the
 * browser there by a page, for `form-action 'self'` stops the 303; any other scheme is refused.
 */
function landing(to: string, here: URL): string | undefined {
  if (!URL.canParse(to, here)) return undefined;
  const resolved = new URL(to, here);
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined;
  if (resolved.origin === here.origin) {
    return `${hostlessPath(resolved.pathname)}${resolved.search}${resolved.hash}`;
  }
  return URL.canParse(to) ? to : undefined;
}

/**
 * The form's own page: the `Referer`'s path and query, on THIS host only — a header the browser
 * sent is never a place to send it elsewhere. A same-host Referer whose path reads as a host
 * (`http://dev.test//evil.test`) is refused by `landing` like any other scheme-less target.
 * `undefined` sends the refusal down the error path.
 */
function formPage(req: UltimateRequest): string | undefined {
  const referer = req.header('referer');
  if (referer === null || !URL.canParse(referer)) return undefined;
  const from = new URL(referer);
  if (from.host !== req.url.host || (from.protocol !== 'http:' && from.protocol !== 'https:')) {
    return undefined;
  }
  return landing(`${from.pathname}${from.search}`, req.url);
}

/**
 * A refusal a form can show: a 4xx. `X_UNAUTHENTICATED` alone keeps the sign-in redirect — it is
 * the one code that redirect answers — so a sign-in's own 401 (a wrong password) lands back on its
 * form with its code. A 5xx is a defect, unless the action names it (`shows`).
 */
const isRefusal = (facts: { readonly code: string; readonly status: number }): boolean =>
  facts.status >= 400 && facts.status < 500 && facts.code !== 'X_UNAUTHENTICATED';

/** Where an accepted post landed, before its id is put on it: what a copy of the post is given. */
export interface Landing {
  readonly to: string;
  readonly status: RedirectStatus;
  readonly id: string;
}

export interface NativeOutcome {
  readonly response: Response;
  /** Only when landing there again IS the answer, and the address may rest: see `keepable`. */
  readonly landing?: Landing;
}

/** What the answer's own headers say so far; the rate limit's are this request's, never the action's. */
const headersSaid = (headers: Headers): string =>
  JSON.stringify([...headers].filter(([name]) => !name.startsWith('ratelimit-')));

/** Whether landing at `to` again says all the first answer said, and `to` may rest in the store. */
const keepable = (to: string): boolean => withSubmission(to, '') !== undefined && !holdsSecret(to);

/**
 * Run the call and answer the browser. A `setRedirect()` inside `handle` still wins for success —
 * the one per-request fact `success(output)` or `download(output)` cannot see (a sign-in's `next`).
 */
export async function answerNatively(
  req: UltimateRequest,
  name: string,
  native: AnyNativeAnswer,
  call: () => Promise<unknown>,
  /** The input the route read: the form's text coerced toward the schema, the URL's values with it. */
  submitted: unknown,
): Promise<NativeOutcome> {
  const id = newSubmissionId();
  const saidBefore = headersSaid(req.ctx.headers);
  let output: unknown;
  try {
    // The handler runs as an answer to THIS post: `ctx.submission.id` is the id the redirect will
    // carry. Set on the request's own context, which the handler reads, and not on a derived child:
    // a child does not carry the request's slots, and `setRedirect()`, a cookie and a header read
    // would all refuse inside one. Every call that is not a native post never reaches this line.
    req.ctx.submission = { id };
    output = await call();
  } catch (error) {
    const facts = factsOf(error);
    const outage = native.shows?.includes(facts.code) === true;
    if (!outage && !isRefusal(facts)) throw error;
    // A refused handler may have asked for a redirect before it threw; it never gets it.
    takeRedirect(req.ctx);
    const issues =
      typeof error === 'object' && error !== null ? answerIssues(Reflect.get(error, 'issues')) : [];
    const chosen = native.refusal?.({
      code: facts.code,
      status: facts.status,
      issues,
      submission: id,
    });
    const to = chosen === undefined ? formPage(req) : landing(chosen, req.url);
    if (to === undefined) throw error;
    // Answered, and a failure all the same: recorded as the error page would have had it.
    if (outage) reportLateFault(error, req.ctx);
    const refusal = withValues(
      { action: name, outcome: 'refusal', code: facts.code, issues, truncated: false },
      // The form again as its text, cached since the route read it: `3` was typed as `3`, or `03`.
      echoedValues(submitted, native.echo ?? [], await req.bodyRaw()),
    );
    const response = answered(to, id, 303, refusal);
    response.headers.set(CLIENT_NAVIGATION_REFUSED_HEADER, '1');
    return { response };
  }
  // A cookie or a header the handler wrote (a session, `Clear-Site-Data`) is part of its answer.
  const whole = headersSaid(req.ctx.headers) === saidBefore;
  const asked = takeRedirect(req.ctx);
  const success = { action: name, outcome: 'success' } as const;
  const landed = (to: string, status: RedirectStatus): NativeOutcome => {
    const response = answered(to, id, status, success);
    return whole && keepable(to) ? { response, landing: { to, status, id } } : { response };
  };
  if (asked !== undefined) return landed(asked.location, asked.status);
  // The file IS the answer: nothing lands, so no id and no flash rides with it.
  const file = native.download?.(output);
  if (file !== undefined) return { response: downloadResponse(name, file) };
  // Committed: an unfollowable target still answers, on the form's page, else the site's root.
  return landed(landing(native.success(output), req.url) ?? formPage(req) ?? '/', 303);
}

/** A copy of an accepted post (`form-gate.ts`): the same page, the same id, and the flash says so. */
export const landAgain = (name: string, { to, status, id }: Landing): Response =>
  answered(to, id, status, { action: name, outcome: 'success', repeated: true });

/**
 * The redirect carrying the submission's id, with its flash. A target that is not a path on this
 * site is followed as written, with no id and no flash: no page there could read either.
 */
function answered(to: string, id: string, status: RedirectStatus, answer: ActionAnswer): Response {
  const tagged = withSubmission(to, id);
  if (tagged === undefined) return redirect(to, status);
  writeActionAnswer(answer, id);
  return redirect(tagged, status);
}
