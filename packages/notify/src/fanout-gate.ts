// The two questions a send asks first: does `if` / `unless` still want it, and whose preferences
// allow it. Both are asked INSIDE the durable step that sends: the body replays from the top after a
// later `wait`, and an answer no step holds is taken again then, so a channel skipped at noon fired
// at one. A settled entry keeps its answer; a FAILED one is asked again, so an opt-out is obeyed.

import type { Walk } from './fanout-walk';
import type { NotifyEvent, Recipient } from './notification';
import type { ResolvedDelivery } from './plan';
import { notifyStores } from './stores';

/** Whether this entry still wants to send `event`. */
export type EventGate<Params> = (event: NotifyEvent<Params>) => Promise<boolean>;

/**
 * `if` and `unless` for one entry in one pass, asked at most once per event: the answer is about
 * the event and never about a recipient, so twenty chunks share it. First asked by the entry's own
 * step, so after its `wait`: a five-minute delay whose condition went false in minute three sends
 * nothing.
 */
export function eventGate<Params>(
  walk: Walk<Params>,
  delivery: ResolvedDelivery<Params>,
): EventGate<Params> {
  const answers = new Map<string, Promise<boolean>>();
  const ask = async (event: NotifyEvent<Params>): Promise<boolean> => {
    const gate = { event, ctx: walk.ctx };
    if (delivery.when !== undefined && !(await delivery.when(gate))) return false;
    return delivery.unless === undefined || !(await delivery.unless(gate));
  };
  return (event) => {
    const answered = answers.get(event.key) ?? ask(event);
    answers.set(event.key, answered);
    return answered;
  };
}

/**
 * The preference gate, ONE read per chunk and channel. The answer is intersected with the chunk:
 * an id the store invents reaches nobody.
 */
export async function allowedBy<Params>(
  walk: Walk<Params>,
  channel: string,
  chunk: readonly Recipient[],
): Promise<readonly Recipient[]> {
  const ids = new Set(
    await notifyStores().preferences.allowsMany({
      recipients: chunk,
      notifier: walk.plan.name,
      channel,
      event: walk.event,
      ctx: walk.ctx,
    }),
  );
  return chunk.filter((recipient) => ids.has(recipient.id));
}
