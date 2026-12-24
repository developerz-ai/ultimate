// The simulator's clock turns the process's own timers for the length of a run, and one process runs
// many test files: a timer an earlier file left behind is that file's, never a move of the schedule.
// Taken for one it put a live run a millisecond ahead of memory's, and the comparison went red.

import { expect, test } from 'bun:test';
import { simRandom } from './sim-random-fixture';
import { simTime } from './sim-time-fixture';

test('only what the fleet arms waits for the schedule; anybody else keeps the real timer', async () => {
  let owner: string | undefined;
  const time = simTime(() => owner, simRandom(1, 'timers' as never));
  try {
    const fired: string[] = [];
    const { promise, resolve } = Promise.withResolvers<void>();
    // Armed through the global, as code that has never heard of the simulator does.
    globalThis.setTimeout(() => {
      fired.push('left over');
      resolve();
    }, 1);
    expect(time.timers()).toEqual([]);
    owner = 'w1';
    globalThis.setTimeout(() => fired.push('of the fleet'), 1);
    expect(time.timers()).toHaveLength(1);
    owner = undefined;
    await promise;
    expect(fired).toEqual(['left over']);
  } finally {
    time.release();
  }
}, 2_000);

test('a draw of anybody else leaves the seed’s own stream where it was', () => {
  const drawn = (foreign: boolean): readonly number[] => {
    let owner: string | undefined = 'w1';
    const time = simTime(() => owner, simRandom(1, 'draws' as never));
    try {
      const first = Math.random();
      if (foreign) {
        owner = undefined;
        Math.random();
        owner = 'w1';
      }
      return [first, Math.random()];
    } finally {
      time.release();
    }
  };
  expect(drawn(true)).toEqual(drawn(false));
});
