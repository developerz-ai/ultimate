// One attempt, assembled: driver, secrets, robots gate, pacing, session lifecycle, the body, the
// extract schema, the yield alarm, the artifacts, the teardown.
//
// RESTARTABILITY, stated once because it is the property everything here is arranged around: a
// killed attempt resumes from the caller's own `step.run` checkpoints, and what a step may persist
// is a CURSOR — a page number, an id, an offset. Never a page, never a live handle, never a
// session. The session lives in the session store and is re-probed on every attempt, which is what
// makes a resumed run skip the login when the session is still good and re-login when it is not.
// A step record saying "logged in" would be a checkpoint asserting something about a session that
// may have expired an hour ago.

import { ambientClock, finiteOption } from '@ultimat3/core';
import type { JobRunArgs } from '@ultimat3/jobs';
import { isStepSuspension } from '@ultimat3/jobs';
import { parse } from '@ultimat3/schema';
import { artifactWriter } from './artifacts';
import type { AuthPlanInput } from './auth';
import {
  burnSession,
  ensureAuthenticated,
  markRefused,
  observeSession,
  persistSession,
  scrapePrompt,
} from './auth';
import type { ScrapeSession } from './driver';
import { scrapeDriver } from './driver';
import { driverUnknown, outputInvalid } from './error-throws';
import { egressInPayload } from './error-throws-session';
import type { ScrapeEventFields } from './events';
import { scrapeLogger, withStepEvent } from './events';
import { guardYield } from './expect';
import { failureLevel } from './failure-level';
import { burnsSession, errorCode, neverRetried } from './failures';
import type { RunPage } from './page';
import { asRunPage } from './page-over-target';
import { pageTimeoutMs } from './page-timeout';
import { DEFAULT_NAVIGATION_RATE, scrapePacer } from './rate';
import { runRecovery } from './recover';
import { robotsGate } from './robots';
import { safeFailure } from './safe-failure';
import type { ScrapeDefinition, ScrapeReport } from './scrape';
import { containsSecret } from './secret-scan';
import { MIN_REDACTABLE_LENGTH, secretBag } from './secrets';
import { sessionKeyFor } from './session-state';
import { hasCredentials, splitCredentials, urlSecretValues } from './url-secrets';
import type { ScrapeUsage } from './usage';
import { rememberFailedUsage, usageMeter } from './usage';

/** `ctx.actor` is a structural read: this package never imports the auth types (tier 2). */
const orgOf = (ctx: unknown): string | undefined => {
  const actor = (ctx as { actor?: { orgId?: unknown } }).actor;
  return typeof actor?.orgId === 'string' ? actor.orgId : undefined;
};

export const DEFAULT_PAGE_TIMEOUT_MS = 30_000;

/**
 * True when the exit's password is readable out of the run's own input — which is the queue row.
 * Both spellings, because a password with a quote or a backslash is stored JSON-escaped; and
 * nothing shorter than `MIN_REDACTABLE_LENGTH`, which is a substring of ordinary payload text.
 */
function credentialInPayload(egress: string, input: unknown): boolean {
  const { password } = splitCredentials(egress);
  if (password.length < MIN_REDACTABLE_LENGTH) return false;
  const payload = JSON.stringify(input ?? null);
  const escaped = JSON.stringify(password).slice(1, -1);
  // Both scans always run: an `||` would skip the second exactly when the first found the secret.
  const plain = containsSecret(payload, password);
  return containsSecret(payload, escaped) || plain;
}

