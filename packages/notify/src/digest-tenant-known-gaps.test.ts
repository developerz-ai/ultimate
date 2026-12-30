// What `wiki/Known-Gaps.md` says a digest over two orgs still does. Closing the gap turns its test red,
// and the row there is what to edit with it.

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { userActor } from '@ultimat3/core';
import { resetJobs } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { installNotifyStores, resetNotifyStores } from './adapter';
import { deliveryChannel } from './channel';
import { memoryDigestStore } from './digest';
import { memoryDeliveryLedger } from './ledger';
import { notifier } from './notifier';
import { driver } from './notify-fixture';

type Week = { orgId: string; week: string };

beforeEach(() => resetJobs());
afterEach(() => {
  resetNotifyStores();
  resetJobs();
});

test("known gap: a digest asks if and unless about another org's event under the first org's ctx", async () => {
  installNotifyStores({ ledger: memoryDeliveryLedger(), digest: memoryDigestStore() });
  const asked: string[] = [];
  const handle = notifier<Week>({
    name: 'weekly',
    input: t.object({ orgId: t.string, week: t.string }),
    tenant: ({ orgId }) => orgId,
    key: ({ week }) => `week:${week}`,
    deliver: [
      {
        channel: deliveryChannel<Week>('email', () => undefined),
        digest: { window: '15m' },
        if: ({ event, ctx }) => {
          asked.push(`${event.params.orgId} under ${String(ctx.actor?.orgId)}`);
          return true;
        },
      },
    ],
  } as Parameters<typeof notifier<Week>>[0]);
  const runs = ['org-a', 'org-b'].map((orgId) => ({
    run: driver<Week>({ runId: orgId, actor: userActor({ id: 'worker', orgId }) }),
    payload: { params: { orgId, week: '52' }, recipients: [{ id: 'ana' }] },
  }));
  for (const { run, payload } of runs) await run.once(handle, payload);
  asked.length = 0;
  // The run that opened the window sends it, the second org's event included.
  for (const { run, payload } of runs) await run.finish(handle, payload);
  expect(asked).toContain('org-b under org-a');
});
