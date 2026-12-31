// Session lifecycle: acquire -> persist -> reuse -> validate -> burn. Authenticated scraping is
// the primary case, not an edge case, so this is a declared part of the API rather than something
// every app hand-rolls.
//
// The order below is the whole design, and each step is there because skipping it costs something
// real:
//
// | Step | Why it is not optional |
// |---|---|
// | reuse | logging in every run is slow, and the login itself is the anti-bot signal |
// | validate | an expired session must be caught by a cheap probe, not by a failure 40 steps later |
// | login | only when the probe says the session is gone — the author drives the browser |
// | persist | a 2FA code the user typed is worth keeping; that is the whole economic argument |
// | burn | a flagged identity stays flagged, so a retry on it re-trips the same block forever |
//
// What is NOT here, deliberately: credential stuffing, captcha solving, and any retry of a
// rejected credential. A rejected credential is `X_SCRAPE_AUTH_FAILED`, terminal, and the refusal
// is written into the session record so the NEXT attempt fails before reaching the login form.

import type { Logger, SleepClock } from '@ultimat3/core';
import { finiteCount } from '@ultimat3/core';
import { authFailed, promptUnanswered, scrapeSessionExpired } from './error-throws';
import type { RunPage, ScrapePage } from './page';
import { asRunPage } from './page-over-target';
import type { ScrapeSecrets } from './secrets';
import {
  recordVersion,
  type ScrapeSessionStore,
  type SessionState,
  sessionDigest,
} from './session-state';

export interface PromptRequest<I = unknown> {
  /**
   * The run's own input — what ties this prompt to the app's identity for the run (a connection
   * id, an org). A handler typed on the definition reads it typed; a shared one reads `unknown`.
   */
  readonly input: I;
  /** What the site is asking for: `'sms code'`, `'authenticator code'`, `'security question 3'`. */
  readonly label: string;
  readonly scrape: string;
  readonly url: string;
  /** The job run asking. With `index` it names this one prompt: `promptEventName(runId, index)`. */
  readonly runId: string;
  /** 1 for the first prompt of this attempt, 2 for the next. */
  readonly index: number;
  /** The run's clock. A handler that waits, waits on this — never on a timer of its own. */
  readonly clock: SleepClock;
  /** The run's cancellation. A handler that waits past it holds a browser nobody is using. */
  readonly signal: AbortSignal | undefined;
  /**
   * One cheap round trip to the browser. A handler that waits calls it between polls: the site is
   * waiting INSIDE this session, so the wedge watchdog must keep seeing activity and a rented
   * browser must not idle out — and a browser that died is found now, not after the answer.
   */
  keepAlive(): Promise<void>;
}

/**
 * Where an out-of-band code comes from. A declared callback field on the definition — typed,
 * discoverable, one per concern — and never a global "register a plugin" call.
 */
export type PromptHandler<I = unknown> = (request: PromptRequest<I>) => Promise<string> | string;

export interface AuthContext<I> {
  readonly input: I;
  /** The job run logging in — the id the run's events, steps and prompts are keyed by. */
  readonly runId: string;
  readonly page: ScrapePage;
  /**
   * The declared secrets, boxed. A login body needs the credential it is about to type, and
   * without this field there was no way to reach one — the README's own first example could not
   * have compiled, which is how the omission was found.
   */
  readonly secrets: ScrapeSecrets;
  /** The out-of-band code seam. Throws `X_SCRAPE_PROMPT_UNANSWERED` if nothing was declared. */
  prompt(label: string): Promise<string>;
}

export interface ScrapeAuth<I> {
  /**
   * Drives the browser through the login. Runs ONLY when there is no valid session — never on
   * every run, and never as a retry of a refused credential.
   */
  login(context: AuthContext<I> & RunPage): Promise<void>;
  /**
   * The cheap probe: is the restored session still good? Site knowledge, so the author declares
   * it and the framework decides what to do with the answer. Omitted means a restored session is
   * trusted until something else fails.
   */
  validate?(context: AuthContext<I> & RunPage): Promise<boolean>;
  /** Where sessions live. Omitted means no reuse at all — every run logs in. */
  readonly store?: ScrapeSessionStore | undefined;
  /**
   * The DISCRIMINATOR inside this tenant's key space — a second account, say. It is one segment of
   * `sessionKeyFor({ scrape, tenant, discriminator })` and never the whole key: a value that
   * replaced the key would put two tenants declaring the same account name on one authenticated
   * session. Sanitised like every other segment, so it cannot escape the key space either.
   */
  key?(input: I): string;
  /** Reuse a stored session. `false` forces a fresh login every run. Defaults to `true`. */
  readonly reuse?: boolean | undefined;
  /** Milliseconds. A stored session older than this is not restored. */
  readonly maxAge?: number | undefined;
}