export async function runScrape<I, Row>(
  definition: ScrapeDefinition<I, Row>,
  args: JobRunArgs<I>,
): Promise<ScrapeReport<Row>> {
  const clock = definition.clock ?? ambientClock();
  const driver = definition.driver ?? scrapeDriver();
  // The scrape's name goes in the SCRAPE slot: there is no driver here to name, which is the
  // whole failure.
  if (driver === undefined) throw driverUnknown(undefined, [], definition.name);
  const logger = scrapeLogger(args.ctx.logger, {
    scrape: definition.name,
    runId: args.runId,
    attempt: args.attempt,
    driver: driver.name,
  });
  const secrets = secretBag(definition.secrets ?? []);
  // The run's exit, resolved HERE — in the worker, under the job's tenant — so what the queue row
  // carries is the id of whatever holds it. An empty answer is "none", the same as absent: a
  // driver handed `''` would dial `--proxy-server=` and call that a decision.
  const declared = await definition.egress?.(args.input, args.ctx);
  const egress = declared === undefined || declared === '' ? undefined : declared;
  if (egress !== undefined && hasCredentials(egress)) {
    // Concealed HERE and not only in the driver that dials it: an offline or third-party driver
    // never parses the exit, and the page artifact is redacted from this one bag either way.
    for (const value of urlSecretValues(egress)) secrets.conceal(value);
    // Before the browser opens: the credential is in `x_jobs` already, and running would only add
    // a session to an exposure somebody has to rotate.
    if (credentialInPayload(egress, args.input)) {
      throw egressInPayload({ scrape: definition.name, egress });
    }
  }
  const rules = { allowHosts: definition.allowHosts, block: definition.block };
  // Screened here as well as in `scrape()`, and the two are not one check written twice: that one
  // refuses the DECLARATION and never sees a definition assembled by hand, which `runScrape` is
  // exported to accept. `finiteOption` and not `finiteCount` — a rate of 0.5 is one navigation
  // every two seconds, and `scrape()` owns the "greater than zero" half.
  const pace = scrapePacer(
    finiteOption('the scrape definition', 'rate', definition.rate ?? DEFAULT_NAVIGATION_RATE),
    clock,
  );
  const artifact = artifactWriter({
    storage: definition.artifacts?.storage,
    scrape: definition.name,
    runId: args.runId,
    prefix: definition.artifacts?.prefix,
  });
  const plan: AuthPlanInput<I> = {
    scrape: definition.name,
    auth: definition.auth,
    // `auth.key` DISCRIMINATES inside the tenant's key space; it never replaces it. Letting it
    // replace the key gave two tenants declaring the same account name one authenticated session,
    // and skipped the sanitising `sessionKeyFor` does to a value that is also a storage path.
    key: sessionKeyFor({
      scrape: definition.name,
      tenant: orgOf(args.ctx),
      discriminator: definition.auth?.key?.(args.input),
    }),
    clock,
    logger,
  };

  // Read BEFORE the browser opens: a refused credential must not reach a login form again, and
  // opening a session first would already have spent an identity on a run that cannot succeed.
  const observed = await observeSession(plan);
  const restored = observed.restorable;
  const timeoutMs = pageTimeoutMs(definition, DEFAULT_PAGE_TIMEOUT_MS, logger);
  // The exit the session dials, readable only AFTER `driver.open()` — a driver with no run exit
  // falls back to its own option, and the gate below is an argument to `open()`, so the gate asks
  // for it per read instead of being handed a value that cannot exist yet. Every read happens
  // during a navigation, which is after this is assigned.
  let sessionProxy: string | undefined;
  // Before `open()`: the time a rented browser takes to arrive is time it was held.
  const usage = usageMeter(clock);
  // `async`, so a third-party driver that throws before it returns a promise is caught below too.
  const open = async (): Promise<ScrapeSession> =>
    driver.open({
      name: definition.name,
      logger,
      runId: args.runId,
      ...(egress === undefined ? {} : { proxy: egress }),
      usage,
      rules,
      clock,
      timeoutMs,
      secrets,
      // The gate reads `/robots.txt` over the network, so it gets the run's deadline, the run's
      // cancellation and the run's exit, like every other call this package makes. Without the
      // first two a hung origin parks every later navigation to it on one cached promise,
      // unreachable by `ctx.signal`; without the third the read leaves from a different IP than
      // every page load, and an origin reachable only through the proxy answers nothing — which
      // this gate reads as "no restrictions".
      robots: robotsGate({
        policy: definition.robots ?? 'obey',
        // Every hop of the read screened by the run's own host rule, as the HTTP leg's are.
        allowHosts: rules.allowHosts,
        timeoutMs,
        signal: args.ctx.signal,
        proxy: () => sessionProxy,
      }),
      signal: args.ctx.signal,
      restore: restored,
      pace: (signal) => pace(signal),
      watchdog: definition.watchdog,
    });
  // Nothing to close and no session to save here, but the run failed all the same: its one line.
  const session = await open().catch((raw: unknown) => {
    const thrown = safeFailure(raw, secrets);
    const level = failureLevel(thrown, args.ctx.signal, definition.failureLogLevels);
    const used = usage.snapshot();
    // info: only a run somebody stopped, once per attempt (`failure-level.ts`).
    logger[level]('scrape.failed', {
      step: 'open',
      code: errorCode(thrown),
      ...usageFields(used),
    });
    if (definition.onSettled !== undefined) rememberFailedUsage(args.runId, used);
    throw thrown;
  });
  sessionProxy = session.proxy;
  // The VERSION of the stored record this run is on — the one it found (restorable or not), or the
  // one it persisted after its own login. A burn or a tombstone on the way out compares against
  // it, so a record another run on the key saved meanwhile is not destroyed by this run's failure
  // (`auth.ts`'s `stillSeen`).
  let seen = observed.seen;
  // Where the run is, for its failure line.
  let step: 'auth' | 'body' | 'extract' = 'body';

  try {
    // In here: a driver of an app's own may read its page as late as this, and fail at it.
    const page = asRunPage(session.page, driver.name);
    if (definition.auth !== undefined) {
      step = 'auth';
      const loggedIn = await withStepEvent(
        { name: 'auth', logger, clock, attempt: args.attempt },
        () =>
          ensureAuthenticated({
            ...plan,
            input: args.input,
            runId: args.runId,
            page,
            secrets,
            restored,
            prompt: scrapePrompt({
              scrape: definition.name,
              handler: definition.prompt,
              input: args.input,
              page,
              runId: args.runId,
              clock,
              signal: args.ctx.signal,
              secrets,
              onAnswered: () => usage.promptAnswered(),
            }),
          }),
      );
      // Persisted after a LOGIN only, never after a reuse: rewriting the record on every run
      // refreshes `savedAt` without refreshing the session, so `maxAge` would never expire it.
      //
      // And a failure to SAVE never fails the attempt: the login happened, the body can run, and
      // failing here made the retry log in again — one more arrival at the login form, and on a
      // store that stays down, one per attempt. Logged, like the burn and the tombstone below.
      if (loggedIn) {
        await recordSessionOutcome('session.save', logger, async () => {
          seen = (await persistSession(plan, page)) ?? seen;
        });
      }
    }

    step = 'body';
    const raw = await bodyWithRecovery(
      definition,
      args,
      { http: session.http, page },
      logger,
      artifact,
      secrets,
    );
    step = 'extract';
    const rows = raw.map((row): Row => {
      try {
        return parse(definition.extract, row);
      } catch (thrown) {
        throw outputInvalid(definition.name, errorCode(thrown) ?? 'the row did not parse');
      }
    });
    await guardYield({
      scrape: definition.name,
      rows: rows.length,
      expect: definition.expect,
      history: definition.history,
    });
    const refused = page.network().filter((entry) => entry.refused !== undefined).length;
    // The ring is bounded, so `refused` is a FLOOR and this is what says so. Reporting the count
    // alone made a run that blocked 5,000 images print 200 and discarded the one number
    // (`Ring.dropped`) that exists to say "you are not seeing it all".
    const networkDropped = page.networkDropped();
    const used = usage.snapshot(session.browserCost);
    // info: a scrape is a scheduled, rate-bounded run, and this summary (rows, the refused floor, its cost) is its one record.
    logger.info('scrape.ok', { rows: rows.length, refused, ...usageFields(used) });
    return {
      scrape: definition.name,
      rows,
      artifacts: artifact.saved.map((ref) => ref.key),
      refused,
      networkDropped,
      usage: used,
    };
  } catch (raw) {
    // A `step.sleep` or a `step.waitForEvent` ends the attempt, and is no failure of it.
    if (isStepSuspension(raw)) throw raw;
    const thrown = safeFailure(raw, secrets);
    // A failed run has no report, and it was billed all the same: the counts ride the one line
    // every failure already writes. The job's own line says what comes next, never this again.
    const used = usage.snapshot(session.browserCost);
    const level = failureLevel(thrown, args.ctx.signal, definition.failureLogLevels);
    // info: only a run somebody stopped, once per attempt (`failure-level.ts`).
    logger[level]('scrape.failed', { step, code: errorCode(thrown), ...usageFields(used) });
    // Kept for `onSettled`, and only when somebody declared one to read it.
    if (definition.onSettled !== undefined) rememberFailedUsage(args.runId, used);
    if (errorCode(thrown) === 'X_SCRAPE_AUTH_FAILED') {
      await recordSessionOutcome('session.refuse', logger, () => markRefused(plan, seen));
    } else if (burnsSession(thrown)) {
      await recordSessionOutcome('session.burn', logger, () => burnSession(plan, seen));
    }
    if (definition.artifacts?.onFailure !== false) await saveFailureArtifact(session, artifact);
    throw thrown;
  } finally {
    // Always, and it never throws: `close()` ends the local connection AND the remote browser.
    await session.close();
  }
}

