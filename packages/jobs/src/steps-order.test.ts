// What holds an answer back in `steps-order.ts`, and what lets it go again: the store, a refused write,
// the end of the attempt. What a body sees of the order is `steps-order-fixture.ts`, on every store.

import { describe, expect, test } from 'bun:test';
import { useFakeTime } from './fake-time-fixture';
import { stepOrder } from './steps-order';
import { loopTurn } from './watched-wait';

const turns = async (count = 20): Promise<void> => {
  for (let turn = 0; turn < count; turn += 1) await loopTurn();
};

/** Two steps asked for together, the first of them on its way to a store that does not answer. */
const behind = () => {
  const attempt = new AbortController();
  const order = stepOrder(attempt.signal);
  order.recorded([]);
  const askedAt = order.given();
  const said: string[] = [];
  const stamps = [order.stamp('first', 100), order.stamp('second', 100)];
  const answered = (name: string): void => {
    void order.answer(name, askedAt).then(() => said.push(name));
  };
  return { attempt, order, said, stamps, answered };
};

test('each completed step gets an instant of its own, and the same one when it is asked again', () => {
  const { order, stamps } = behind();
  expect(stamps).toEqual([100, 101]);
  expect([order.stamp('first', 500), order.stamp('third', 90)]).toEqual([100, 102]);
});

test('a step begins later than each that was over by then, whatever the clock says', () => {
  const order = stepOrder(new AbortController().signal);
  const record = (name: string, status: 'completed' | 'failed' | 'waiting', startedAt: number) =>
    ({ runId: 'r', name, status, startedAt, attempts: 1 }) as const;
  // By a worker whose clock is ahead of this one's; the wait is not over.
  order.recorded([record('a', 'completed', 100), record('b', 'failed', 90)]);
  order.recorded([record('c', 'waiting', 500)]);
  expect([order.starts(40), order.starts(40), order.starts(300)]).toEqual([101, 101, 300]);
  order.ended(300);
  expect(order.starts(300)).toBe(301);
});

test('a later answer waits for the record before it, and both come in order', async () => {
  const { order, said, answered } = behind();
  order.landed('second');
  answered('second');
  await turns();
  expect(said).toEqual([]);
  order.landed('first');
  answered('first');
  await turns();
  expect(said).toEqual(['first', 'second']);
});

test('a record that is refused holds nothing back', async () => {
  const { order, said, answered } = behind();
  order.landed('second');
  answered('second');
  order.gone('first');
  await turns();
  expect(said).toEqual(['second']);
});

// It may be on the record, and is first there: whoever hears a later answer now could hear this one next time.
test('one that may be stored or not ends what comes after it, and nothing that came before', async () => {
  const { order, said, answered } = behind();
  const why = new TypeError('connection reset');
  const third = order.stamp('third', 100);
  const refused: unknown[] = [];
  const hears = (name: string): void => {
    void order.answer(name, -1).catch((error: unknown) => refused.push(name, error));
  };
  order.landed('first');
  order.landed('third');
  hears('third');
  await turns();
  expect([third, said, refused]).toEqual([102, [], []]);
  order.unsure('second', why);
  await turns();
  expect(refused).toEqual(['third', why]);
  order.stamp('fourth', 100);
  order.landed('fourth');
  hears('fourth');
  answered('first');
  await turns();
  expect([said, refused]).toEqual([['first'], ['third', why, 'fourth', why]]);
});

describe('a write that gets no answer', () => {
  const time = useFakeTime();

  for (const leaseMs of [0, 30_000]) {
    test(`is asked after once it has held back another one for a while, lease ${leaseMs}`, async () => {
      const order = stepOrder(new AbortController().signal, leaseMs);
      for (const name of ['first', 'second']) order.stamp(name, 100);
      const said: string[] = [];
      const ask = (): void => {
        void order
          .inTime('first', new Promise<string>(() => undefined))
          .then((answer) => said.push(`asked after: ${answer}`));
      };
      ask();
      // Nobody waits for it: the store has as long as it takes.
      await time.advance(60_000, 1_000);
      expect(said).toEqual([]);
      ask();
      order.landed('second');
      void order.answer('second', order.given()).then(() => said.push('second'));
      await time.advance(leaseMs + 1_000, 250);
      expect(said).toEqual(['asked after: undefined']);
      order.landed('first');
      await time.flush();
      expect(said).toEqual(['asked after: undefined', 'second']);
    });
  }
});

test('nor does a store that never answers, once the attempt is over', async () => {
  const { attempt, order, said, answered } = behind();
  order.landed('second');
  answered('second');
  await turns();
  attempt.abort();
  await turns();
  expect(said).toEqual(['second']);
});

test('a record on its way holds back no answer that is on the record before it', async () => {
  const order = stepOrder(new AbortController().signal);
  const step = { runId: 'r', status: 'completed', startedAt: 1, attempts: 1 } as const;
  order.recorded([
    { ...step, name: 'before', completedAt: 1 },
    { ...step, name: 'asked for later', completedAt: 2 },
    { ...step, name: 'after', completedAt: 3 },
  ]);
  const said: string[] = [];
  const answered = (name: string): void => {
    void order.answer(name, -1).then(() => said.push(name));
  };
  answered('after');
  await turns();
  order.stamp('on its way', 4);
  order.stamp('behind it', 5);
  order.landed('behind it');
  answered('behind it');
  await turns();
  answered('asked for later');
  await turns();
  expect(said).toEqual(['after', 'asked for later']);
  order.landed('on its way');
  await turns();
  expect(said).toEqual(['after', 'asked for later', 'behind it']);
});

// Passed over while the body did work of its own: asked for late, it is still before the ones after it.
test('an answer that has a verdict to pass is not overtaken, asked for late as well', async () => {
  const order = stepOrder(new AbortController().signal);
  const step = { runId: 'r', status: 'completed', startedAt: 1, attempts: 1 } as const;
  order.recorded(
    ['event', 'before', 'after'].map((name, at) => ({ ...step, name, completedAt: at })),
  );
  const said: string[] = [];
  const answered = (name: string): Promise<unknown> =>
    order.answer(name, -1).then(() => said.push(name));
  await answered('before');
  let pass = (): void => undefined;
  const verdict = new Promise<void>((resolve) => {
    pass = resolve;
  });
  void order.judged('event', () => verdict).then(() => answered('event'));
  void answered('after');
  await turns();
  expect(said).toEqual(['before']);
  pass();
  await turns();
  expect(said).toEqual(['before', 'event', 'after']);
});

test('steps one after another are answered at once', async () => {
  const order = stepOrder(new AbortController().signal);
  const steps = Array.from({ length: 50 }, (_, index) => ({
    runId: 'r',
    name: `page ${index}`,
    status: 'completed' as const,
    startedAt: index,
    completedAt: index,
    attempts: 1,
  }));
  order.recorded(steps);
  let turned = 0;
  void loopTurn().then(() => {
    turned += 1;
  });
  for (const { name } of steps) await order.answer(name, order.given());
  // Not one turn of the loop for all fifty: a backfill replays thousands.
  expect(turned).toBe(0);
});