export interface PromptInit<I = unknown> {
  readonly scrape: string;
  readonly handler: PromptHandler<I> | undefined;
  readonly input: I;
  readonly page: ScrapePage;
  readonly runId: string;
  readonly clock: SleepClock;
  readonly signal?: AbortSignal | undefined;
  /** The run's secret set. Every answer is concealed in it before the body sees the answer. */
  readonly secrets?: ScrapeSecrets | undefined;
  /** Called once per answered prompt — `ScrapeReport.usage.promptsAnswered`. */
  readonly onAnswered?: (() => void) | undefined;
}

/**
 * Matches no element on any page, which is the point: the read costs one round trip and carries
 * nothing back. It goes through the page vocabulary, so it reports activity like any other verb.
 */
const KEEPALIVE_SELECTOR = 'ultimate-keepalive';

export function scrapePrompt<I>(init: PromptInit<I>): (label: string) => Promise<string> {
  let asked = 0;
  return async (label: string): Promise<string> => {
    const { scrape, handler, page } = init;
    if (handler === undefined) throw promptUnanswered(scrape, label);
    asked += 1;
    const answer = await handler({
      input: init.input,
      label,
      scrape,
      url: page.url(),
      runId: init.runId,
      index: asked,
      clock: init.clock,
      signal: init.signal,
      keepAlive: async (): Promise<void> => {
        await page.count(KEEPALIVE_SELECTOR);
      },
    });
    if (typeof answer !== 'string' || answer === '') throw promptUnanswered(scrape, label);
    // Before the body can type it: an OTP echoed into the page it was typed on is in `page.html()`,
    // and the failure artifact is written from exactly that.
    init.secrets?.conceal(answer);
    init.onAnswered?.();
    return answer;
  };
}

export interface AuthPlanInput<I> {
  readonly scrape: string;
  readonly auth: ScrapeAuth<I> | undefined;
  readonly key: string;
  readonly clock: SleepClock;
  readonly logger: Logger;
}

/**
 * The stored session this run may restore, or `undefined`.
 *
 * THROWS when the record carries a refusal: those credentials were rejected, and reaching the
 * login form again with them is how an account gets locked. It runs BEFORE `driver.open()`, which
 * is what it buys: `X_SCRAPE_AUTH_FAILED` is registered `terminal` so the queue will not retry,
 * and this makes a replay, a manual requeue or a second enqueue refuse without spending a browser,
 * a CDP attach or a request on an answer that cannot change.
 */
export async function restorableSession<I>(
  plan: AuthPlanInput<I>,
): Promise<SessionState | undefined> {
  return (await observeSession(plan)).restorable;
}

/** What `observeSession` answers: the session to restore, and the version of what was found. */
export interface ObservedSession {
  readonly restorable: SessionState | undefined;
  /**
   * `recordVersion` of the record found — restorable or NOT. A `reuse: false` run, or one whose
   * record is past `maxAge`, still saw that record: a refused login must tombstone over it, and a
   * run that compared against "nothing" let the rejected credential through again.
   */
  readonly seen: string | undefined;
}

/** `restorableSession`, plus the version of the record found, for the run's later writes. */
export async function observeSession<I>(plan: AuthPlanInput<I>): Promise<ObservedSession> {
  const store = plan.auth?.store;
  if (store === undefined) return { restorable: undefined, seen: undefined };
  const found = await store.load(plan.key);
  if (found === undefined) return { restorable: undefined, seen: undefined };
  return { restorable: restorableFrom(plan, found), seen: recordVersion(found) };
}

function restorableFrom<I>(plan: AuthPlanInput<I>, found: SessionState): SessionState | undefined {
  // The tombstone is read BEFORE `reuse` is honoured. `reuse: false` says "do not restore this
  // session"; it does not say "present the rejected credential again", and reading it first meant
  // a `reuse: false` scrape walked a refused password back to the login form on every requeue.
  if (found.refusedAt !== undefined) throw authFailed(plan.scrape, `refused at ${found.refusedAt}`);
  if (plan.auth?.reuse === false) return undefined;
  const maxAge = plan.auth?.maxAge;
  if (maxAge !== undefined) {
    // Screened, because `age > NaN` is false and false here means RESTORED: a `NaN` maxAge hands
    // back a session of any age, with no re-login and nothing in the report. `0` is legal — it
    // means "restore nothing stored before now" — so the floor stays there.
    const limit = finiteCount('the scrape auth', 'maxAge', maxAge);
    const age = plan.clock.now().getTime() - new Date(found.savedAt).getTime();
    // `!(age <= limit)` and not `age > limit`, which is the same test for every finite age and the
    // OPPOSITE one for a `NaN`. `savedAt` is data, not configuration: it comes back off a bucket
    // and `parseSessionState` only asks that it is a string, so an edited or half-written record
    // produces a `NaN` age against a perfectly good `maxAge`. Failing closed costs one re-login;
    // failing open acts as somebody else, indefinitely.
    if (!(age <= limit)) return undefined;
  }
  plan.logger.debug('scrape.session.restored', sessionDigest(found));
  return found;
}