/** The counts as log fields. `browserCost` stays off the line: it is on the report, as `Money`. */
const usageFields = (used: ScrapeUsage): ScrapeEventFields => ({
  browserMs: used.browserMs,
  navigations: used.navigations,
  httpRequests: used.httpRequests,
  bytesIn: used.bytesIn,
  promptsAnswered: used.promptsAnswered,
});

/**
 * The save after a login, and the tombstone or the burn on the way out — best effort, and none
 * may ever replace the run's own outcome. `markRefused` reaches `store.save()` reaches `storage.put()`, so an S3 503 or an
 * `X_STORAGE_PATH_UNSAFE` from a tenant whose key sanitises to nothing used to propagate out of
 * the catch and REPLACE a terminal `X_SCRAPE_AUTH_FAILED` with a retryable one. Attempt 2 then
 * found no tombstone — the save is what failed — and walked the same rejected password back to
 * the login form; attempt 3 locks the account. Same rule as `saveFailureArtifact`, and the same
 * reason: the run's own error is the one the reader needs.
 */
async function recordSessionOutcome(
  step: 'session.save' | 'session.refuse' | 'session.burn',
  logger: ReturnType<typeof scrapeLogger>,
  write: () => Promise<void>,
): Promise<void> {
  try {
    await write();
  } catch (thrown) {
    // Logged rather than swallowed silently: a missing tombstone means the NEXT attempt re-probes
    // rather than refusing cheaply, a missing save means it logs in again, and an operator has to
    // be able to see either.
    logger.error('scrape.session.write_failed', { step, code: errorCode(thrown) });
  }
}

