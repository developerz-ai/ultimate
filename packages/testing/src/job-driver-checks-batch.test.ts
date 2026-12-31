// The proof that the checks on `holderIds` and `behind` can fail: the memory driver with one member
// answering wrongly, one mistake each. And a driver without them, which is asked neither.

import { describe, expect, test } from 'bun:test';
import { uuidV7 } from '@ultimat3/core';
import type { EnqueueRequest, JobDriver } from '@ultimat3/jobs';
import { memoryJobDriver } from '@ultimat3/jobs';
import { BATCH_CHECKS } from './job-driver-checks-batch';
import { testName } from './test-types';

const [ROWS, UNDONE, BEHIND] = [
  'holderIds names, in order, the row',
  'holderIds names no run a cancel',
  'behind names those',
] as const;

const check = (name: string) =>
  BATCH_CHECKS.find((each) => each.name.startsWith(name)) ??
  expect.unreachable(`no check named ${name}`);

type HolderIds = NonNullable<JobDriver['holderIds']>;
type Behind = NonNullable<JobDriver['behind']>;

/** `holderIds` as `wrong` makes it of the right one. */
const holding = (wrong: (right: HolderIds, driver: JobDriver) => HolderIds) => (): JobDriver => {
  const inner = memoryJobDriver();
  const right = inner.holderIds ?? expect.unreachable('the memory driver answers holderIds');
  return { ...inner, holderIds: wrong(right, inner) };
};

const waiting = (wrong: (right: Behind) => Behind) => (): JobDriver => {
  const inner = memoryJobDriver();
  const right = inner.behind ?? expect.unreachable('the memory driver answers behind');
  return { ...inner, behind: wrong(right) };
};

/** By name and key as they were first seen: a holder that has ended, or is being undone, included. */
const remembering = (): JobDriver => {
  const inner = memoryJobDriver();
  const seen = new Map<string, string>();
  const keyOf = (one: EnqueueRequest) =>
    `${one.name}\n${one.tenantId ?? ''}\n${one.idempotencyKey}`;
  return {
    ...inner,
    enqueue: async (request) => {
      const answer = await inner.enqueue(request);
      if (!seen.has(keyOf(request))) seen.set(keyOf(request), answer.id);
      return answer;
    },
    holderIds: async (requests) => {
      const right = (await inner.holderIds?.(requests)) ?? [];
      return requests.map((one, at) => right[at] ?? seen.get(keyOf(one)));
    },
  };
};

const WRONG: readonly (readonly [string, string, () => JobDriver])[] = [
  ['a row that has ended for its key', ROWS, remembering],
  ['the run a cancel is undoing for its key', UNDONE, remembering],
  [
    'nothing for a request’s own id',
    ROWS,
    holding((right) => (requests) => right(requests.map((one) => ({ ...one, id: uuidV7() })))),
  ],
  [
    'the holders alone, with no place kept for the rest',
    ROWS,
    holding(
      (right) => async (requests) => (await right(requests)).filter((id) => id !== undefined),
    ),
  ],
  [
    'another tenant’s row',
    ROWS,
    holding(
      (right) => (requests) => right(requests.map(({ tenantId: _dropped, ...rest }) => rest)),
    ),
  ],
  [
    'by sending the request, which adds its row',
    ROWS,
    holding((right, driver) => async (requests) => {
      const answer = await right(requests);
      for (const one of requests) if (one.idempotencyKey === 'nobody') await driver.enqueue(one);
      return answer;
    }),
  ],
  [
    'one place for an empty list',
    ROWS,
    holding((right) => async (requests) => (requests.length === 0 ? [undefined] : right(requests))),
  ],
  [
    'no place at all where nobody holds the key',
    UNDONE,
    holding((right) => async (requests) => {
      const answer = await right(requests);
      return answer.some((id) => id !== undefined) ? answer : [];
    }),
  ],
  ['every id it is asked', BEHIND, waiting(() => async (_name, ids) => ids)],
  ['no id at all', BEHIND, waiting(() => async () => [])],
  [
    'an id it once had behind a run, its row there or not',
    BEHIND,
    waiting((right) => {
      const once = new Set<string>();
      return async (name, ids) => {
        for (const id of await right(name, ids)) once.add(id);
        return ids.filter((id) => once.has(id));
      };
    }),
  ],
];

describe(
  testName('unit', 'a job driver that misanswers what a batch asks fails conformance'),
  () => {
    test.each(WRONG)('it answers %s', async (_what, name, wrong) => {
      await check(name).run(memoryJobDriver());
      await expect(check(name).run(wrong())).rejects.toThrow();
    });

    test('a driver without the members is asked neither', async () => {
      const { holderIds: _holderIds, behind: _behind, ...older } = memoryJobDriver();
      for (const each of BATCH_CHECKS) await each.run(older);
    });
  },
);
