// The handler's `idempotencyKey`: the caller's key as sent, so a handler can refuse what must not
// rest under one (a dry run whose answer a later real call would replay). `null` without a key and
// on an action that is not `idempotent`, where a key sent is ignored.

import { describe, expect, test } from 'bun:test';
import { ctxOf, userActor } from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { action } from './action';
import { memoryIdempotencyStore } from './idempotency-memory';
import { invoke } from './invoke';

const actor = userActor({ id: 'u1' });

function recorder(idempotent: boolean) {
  const seen: (string | null)[] = [];
  const target = action({
    input: t.object({ id: t.string }),
    output: t.object({ id: t.string }),
    policy: allow(),
    idempotent,
    handle: ({ input, idempotencyKey }) => {
      seen.push(idempotencyKey);
      return { id: input.id };
    },
  }).named(idempotent ? 'keyedDoc' : 'plainDoc');
  return { seen, target };
}

describe("the handler's idempotencyKey", () => {
  test("an idempotent action called with a key hands the handler the caller's key", async () => {
    const { seen, target } = recorder(true);
    await invoke(target, { id: 'd1' }, { ctx: ctxOf({ actor }), idempotencyKey: 'K-1' });
    expect(seen).toEqual(['K-1']);
  });

  test('an idempotent action called with no key hands the handler null', async () => {
    const { seen, target } = recorder(true);
    await target.as(actor, { id: 'd1' });
    expect(seen).toEqual([null]);
  });

  test('an action that is not idempotent hands the handler null, a key sent or not', async () => {
    const { seen, target } = recorder(false);
    await target.as(actor, { id: 'd1' }, { idempotencyKey: 'K-1' });
    expect(seen).toEqual([null]);
  });

  test('a replay runs no handler', async () => {
    const { seen, target } = recorder(true);
    const options = { ctx: ctxOf({ actor }), store: memoryIdempotencyStore(), idempotencyKey: 'K' };
    expect(await invoke(target, { id: 'd1' }, options)).toEqual({ id: 'd1' });
    expect(await invoke(target, { id: 'd1' }, options)).toEqual({ id: 'd1' });
    expect(seen).toEqual(['K']);
  });

  test('a streaming handler sees the key too', async () => {
    const seen: (string | null)[] = [];
    const target = action({
      input: t.object({ id: t.string }),
      output: t.object({ id: t.string }),
      stream: t.string,
      policy: allow(),
      idempotent: true,
      async *handle({ input, idempotencyKey }) {
        seen.push(idempotencyKey);
        yield input.id;
        return { id: input.id };
      },
    }).named('streamedDoc');
    await target.as(actor, { id: 'd1' }, { idempotencyKey: 'S-1' });
    expect(seen).toEqual(['S-1']);
  });
});
