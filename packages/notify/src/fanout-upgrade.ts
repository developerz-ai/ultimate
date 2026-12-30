// What a run that 33.4 or older began still owes its first attempts. They named no org, to the ledger
// or to a provider, and a retry on this release has to be known as the delivery they may have made.

import type { DeliveryArgs } from './channel';
import type { Walk } from './fanout-walk';
import type { DeliveryClaim } from './ledger';
import { notifyStores } from './stores';
import { isForeign } from './tenant-key';

/**
 * `orglessKey`, for a delivery such an attempt may have handed to a provider. Not for one kept apart:
 * another org has the plain place, and the provider would take this for that org's message.
 */
export async function keyedBefore<Params>(
  { begunBefore }: Pick<Walk<Params>, 'begunBefore'>,
  claim: DeliveryClaim,
): Promise<Pick<DeliveryArgs<Params>, 'orglessKey'>> {
  if (!begunBefore) return {};
  const plain = await notifyStores().ledger.find({ ...claim, tenant: undefined });
  return plain !== undefined && isForeign(plain, claim) ? {} : { orglessKey: true };
}
