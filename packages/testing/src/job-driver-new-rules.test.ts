// A rule a minor adds to `jobDriverConformance` meets drivers apps wrote and proved before it
// existed: said as a warning there, red in this repository and from the next major. Proved over a
// real `bun test` process, and by a list no new check can join unmarked.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { JOB_DRIVER_CHECKS } from './job-driver-checks';
import { tempTree } from './temp-tree';
import { TEST_PROOF_ENV } from './test-proof';
import { testWarningsIn } from './test-warning';

/** The checks 33.1.4 shipped: what a driver an app wrote was already held to. */
const HELD_IN_33_1 = [
  'a row is claimed once, and an ack by its claim settles it',
  'a live idempotency key dedupes onto the row that holds it',
  'an empty queue list is refused, never read as every queue or as default',
  'a nack hands the row back, and the claim it ended can no longer settle it',
  'a dead-lettered row is counted dead and never claimed again',
  'a lapsed lease is re-claimed, and the worker that lost it can neither renew nor settle',
  'a lease lapsed on the final attempt is buried dead, reported once, never handed out',
  'dropExhausted buries the named job failed, not dead',
  'an empty claim says when its next row is due: none, a delayed row, a held lease',
  "a claimed row carries its run's steps: none on a first attempt, the written ones after",
  "onConflict: 'replace' gives a waiting holder the new input and runAt, never a running one",
  'a waiting row past its expiresAt is settled failed by the claim, reported, never run',
  'backlog counts the ready and delayed rows of one queue, no further than its cap',
  'holds answers whether a live row of that name and tenant holds the key',
  'a replace published again never overwrites the newer replace that landed after it',
  'a replace published again after its holder finished inserts no second, stale run',
  "a replace takes the newer request's expiresAt, or its absence",
  'x jobs retry forgets an expiry: a requeued row runs instead of being buried again',
  'x jobs retry forgets an onSettled debt: a requeued row is not re-told its old ending',
  'an ending settle of a hooked job owes onSettled until cleared under its claim',
  'a completion owes the result its ack stored, and a paid or requeued debt keeps none',
  'a retry, a suspension and an un-hooked settle owe nothing',
  'a row the claim buries or expires owes onSettled when settleOwed names its job',
];

/** On members no driver had by then: nobody's proof can break by them, so they are red at once. */
const ON_A_NEW_MEMBER = [
  'holderIds names, in order, the row each request would meet: by its own id, else its key; it adds none',
  'holderIds names no run a cancel is undoing for its key: an enqueue of it runs after that one',
  'behind names those of the ids that wait for a run a cancel is undoing, until each has a row',
];

test('every check added since the last major is marked as one', () => {
  const held = JOB_DRIVER_CHECKS.filter((check) => check.addedInMinor !== true);
  expect(held.map((check) => check.name)).toEqual([...HELD_IN_33_1, ...ON_A_NEW_MEMBER]);
});

describe('a driver written before the rule', () => {
  const tree = tempTree('job-driver-rules-', { inPackage: join(import.meta.dir, '..') });
  afterAll(() => tree.dispose());

  /** `jobDriverConformance` over the memory driver with `broken` laid over it, in its own process. */
  const prove = async (name: string, broken: string, proof: 'warn' | 'strict') => {
    const file = join(tree.path, `${name}.test.ts`);
    await Bun.write(
      file,
      `import { memoryJobDriver } from '@ultimat3/jobs';
import { behavesLike } from '${import.meta.dir}/shared-examples';
import { jobDriverConformance } from '${import.meta.dir}/job-driver-conformance';
behavesLike(jobDriverConformance, () => {
  const inner = memoryJobDriver();
  return { ...inner, ${broken} };
});
`,
    );
    const child = tree.spawn([process.execPath, 'test', file], {
      cwd: tree.path,
      env: { [TEST_PROOF_ENV]: proof, CLAUDECODE: undefined, AGENT: undefined },
      timeout: 60_000,
    });
    const [code, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
      new Response(child.stdout).text(),
    ]);
    return { code, stderr, said: testWarningsIn(stderr) };
  };
  /** It debounces as every driver did before `compensates` reached the seam. */
  const FORGETS = 'enqueue: ({ compensates: _dropped, ...request }) => inner.enqueue(request)';

  test('is told, by the check it breaks and with what it did, and its suite stays green', async () => {
    const { code, stderr, said } = await prove('told', FORGETS, 'warn');
    expect([code, stderr]).toEqual([0, expect.stringContaining(' 0 fail')]);
    const waits = said.filter((line) => line.includes('waits for that run, and starts when it'));
    expect(waits).toHaveLength(1);
    expect(waits[0]).toStartWith(
      'jobDriverConformance in told.test.ts: this job driver breaks "co',
    );
    expect(waits[0]).toContain(' — fix: ');
    expect(waits[0]).toContain('ULTIMATE_TEST_PROOF=strict bun test');
  }, 90_000);

  test('is red where the proof is strict', async () => {
    const { code, stderr, said } = await prove('red', FORGETS, 'strict');
    expect(code).toBe(1);
    expect(stderr).toContain('(fail) behaves like a job driver > compensates: a replace onto a');
    expect(said).toEqual([]);
  }, 90_000);

  test('is red on a rule it was already held to, whatever the proof', async () => {
    const buries = 'claim: (options) => inner.claim({ ...options, dropExhausted: undefined })';
    const { code, stderr } = await prove('held', buries, 'warn');
    expect(code).toBe(1);
    expect(stderr).toContain('(fail) behaves like a job driver > dropExhausted buries');
  }, 90_000);
});
