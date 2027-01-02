// The run body every notifier's job executes: resolve the audience once, then walk one agenda in
// time order, gating and delivering each channel at its own `wait` and each digest at its window's end.
//
// ONE job for the whole fan-out, where `noticed` enqueues a job per (recipient × channel). The
// reason is `step`: a step IS the retry unit here, so a provider blip on recipient 40 of 50 re-sends
// recipient 40 and replays the other 39 from the step store in microseconds — the same guarantee a
// job-per-recipient buys, without N queue rows, N idempotency keys and N manifest entries.

import type { Ctx } from '@ultimat3/core';
import { classifyThrown, isUltimateError, logger, renderThrowable } from '@ultimat3/core';
import type { JobRunArgs } from '@ultimat3/jobs';
import { isStepSuspension } from '@ultimat3/jobs';
import { attemptDelivery } from './attempt';
import type { BulkNotifyChannel, NotifyChannel } from './channel';
import { isBulkChannel } from './channel';
import { NotifyFanoutTooWideError } from './errors';
import { openDigest } from './fanout-digest';
import { allowedBy, eventGate } from './fanout-gate';
import { sendEach } from './fanout-pool';
import type { StepCounts, Tally, Turn, Walk } from './fanout-walk';
import { chunksOf, countStep, eachChunk, NOBODY, sendCounts } from './fanout-walk';
import type { NotifyEvent, Recipient } from './notification';
import type { NotifyPayload, NotifyPlan, NotifyReport, ResolvedDelivery } from './plan';
import { notifyStores } from './stores';

export async function runFanout<Params>(
  plan: NotifyPlan<Params>,
  args: JobRunArgs<NotifyPayload<Params>>,
): Promise<NotifyReport> {
  const { input, step, ctx, runId } = args;
  // One step for BOTH facts, because both must survive a replay: a re-resolved audience would
  // deliver to whoever subscribed during the wait, and a re-read clock would write a different
  // `at` into the inbox on every attempt. Epoch ms rather than a `Date`: a step answers the stored
  // form, where a `Date` is a string.
  const open = await step.run('open', async () => ({
    at: ctx.now().getTime(),
    recipients: input.recipients ?? [...(await plan.recipientsFor({ input: input.params, ctx }))],
  }));
  // Deduplicated on the way OUT of the step rather than inside it, so an `open` checkpointed by an
  // earlier version — duplicates and all — is repaired on replay too, not only a fresh resolve.
  const audience = uniqueById(open.recipients);
  if (audience.length > plan.maxRecipients) {
    throw new NotifyFanoutTooWideError({
      notifier: plan.name,
      recipients: audience.length,
      max: plan.maxRecipients,
    });
  }

  const event: NotifyEvent<Params> = {
    notifier: plan.name,
    key: plan.keyFor(input.params),
    params: input.params,
    at: new Date(open.at),
  };
  const tally: Tally = { delivered: 0, suppressed: 0, skipped: 0, replayed: 0, digested: 0 };
  const tenant = plan.tenantFor(input.params);
  const ends = (error: unknown): boolean => endsRun(error, args);
  const walk: Walk<Params> = {
    ...{ plan, event, audience, tenant, ctx, runId, step, tally },
    endsRun: ends,
  };

  const agenda: Turn[] = plan.deliveries.map((delivery) => ({
    at: open.at + delivery.waitMs,
    sleep: `wait:${delivery.channel.name}`,
    run: () => deliverOne(walk, delivery),
  }));
  // Every instant is one the steps recorded, so a replay walks the same agenda: `open.at` and a
  // `wait` for a delivery, the window's own end for a flush. Never the time an earlier turn took.
  let reached = open.at;
  let failure: { readonly thrown: unknown; readonly ends: boolean } | undefined;
  let held = false;
  for (let turn = agenda.shift(); turn !== undefined; turn = agenda.shift()) {
    if (turn.at > reached) {
      const wait = Math.max(turn.at - ctx.now().getTime(), 0);
      // What is due has gone out, and a failed run waits for nothing more: a retry may mend it, and is
      // not to come later for that. But a window this run opened holds other runs' events, and nobody
      // else flushes it: a failure that ends the run waits until the windows it owes are closed.
      if (failure !== undefined && wait > 0 && !held) {
        const owed = [turn, ...agenda].findLast((one) => one.flush === true);
        if (owed === undefined || !failure.ends) break;
        held = true;
        logger.warn('notify.failure_held', {
          notifier: plan.name,
          until: new Date(owed.at).toISOString(),
          error: renderThrowable(failure.thrown),
        });
      }
      // Due, it is no sleep any more: a new one parks the run however short it is, and what is due waited
      // for another claim. Recorded all the same, which is what marks one this run woke from as over.
      if (wait > 0) await step.sleep(turn.sleep, wait);
      else await step.run(turn.sleep, () => null);
      reached = turn.at;
    }
    try {
      const flush = await turn.run();
      if (flush === undefined) continue;
      const later = agenda.findIndex((one) => one.at > flush.at);
      agenda.splice(later === -1 ? agenda.length : later, 0, flush);
    } catch (error) {
      if (stopsNow(error, ctx)) throw error;
      // One a retry may mend before one that ends the run, or that retry never comes.
      const last = ends(error);
      if (failure === undefined || (failure.ends && !last)) {
        failure = { thrown: error, ends: last };
        held = false;
      }
    }
  }
  if (failure !== undefined) throw failure.thrown;
  return { recipients: audience.length, ...tally };
}

/** Not a channel's failure: a park, a drain, or a run another worker took back, which has all the rest. */
const stopsNow = (error: unknown, ctx: Ctx): boolean =>
  isStepSuspension(error) ||
  ctx.signal.aborted ||
  (isUltimateError(error) && error.code === 'X_JOB_LEASE_LOST');

