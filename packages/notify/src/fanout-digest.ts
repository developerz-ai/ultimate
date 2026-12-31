// The digest branch of the fan-out, in two turns of its agenda: append every allowed recipient's
// event to its window at the channel's own turn, and let whichever run OPENED a window own its
// flush, when the window ends. What stands between the two is every other channel's own business.
//
// Exactly one run opens a given window, so exactly one sleeps on it — which is what stops fifty
// events in one hour from scheduling fifty flushes of the same digest.

import { fingerprint } from '@ultimat3/core';
import type { StepOutput } from '@ultimat3/jobs';
import { attemptDelivery } from './attempt';
import type { NotifyChannel } from './channel';
import type { DigestSlot } from './digest';
import type { EventGate } from './fanout-gate';
import { allowedBy, allowedEvents, eventGate } from './fanout-gate';
import type { Turn, Walk } from './fanout-walk';
import { chunksOf, countStep, NOBODY } from './fanout-walk';
import type { NotifyEvent, Recipient } from './notification';
import type { ResolvedDelivery } from './plan';
import { notifyStores, requireDigest } from './stores';

export interface DigestDelivery<Params> {
  readonly walk: Walk<Params>;
  readonly channel: NotifyChannel<Params>;
  readonly delivery: ResolvedDelivery<Params>;
  readonly wants: EventGate<Params>;
}

/**
 * An event as its window keeps it: with the address its OWN run had for the person, `null` for none. One
 * that 33.4 put there names no address, and goes where the run that sends reaches them.
 */
interface Held<Params> extends NotifyEvent<Params> {
  readonly to?: string | null;
}

/** One recipient's window this run owns, emptied into its `digest-drain:` step. */
interface Drained {
  readonly recipient: Recipient;
  readonly endsAt: number;
  readonly batch: StepOutput<readonly NotifyEvent<unknown>[]>;
}

/** The slot of each recipient, its group asked of the event once per turn. */
const slotsOf = <Params>({
  walk,
  channel,
  delivery,
}: DigestDelivery<Params>): ((recipient: string) => DigestSlot) => {
  // As the app said it, with no org folded in: a run flushes the slot it computes, and a pod of the
  // release before computes this one. Under any other name its drain found nothing, and told nobody.
  const group = delivery.group?.(walk.event) ?? walk.plan.name;
  return (recipient) => ({
    recipient,
    notifier: walk.plan.name,
    channel: channel.name,
    group,
  });
};

/** The append, at the channel's turn: the flush of what it opened, or nothing when it only joined. */
export async function openDigest<Params>(input: DigestDelivery<Params>): Promise<Turn | undefined> {
  const { walk, channel, delivery, wants } = input;
  const { plan, event, ctx, runId, step, tally } = walk;
  const windowMs = delivery.digestMs ?? 0;
  const digest = requireDigest(plan.name);
  const slotFor = slotsOf(input);

  // The windows this run opened, by recipient: each owner's OWN window end, because two recipients'
  // windows need not close together and the drain takes the window it names.
  const owned = new Map<string, number>();
  let lastEndsAt = 0;
  let index = 0;
  for (const chunk of chunksOf(walk.audience)) {
    // Who is appended is decided ONCE and checkpointed. Read again on a retry, somebody who opted
    // in meanwhile opened a window whose send chunk had already gone out: drained, never sent.
    const appended = await step.run(
      `digest-allowed:${channel.name}:chunk-${String(index)}`,
      async () => {
        if (!(await wants(event))) return { skipped: chunk.length, suppressed: 0, ids: [] };
        const allowed = await allowedBy(walk, channel.name, chunk);
        return {
          skipped: 0,
          suppressed: chunk.length - allowed.length,
          ids: allowed.map((recipient) => recipient.id),
        };
      },
    );
    index += 1;
    countStep(tally, { ...NOBODY, skipped: appended.skipped, suppressed: appended.suppressed });
    // ONE STEP PER APPEND, and the step store is the fence: a completed append is never redone, so
    // the same event never lands in a digest twice. NOT chunked (`NOTIFY_CHUNK_SIZE`) for that
    // reason: a chunk step re-runs whole. One step for the whole pass re-ran every append
    // when any one failed, and the window a re-run append had joined may already have been drained
    // and deleted by its owner — nothing in the store remembered it, so the event went out again in
    // a second digest. The appender id is the store's own defence behind the step: an append whose
    // write committed but whose answer was lost, or a run whose step history is gone, gets back the
    // window it already landed in — `opened` included — for as long as that window exists.
    const ids = new Set(appended.ids);
    for (const { id, to } of chunk) {
      if (!ids.has(id)) continue;
      const held: Held<Params> = { ...event, to: to ?? null };
      const bucket = await step.run(`digest:${channel.name}:${id}`, () =>
        digest.append({
          slot: slotFor(id),
          event: held,
          windowMs,
          now: ctx.now(),
          appender: `${runId}:${id}`,
        }),
      );
      if (!bucket.opened) {
        tally.digested += 1;
        continue;
      }
      owned.set(id, bucket.endsAt);
      lastEndsAt = Math.max(lastEndsAt, bucket.endsAt);
    }
  }
  if (owned.size === 0) return undefined;
  return {
    at: lastEndsAt,
    sleep: `digest-wait:${channel.name}`,
    flush: true,
    run: () => flushDigest(input, owned),
  };
}

