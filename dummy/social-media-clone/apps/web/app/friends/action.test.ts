// unit — the two answers a screen button posts, through `invoke`: row loader, policy, handler, and
// where the browser lands. The screen runs no script, so a double click is two requests: the second
// finds the first one's work done, and must say the same thing rather than refuse the person.

import { db } from '@social-media-clone/db';
import { userId } from '@social-media-clone/domain';
import { answersNatively } from '@ultimat3/action';
import { ctxOf } from '@ultimat3/core';
import type { Actor } from '@ultimat3/policy';
import { expect, unitTest } from '@ultimat3/testing';
import { viewerActor } from '../../shared/actor';
import { respondFriend } from './actions/respond-friend';
import { unblockUser } from './actions/unblock-user';
import { blockPerson, requestFriendship } from './service';

const EVA = '00000000-0000-4000-8000-00000000ac01';
const FIN = '00000000-0000-4000-8000-00000000ac02';
const GUS = '00000000-0000-4000-8000-00000000ac03';
const NOW = new Date('2026-08-11T12:00:00Z');

const seeded = (async () => {
  for (const [id, handle] of [
    [EVA, 'action_eva'],
    [FIN, 'action_fin'],
    [GUS, 'action_gus'],
  ] as const) {
    await db.users.insert({
      id,
      handle,
      email: `${handle}@fixture.example`,
      displayName: handle,
      role: 'member',
      createdAt: NOW,
      updatedAt: NOW,
    });
  }
  await requestFriendship(FIN, EVA, NOW);
  await blockPerson(EVA, GUS, NOW);
})();

const as = (id: string) => {
  const actor: Actor = {
    ...viewerActor({ id: userId(id), role: 'member', friendIds: [], blockedIds: [] }),
    permissions: ['friend:respond', 'block:delete'],
  };
  return { ctx: ctxOf({ actor }), actor, surface: 'http' as const };
};
const respond = respondFriend.named('respondFriend');
const unblock = unblockUser.named('unblockUser');

unitTest('accepting twice is one yes: the second press answers the same row', async () => {
  await seeded;
  const yes = { requesterId: FIN, decision: 'accept' as const };
  const first = await respond(yes, as(EVA));
  expect(first.status).toBe('accepted');
  const second = await respond(yes, as(EVA));
  // Unmoved, `respondedAt` included: nothing was written.
  expect(second).toEqual(first);
});

unitTest('a yes is still not taken back by declining, nor answered by who asked', async () => {
  await seeded;
  await respond({ requesterId: FIN, decision: 'accept' }, as(EVA));
  await expect(respond({ requesterId: FIN, decision: 'decline' }, as(EVA))).rejects.toMatchObject({
    code: 'X_FORBIDDEN',
  });
  await expect(respond({ requesterId: EVA, decision: 'accept' }, as(FIN))).rejects.toMatchObject({
    code: 'X_FORBIDDEN',
  });
});

unitTest('lifting a block twice answers the same pair', async () => {
  await seeded;
  const pair = { blockerId: EVA, blockedId: GUS };
  expect(await unblock({ userId: GUS }, as(EVA))).toEqual(pair);
  expect(await unblock({ userId: GUS }, as(EVA))).toEqual(pair);
});

unitTest('both answer a browser with the friends page, never with JSON', () => {
  expect([answersNatively(respond), answersNatively(unblock)]).toEqual([true, true]);
});
