// Two orgs under one `key` in the ledger and the inbox, one table over the memory stores
// (`tenant-key.test.ts`) and a real Postgres (`tenant-key.live.test.ts`).

import { expect, test } from 'bun:test';
import type { InboxStore } from './inbox';
import type { DeliveryClaim, DeliveryLedger } from './ledger';

const AT = new Date('2026-12-29T09:00:00Z');
const DAY_MS = 86_400_000;

export interface OwnedStores {
  readonly ledger: DeliveryLedger;
  readonly inbox: InboxStore;
  /** The sweep: every delivery and message older than a day at `now`. Absent where the stores have none. */
  readonly sweep?: (now: Date) => Promise<unknown>;
}

let minted = 0;

export function ownedByOrg(where: string, stores: () => OwnedStores): void {
  const claimOf = (tenant?: string): DeliveryClaim => ({
    ...{ notifier: `weekly-${String(minted)}`, key: 'week:52', recipient: null, channel: 'slack' },
    ...(tenant === undefined ? {} : { tenant }),
  });
  const send = async (claim: DeliveryClaim, at = AT): Promise<string> => {
    const { ledger } = stores();
    const answer = await ledger.claim(claim, at);
    if (answer.outcome !== 'owned') return answer.outcome;
    expect(await ledger.settle(claim, 'sent', at, answer.claimId)).toBe(true);
    return 'delivered';
  };

  test(`${where}: each org's delivery is sent once, whoever came first`, async () => {
    minted += 1;
    expect(await send(claimOf('a'))).toBe('delivered');
    expect(await send(claimOf('b'))).toBe('delivered');
    expect(await send(claimOf('a'))).toBe('sent');
    expect(await send(claimOf('b'))).toBe('sent');
    const { ledger } = stores();
    expect(await ledger.find(claimOf('b'))).toMatchObject({ tenant: 'b', status: 'sent' });
    // The key as the app says it: the first org's row, as a reader that names no org always had it.
    expect(await ledger.find(claimOf())).toMatchObject({ key: 'week:52', tenant: 'a' });
  });

  test(`${where}: a live claim of one org is held for that org alone, and settled by its id`, async () => {
    minted += 1;
    const { ledger } = stores();
    const first = await ledger.claim(claimOf('a'), AT);
    const second = await ledger.claim(claimOf('b'), AT);
    if (first.outcome !== 'owned' || second.outcome !== 'owned') {
      return expect.unreachable('two orgs, two deliveries');
    }
    expect((await ledger.claim(claimOf('b'), AT)).outcome).toBe('held');
    // One org's id settles nothing of the other's.
    expect(await ledger.settle(claimOf('b'), 'sent', AT, first.claimId)).toBe(false);
    expect(await ledger.settle(claimOf('b'), 'failed', AT, second.claimId)).toBe(true);
    expect(await ledger.settle(claimOf('a'), 'sent', AT, first.claimId)).toBe(true);
    expect(await send(claimOf('b'))).toBe('delivered');
  });

  test(`${where}: a row that names no org is anybody's, as an older release left it`, async () => {
    minted += 1;
    expect(await send(claimOf())).toBe('delivered');
    expect(await send(claimOf('a'))).toBe('sent');
  });

  test(`${where}: a claim over one that named no org says so until it is sent`, async () => {
    const { ledger } = stores();
    const claimed = async (claim: DeliveryClaim, at: Date) => {
      const answer = await ledger.claim(claim, at);
      if (answer.outcome !== 'owned') return expect.unreachable(answer.outcome);
      expect(await ledger.settle(claim, 'failed', at, answer.claimId)).toBe(true);
      return answer.orgless;
    };
    minted += 1;
    expect(await claimed(claimOf(), AT)).toBe(false);
    expect([await claimed(claimOf('b'), AT), await claimed(claimOf('b'), AT)]).toEqual([
      true,
      true,
    ]);
    // Another org's delivery is its own, and was never tried by anybody else.
    expect([await claimed(claimOf('a'), AT), await claimed(claimOf('a'), AT)]).toEqual([
      false,
      false,
    ]);
  });

  // An event key is the app's own text, and may be its caller's: an id a webhook sent, a slug.
  test(`${where}: no key one org can spell stands where another org's delivery is kept`, async () => {
    const spelled = (org: string, key: string): readonly string[] => [
      JSON.stringify([org, key]),
      JSON.stringify(['slack', org, key]),
      JSON.stringify([`weekly-${String(minted)}`, org, key]),
    ];
    minted += 1;
    for (const [sender, victim] of [
      ['a', 'b'],
      ['a', 'a'],
    ] as const) {
      const key = `evt-${sender}${victim}`;
      const other = victim === 'a' ? 'b' : 'a';
      // The plain key is taken, so the victim's own delivery of it is kept apart.
      for (const text of [key, ...spelled(victim, key)]) {
        const org = text === key ? other : sender;
        expect(await send({ ...claimOf(org), key: text })).toBe('delivered');
      }
      expect(await send({ ...claimOf(victim), key })).toBe('delivered');
      expect(await send({ ...claimOf(victim), key })).toBe('sent');
      for (const text of spelled(victim, key)) {
        expect(await send({ ...claimOf(sender), key: text })).toBe('sent');
      }
      expect(await stores().ledger.find({ ...claimOf(victim), key })).toMatchObject({
        ...{ key, channel: 'slack', tenant: victim },
      });

      const recipient = `ben-${String(minted)}`;
      const add = (tenant: string, said: string) =>
        stores().inbox.add({
          ...{ recipient, notifier: 'weekly', key: said, params: {}, createdAt: AT, tenant },
        });
      const before = [await add(other, key)];
      for (const text of spelled(victim, key)) before.push(await add(sender, text));
      const mine = await add(victim, key);
      expect(before.map((row) => row.id)).not.toContain(mine.id);
      expect((await add(victim, key)).id).toBe(mine.id);
      // Read back as the app said it: two rows of one event, each an org's.
      const listed = await stores().inbox.list({ recipient });
      expect(mine).toMatchObject({ notifier: 'weekly', key });
      expect(listed.filter((row) => row.key === key && row.notifier === 'weekly')).toHaveLength(2);
    }
  });

  test(`${where}: the first org's row swept, the second org's still answers for it`, async () => {
    const { sweep } = stores();
    if (sweep === undefined) return;
    minted += 1;
    expect(await send(claimOf('a'))).toBe('delivered');
    const later = new Date(AT.getTime() + DAY_MS / 2);
    expect(await send(claimOf('b'), later)).toBe('delivered');
    const now = new Date(AT.getTime() + DAY_MS + 1);
    await sweep(now);
    expect(await send(claimOf('b'), now)).toBe('sent');
    expect(await send(claimOf('a'), now)).toBe('delivered');
  });

  const messageOf = (tenant: string, createdAt = AT) => ({
    ...{ recipient: `ana-${String(minted)}`, notifier: 'weekly', key: 'week:52' },
    ...{ params: { of: tenant }, createdAt, tenant },
  });

  test(`${where}: the inbox holds one row an org, and a replay adds none`, async () => {
    minted += 1;
    const { inbox } = stores();
    const [a, b] = [await inbox.add(messageOf('a')), await inbox.add(messageOf('b'))];
    expect(a.key).toBe('week:52');
    expect(b.id).not.toBe(a.id);
    const again = [await inbox.add(messageOf('a')), await inbox.add(messageOf('b'))];
    expect(again.map((row) => row.id)).toEqual([a.id, b.id]);
    expect(await inbox.list({ recipient: a.recipient })).toHaveLength(2);
  });

  test(`${where}: the first org's message swept, a replay of the second's adds none`, async () => {
    const { inbox, sweep } = stores();
    if (sweep === undefined) return;
    minted += 1;
    const a = await inbox.add(messageOf('a'));
    const later = new Date(AT.getTime() + DAY_MS / 2);
    const b = await inbox.add(messageOf('b', later));
    await sweep(new Date(AT.getTime() + DAY_MS + 1));
    const ids = async () => (await inbox.list({ recipient: a.recipient })).map((row) => row.id);
    expect(await ids()).toEqual([b.id]);
    // The plain key is free now, and is not the second org's to take.
    expect(await inbox.add(messageOf('b', later))).toEqual(b);
    expect(await ids()).toEqual([b.id]);
    // The first org's is: its own message is gone, and a replay past the window writes it anew.
    const anew = await inbox.add(messageOf('a'));
    expect((await ids()).toSorted()).toEqual([b.id, anew.id].toSorted());
  });

  // An app may write to the store itself, under any name and an empty key.
  test(`${where}: a name that only looks like a place apart is answered as written`, async () => {
    minted += 1;
    const { inbox } = stores();
    const notifier = JSON.stringify(['weekly', 'b', 'week:52']);
    const { tenant, ...write } = { ...messageOf('a'), notifier, key: '' };
    for (const message of [write, { ...write, recipient: `${write.recipient}-2`, tenant }]) {
      expect(await inbox.add(message)).toMatchObject({ notifier, key: '' });
      const listed = await inbox.list({ recipient: message.recipient });
      expect(listed.map((row) => [row.notifier, row.key])).toEqual([[notifier, '']]);
    }
  });
}