/**
 * The body, with at most ONE recovery pass. `recover` never runs for a failure that must not be
 * retried — a rejected credential is the case, and asking a model to "fix" a wrong password is
 * how an account gets locked.
 */
async function bodyWithRecovery<I, Row>(
  definition: ScrapeDefinition<I, Row>,
  args: JobRunArgs<I>,
  { http, page }: Pick<ScrapeSession, 'http'> & RunPage,
  logger: ReturnType<typeof scrapeLogger>,
  artifact: ReturnType<typeof artifactWriter>,
  secrets: ReturnType<typeof secretBag>,
): Promise<readonly unknown[]> {
  const body = (): Promise<readonly unknown[]> =>
    definition.run({
      input: args.input,
      page,
      http,
      step: args.step,
      ctx: args.ctx,
      secrets,
      artifact,
      attempt: args.attempt,
      finalAttempt: args.finalAttempt,
      progress: args.progress,
      runId: args.runId,
    });
  try {
    return await withStepEvent(
      { name: 'body', logger, clock: definition.clock ?? ambientClock(), attempt: args.attempt },
      body,
    );
  } catch (raw) {
    if (isStepSuspension(raw)) throw raw;
    // Before the hook reads it: one that asks a model sends the failure to it.
    const thrown = safeFailure(raw, secrets);
    if (definition.recover === undefined || neverRetried(thrown)) throw thrown;
    const recovered = await runRecovery(definition.recover, {
      scrape: definition.name,
      page,
      failure: thrown,
      attempt: args.attempt,
    });
    if (!recovered) throw thrown;
    logger.warn('scrape.recovered', { code: errorCode(thrown) });
    return await body();
  }
}

/**
 * The page HTML, on failure — redacted by value, password fields blanked. It is the only forensic
 * left once the browser is gone, and by the time somebody looks the page has changed.
 */
async function saveFailureArtifact(
  session: ScrapeSession,
  artifact: ReturnType<typeof artifactWriter>,
): Promise<void> {
  try {
    await artifact.save('page.html', await session.page.html());
  } catch {
    // A failed artifact must never replace the failure that caused it. The run's own error is the
    // one the reader needs; this is a best effort on the way out.
  }
}