/**
 * What jobs waits out with the attempt uncounted (its `rateLimitDeferralMs`), so after the last one too.
 * By code, as there: every other `retry-after` is counted, and on the last attempt nothing follows it.
 */
const WAITED_OUT: ReadonlySet<string> = new Set(['X_RATE_LIMITED', 'X_NOTIFY_DELIVERY_HELD']);

/** Whether jobs will retry no more after `error`: not when it stops the run here, nor a "not yet". */
function endsRun(
  error: unknown,
  { ctx, finalAttempt }: Pick<JobRunArgs<unknown>, 'ctx' | 'finalAttempt'>,
): boolean {
  if (stopsNow(error, ctx)) return false;
  if (isUltimateError(error) && WAITED_OUT.has(error.code)) return false;
  return finalAttempt || classifyThrown(error) === 'terminal';
}

/**
 * One entry per recipient id, the FIRST kept. Every per-recipient step is named by the id, so a
 * repeated id was `X_STEP_DUPLICATE` on its second delivery — the fan-out failed part-way, the
 * recipients after it were never notified, and every retry failed at the same place. One person
 * named twice by a resolver is still one person, and gets one delivery per channel.
 */
function uniqueById(recipients: readonly Recipient[]): Recipient[] {
  const seen = new Set<string>();
  return recipients.filter((recipient) => {
    if (seen.has(recipient.id)) return false;
    seen.add(recipient.id);
    return true;
  });
}

/** One channel's turn. A digest answers the turn that flushes the windows it opened, if any. */
async function deliverOne<Params>(
  walk: Walk<Params>,
  delivery: ResolvedDelivery<Params>,
): Promise<Turn | undefined> {
  const { event, tally, step } = walk;
  const { channel } = delivery;
  const wants = eventGate(walk, delivery);

  if (isBulkChannel(channel)) {
    // `notifier()` refused a digest on a bulk channel at declaration, so there is none to look for.
    const counts = await step.run(`deliver:${channel.name}`, async (signal) =>
      (await wants(event))
        ? deliverBulk(walk, channel, signal)
        : { ...NOBODY, skipped: walk.audience.length },
    );
    // A boolean is what this step answered before it held its own gates: a run parked across the
    // upgrade replays one.
    countStep(tally, typeof counts === 'boolean' ? sendCounts(counts) : counts);
    return undefined;
  }

  const one = channel as NotifyChannel<Params>;
  if (delivery.digestMs !== undefined) {
    return openDigest({ walk, channel: one, delivery, wants });
  }

  await eachChunk(walk, async (chunk, index) => {
    // Named by the chunk's place in the audience the `open` step froze — never by who in it was
    // ALLOWED, which is re-read on a retry: a name over the allowed list would replay a stored
    // chunk for a different set of people. Each chunk is ONE step: a retry re-runs the chunk, and
    // the ledger answers `sent` for every recipient it already reached (counted `replayed`).
    const name = `deliver:${one.name}:chunk-${String(index)}`;
    const counts = await step.run(name, async (signal): Promise<StepCounts> => {
      if (!(await wants(event))) return { ...NOBODY, skipped: chunk.length };
      const allowed = await allowedBy(walk, one.name, chunk);
      const sent = await deliverChunk(walk, one, allowed, signal);
      return { ...sent, suppressed: chunk.length - allowed.length };
    });
    countStep(tally, counts);
  });
  return undefined;
}

/** ONE send for the whole audience, whoever in it the preferences allow. */
async function deliverBulk<Params>(
  walk: Walk<Params>,
  channel: BulkNotifyChannel<Params>,
  signal: AbortSignal,
): Promise<StepCounts> {
  const { event, ctx } = walk;
  const allowed: Recipient[] = [];
  for (const chunk of chunksOf(walk.audience)) {
    allowed.push(...(await allowedBy(walk, channel.name, chunk)));
  }
  const suppressed = walk.audience.length - allowed.length;
  if (allowed.length === 0) return { ...NOBODY, suppressed };
  const sent = await attemptDelivery(
    {
      ledger: notifyStores().ledger,
      claim: {
        notifier: walk.plan.name,
        key: event.key,
        // ONE row for the audience: a bulk send is one thing, and half of it is not a state this
        // package can represent.
        recipient: null,
        channel: channel.name,
        tenant: walk.tenant,
      },
      notifier: walk.plan.name,
      channel: channel.name,
      recipients: allowed.length,
      ctx,
      send: (abort) =>
        channel.deliver({ ctx, recipients: allowed, event, batch: [event], signal: abort }),
    },
    signal,
  );
  return { ...sendCounts(sent), suppressed };
}

/** One chunk's recipients, each one delivery of its own (`sendEach`). */
function deliverChunk<Params>(
  walk: Walk<Params>,
  channel: NotifyChannel<Params>,
  allowed: readonly Recipient[],
  signal: AbortSignal,
): Promise<StepCounts> {
  const { event, ctx } = walk;
  return sendEach(walk, allowed, signal, (recipient, abort) =>
    attemptDelivery(
      {
        ledger: notifyStores().ledger,
        claim: {
          notifier: walk.plan.name,
          key: event.key,
          recipient: recipient.id,
          channel: channel.name,
          tenant: walk.tenant,
        },
        notifier: walk.plan.name,
        channel: channel.name,
        recipients: 1,
        ctx,
        send: (stop) =>
          channel.deliver({
            ...{ ctx, recipient, event, batch: [event], signal: stop },
            dedupeKey:
              walk.tenant === undefined ? event.key : JSON.stringify([event.key, walk.tenant]),
          }),
      },
      abort,
    ),
  );
}