/**
 * True when the stored record is still the one this run last saw — `seen` is the `recordVersion`
 * it found or persisted, `undefined` when it found none. The store has no compare-and-set (nor has
 * `StorageDriver` a conditional write to build one from), so a
 * burn or a tombstone is a blind write: two runs on one key, and the one that failed destroyed the
 * session the other had just persisted. Compared before the write, which narrows the race to the
 * gap between this read and that write rather than the whole run. A record moved on is left alone.
 */
async function stillSeen<I>(
  plan: AuthPlanInput<I>,
  store: ScrapeSessionStore,
  seen: string | undefined,
  step: 'session.burn' | 'session.refuse',
): Promise<boolean> {
  const current = await store.load(plan.key);
  if (current === undefined || recordVersion(current) === seen) return true;
  plan.logger.warn('scrape.session.superseded', { step });
  return false;
}

/**
 * Written down so the next attempt cannot reach the login form with the same credentials — unless
 * another run saved a session after this one read the record: that login SUCCEEDED, so this
 * refusal is older news than the record it would overwrite.
 */
export async function markRefused<I>(
  plan: AuthPlanInput<I>,
  seen: string | undefined,
): Promise<void> {
  const store = plan.auth?.store;
  if (store === undefined) return;
  if (!(await stillSeen(plan, store, seen, 'session.refuse'))) return;
  await store.save({
    key: plan.key,
    savedAt: plan.clock.now().toISOString(),
    version: crypto.randomUUID(),
    refusedAt: plan.clock.now().toISOString(),
    cookies: [],
    headers: {},
    storage: {},
    userAgent: '',
    origin: '',
  });
}

/**
 * New identity, from scratch. One call, because a flagged profile is unusable and must go — the
 * profile THIS run used: `seen` is that record's `recordVersion` (`observeSession`'s, or the one
 * `persistSession` answered), and a record another run saved since is not burned.
 */
export async function burnSession<I>(
  plan: AuthPlanInput<I>,
  seen: string | undefined,
): Promise<void> {
  const store = plan.auth?.store;
  if (store === undefined) return;
  if (!(await stillSeen(plan, store, seen, 'session.burn'))) return;
  await store.burn(plan.key);
  plan.logger.warn('scrape.session.burned', { burned: true });
}

export interface EnsureAuthInput<I> extends AuthPlanInput<I> {
  readonly input: I;
  readonly runId: string;
  readonly page: ScrapePage;
  readonly secrets: ScrapeSecrets;
  readonly restored: SessionState | undefined;
  readonly prompt: (label: string) => Promise<string>;
}

/**
 * Log in if — and only if — this run has no session it can prove is still good.
 *
 * A resumed attempt takes the same path and reaches the same conclusion: the session lives in the
 * store, not in a step record, so restarting the job re-reads it and re-probes it rather than
 * replaying a checkpoint that says "logged in" about a session that has since expired. What a
 * step may persist is a cursor; a session is neither a cursor nor a page.
 */
export async function ensureAuthenticated<I>(args: EnsureAuthInput<I>): Promise<boolean> {
  const auth = args.auth;
  if (auth === undefined) return false;
  const context: AuthContext<I> & RunPage = {
    input: args.input,
    runId: args.runId,
    page: asRunPage(args.page, 'session'),
    secrets: args.secrets,
    prompt: args.prompt,
  };
  if (args.restored !== undefined) {
    if (auth.validate === undefined) return false;
    if (await auth.validate(context)) {
      args.logger.info('scrape.session.reused', { reused: true });
      return false;
    }
    args.logger.info('scrape.session.expired', { reused: false });
    await burnSession(args, recordVersion(args.restored));
  }
  if (auth.login === undefined) throw scrapeSessionExpired(args.scrape, args.key);
  await auth.login(context);
  return true;
}

/**
 * After a login: keep what it produced. A 2FA code somebody typed is worth exactly this. Answers
 * the `version` it wrote — the record this run now owns, for a later burn to compare against — or
 * `undefined` when it kept nothing.
 */
export async function persistSession<I>(
  plan: AuthPlanInput<I>,
  page: ScrapePage,
): Promise<string | undefined> {
  const store = plan.auth?.store;
  if (store === undefined) return undefined;
  const snapshot = await page.session();
  // Chrome's own error page: what the login led to never loaded, and the site's `localStorage`,
  // where the token often is, cannot be read from there. Kept without it, the next run would
  // restore half a login. Not kept, it logs in again. Asked after the read, which waits for the
  // tab: right after a failed load the address is still the one before it.
  if (page.url().startsWith('chrome-error:')) {
    plan.logger.warn('scrape.session.unsaved', {
      reason: 'the last page of the login never loaded',
    });
    return undefined;
  }
  const version = crypto.randomUUID();
  await store.save({
    ...snapshot,
    key: plan.key,
    savedAt: plan.clock.now().toISOString(),
    version,
  });
  plan.logger.info('scrape.session.saved', sessionDigest(snapshot));
  return version;
}