/** The flush, once every window in `owned` has ended: each drained, then sent as one delivery. */
async function flushDigest<Params>(
  input: DigestDelivery<Params>,
  owned: ReadonlyMap<string, number>,
): Promise<undefined> {
  const { walk, channel, delivery } = input;
  const { plan, ctx, step, tally } = walk;
  const digest = requireDigest(plan.name);
  const slotFor = slotsOf(input);
  // Asked again now the window has closed: a gate of its own, whatever the append's answered.
  const stillWants = eventGate(walk, delivery);

  let index = 0;
  for (const chunk of chunksOf(walk.audience)) {
    // Named by the chunk's place in the frozen AUDIENCE, exactly as `deliver:<channel>:chunk-<n>`.
    // Over the owners still allowed, one opt-out before a retry moved everybody up a place: the
    // first of chunk 1 landed in chunk 0, already checkpointed as sent, with their window emptied.
    // `audience-<n>`, never the `chunk-<n>` 33.1 counted over the owners alone: a worker of either
    // version retrying the other's run would read a place as sent that held somebody else.
    const name = `digest-send:${channel.name}:audience-${String(index)}`;
    index += 1;
    // Drain stays ONE STEP PER WINDOW: a drain empties its window, and a process killed between a
    // drain and its checkpoint loses that batch (`DigestStore.drain`'s seam). A chunked drain would
    // widen that loss from one batch to five hundred. Its result is checkpointed, so a retry of
    // the send below replays each batch from the step store rather than from an emptied window.
    // Every owner's, opted out since or not: a window left behind is drained by their NEXT digest.
    const drained: Drained[] = [];
    for (const recipient of chunk) {
      const endsAt = owned.get(recipient.id);
      if (endsAt === undefined) continue;
      const batch = await step.run(`digest-drain:${channel.name}:${recipient.id}`, () =>
        digest.drain(slotFor(recipient.id), endsAt),
      );
      if (batch.length > 0) drained.push({ recipient, endsAt, batch });
    }
    if (drained.length === 0) continue;
    // ONE send step per chunk. Safe where a chunked APPEND is not: a re-run send is fenced per
    // recipient by the ledger claim below, so a chunk that failed part-way re-sends nobody it
    // already reached (counted `replayed`), exactly as `deliver:<channel>:chunk-<n>`.
    const counts = await step.run(name, async (signal) => {
      const allowed = await allowedEvents(
        walk,
        channel.name,
        drained.map(({ recipient, batch }) => ({
          recipient,
          events: rehydrate(batch, plan.parseParams),
        })),
      );
      const answer = {
        delivered: 0,
        replayed: 0,
        skipped: 0,
        suppressed: drained.length - allowed.size,
      };
      for (const { recipient, endsAt } of drained) {
        const window: readonly Held<Params>[] | undefined = allowed.get(recipient);
        if (window === undefined) continue;
        const own = recipient.to ?? null;
        // One delivery an ADDRESS: another org's run may reach this person at one of its own, and what
        // that org tells them is not for the first one's.
        const addressed = new Map<string | null, NotifyEvent<Params>[]>();
        // Per EVENT, because the window holds other runs' events too: asked about this run's alone,
        // one stale event dropped every event that had joined it.
        for (const { to = own, ...entry } of window) {
          if (!(await stillWants(entry))) continue;
          const batch = addressed.get(to) ?? [];
          batch.push(entry);
          addressed.set(to, batch);
        }
        if (addressed.size === 0) answer.skipped += 1;
        // The window, not the event: a digest is one delivery for many events, so its identity, in the
        // ledger and at a provider, is the slot plus the window it closed. Two different windows for the
        // same recipient are two deliveries and must not dedupe into one. THIS recipient's end, never
        // the run's maximum: two runs whose maxima coincide would share one key.
        const closed = `digest:${slotFor(recipient.id).group}:${String(endsAt)}`;
        for (const [to, batch] of addressed) {
          const newest = batch.at(-1);
          if (newest === undefined) continue;
          const key = to === own ? closed : `${closed}:${fingerprint(to)}`;
          const sent = await attemptDelivery(
            {
              ledger: notifyStores().ledger,
              claim: {
                notifier: plan.name,
                key,
                recipient: recipient.id,
                channel: channel.name,
                tenant: walk.tenant,
              },
              notifier: plan.name,
              channel: channel.name,
              recipients: 1,
              ctx,
              send: (abort) =>
                channel.deliver({
                  ...{ ctx, event: newest, batch, signal: abort },
                  recipient: { ...recipient, to: to ?? undefined },
                  dedupeKey: key,
                  tenantOf: (event) => plan.tenantFor(event.params),
                }),
            },
            signal,
          );
          if (sent) answer.delivered += 1;
          else answer.replayed += 1;
        }
      }
      return answer;
    });
    countStep(tally, counts);
  }
  return undefined;
}

/**
 * A step answers the stored form, so the drained batch holds `at` and any date in `params` as ISO
 * strings on every attempt, and a channel is promised a `Date` and `Params`: both rebuilt here,
 * `params` through the notifier's own `input`, the parse a job's payload gets off the queue.
 */
const rehydrate = <Params>(
  batch: StepOutput<readonly NotifyEvent<unknown>[]>,
  parseParams: (raw: unknown) => Params,
): readonly NotifyEvent<Params>[] =>
  batch.map((entry) => ({
    ...entry,
    at: new Date(entry.at),
    params: parseParams(entry.params),
  }));
