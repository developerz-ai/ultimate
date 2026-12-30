// The ledger statements of 33.4, as its pods send them beside this release's during a deploy.

/** The claim of the release before, which names no org: what a pod of it sends during a deploy. */
export const CLAIM_BEFORE = `
insert into x_notify_deliveries (notifier, key, recipient, channel, status, attempts, at, claim_id)
values ($1, $2, $3, $4, 'sending', 1, $5, $6::uuid)
on conflict (notifier, key, channel, coalesce(recipient, ''))
do update set attempts = x_notify_deliveries.attempts + 1, status = 'sending', at = excluded.at,
              claim_id = excluded.claim_id
where x_notify_deliveries.status <> 'sent'
  and (x_notify_deliveries.status <> 'sending' or x_notify_deliveries.at < $7)
returning attempts
`;

export const SETTLE_BEFORE = `
update x_notify_deliveries set status = $5, at = $6
where notifier = $1 and key = $2 and channel = $4 and coalesce(recipient, '') = coalesce($3, '')
  and claim_id = $7::uuid and status = 'sending'
returning key
`;
