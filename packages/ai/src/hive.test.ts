/**
 * The fan-out, and the four things a hand-rolled `Promise.all` over `agent()` gets wrong: the
 * actor, the order, the difference between ran-and-failed and never-ran, and the ceiling.
 *
 * No test here asserts a DURATION. Out-of-order completion is forced with a gate one member opens
 * for another, and the escape that stops a broken pool from hanging the suite is a microtask pump,
 * never a timer — so the ordering fact is decided by the scheduler, not by a clock.
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { action, isAction, resetActions } from '@ultimat3/action';
import { ctxOf, userActor } from '@ultimat3/core';
import { allow, deny } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { providerGateway } from './gateway';
import { hive } from './hive';
import { byPrompt, ctxAs, modelWorker, ticks, worker } from './hive-fixture';
import { FIXTURE_MODEL, useFixtureModels } from './model-fixture';
import { installAiGateway, resetAiRuntime } from './runtime';
import { asProjectableAction, toLlmTool } from './tools';

// The framework registers no model: this suite registers the rows it names (`model-fixture.ts`).
useFixtureModels();

beforeEach(() => {
  resetAiRuntime();
  resetActions();
});

describe('members come back in split order', () => {
  test('a member that settles last is still reported first, under out-of-order completion', async () => {
    const log: string[] = [];
    let open = (): void => {};
    const opened = new Promise<'opened'>((resolve) => {
      open = () => resolve('opened');
    });
    const member = worker(log, Promise.race([opened, ticks(200)]), open);

    const fanOut = hive({
      input: t.object({}),
      member,
      split: () => [{ id: 'slow' }, { id: 'fast' }],
      concurrency: 2,
      onMemberError: 'collect',
      policy: allow(),
    }).named('orderedHive');

    const result = await fanOut({}, { ctx: ctxAs('user-7') });
    // `fast` finished first...
    expect(log).toEqual(['fast', 'slow']);
    // ...and the answer is still in the order `split` produced them, with `index` to prove it.
    expect(result.members.map((one) => (one.status === 'ok' ? one.value.id : one.status))).toEqual([
      'slow',
      'fast',
    ]);
    expect(result.members.map((one) => one.index)).toEqual([0, 1]);
    expect(result.ok).toBe(2);
  });
});

describe('the actor boundary holds on the fan-out path', () => {
  test('every member runs as the request actor, and the split cannot name one', async () => {
    const log: string[] = [];
    const member = worker(log);
    const named = hive({
      input: t.object({}),
      member,
      split: () => [{ id: 'a' }, { id: 'b' }],
      concurrency: 2,
      onMemberError: 'collect',
      policy: allow(),
    }).named('actorHive');

    const result = await named({}, { ctx: ctxAs('user-7') });
    expect(result.members.map((one) => (one.status === 'ok' ? one.value.actor : 'x'))).toEqual([
      'user-7',
      'user-7',
    ]);

    // The split invents an actor, exactly as a model output would. The member's own `input:`
    // refuses the undeclared key (#1281) before any handler runs, and `ctx.actor` was never
    // derivable from it anyway.
    const invalidLog: string[] = [];
    const invented = hive({
      input: t.object({}),
      member: worker(invalidLog),
      split: () =>
        [
          { id: 'a', actor: 'admin' },
          { id: 'b', actor: 'root' },
        ] as unknown as readonly { id: string }[],
      concurrency: 2,
      onMemberError: 'collect',
      policy: allow(),
    }).named('inventedActorHive');
    const refused = await invented({}, { ctx: ctxAs('user-7') });
    expect(refused.members.map((one) => (one.status === 'failed' ? one.code : one.status))).toEqual(
      ['X_INPUT_INVALID', 'X_INPUT_INVALID'],
    );
    expect(invalidLog).toEqual([]);
  });

  test("the hive's own policy still decides, before any member runs", async () => {
    const log: string[] = [];
    const fanOut = hive({
      input: t.object({}),
      member: worker(log),
      split: () => [{ id: 'a' }, { id: 'b' }],
      onMemberError: 'collect',
      policy: deny('no'),
    }).named('deniedHive');

    await expect(fanOut({}, { ctx: ctxAs('user-7') })).rejects.toMatchObject({
      code: 'X_FORBIDDEN',
    });
    expect(log).toEqual([]);
  });
});

describe('ran-and-failed is not never-ran', () => {
  test("onMemberError: 'abort' skips the siblings, and their provider is never called", async () => {
    const { provider, seen } = byPrompt((prompt) => prompt.includes('bad'));
    installAiGateway(providerGateway({ defaultModel: FIXTURE_MODEL, providers: [provider] }));

    const fanOut = hive({
      input: t.object({}),
      member: modelWorker('summariseOne'),
      split: () => [{ topic: 'bad' }, { topic: 'a' }, { topic: 'b' }],
      // Serial on purpose: the point is that the siblings never START, which needs the failure to
      // land before they are dispatched.
      concurrency: 1,
      minMembers: 2,
      onMemberError: 'abort',
      policy: allow(),
    }).named('abortingHive');

    const result = await fanOut({}, { ctx: ctxAs('user-7') });
    expect(result.members.map((one) => one.status)).toEqual(['failed', 'skipped', 'skipped']);
    const first = result.members[0];
    expect(first?.status === 'failed' ? first.code : '').toBe('X_AI_PROVIDER_UNAVAILABLE');
    expect(result.ok).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.skipped).toBe(2);
    // The whole point: two members' worth of tokens were never bought.
    expect(seen).toHaveLength(1);
  });

  test("onMemberError: 'collect' harvests the rest", async () => {
    const { provider, seen } = byPrompt((prompt) => prompt.includes('bad'));
    installAiGateway(providerGateway({ defaultModel: FIXTURE_MODEL, providers: [provider] }));

    const fanOut = hive({
      input: t.object({}),
      member: modelWorker('summariseTwo'),
      split: () => [{ topic: 'bad' }, { topic: 'a' }, { topic: 'b' }],
      concurrency: 1,
      onMemberError: 'collect',
      policy: allow(),
    }).named('collectingHive');

    const result = await fanOut({}, { ctx: ctxAs('user-7') });
    expect(result.members.map((one) => one.status)).toEqual(['failed', 'ok', 'ok']);
    expect(seen).toHaveLength(3);
  });
});

describe('the ceiling holds under concurrency', () => {
  // The property `budget.ts`'s debit-then-check reservation exists for, asserted through the hive,
  // not about the ledger: three members reserve before any of them records, so a ceiling only
  // one fits refuses the other two — no new budget machinery, and none needed.
  test('three members against a ceiling only one fits leaves exactly one ok', async () => {
    const { provider } = byPrompt(() => false, 200);
    installAiGateway(providerGateway({ defaultModel: FIXTURE_MODEL, providers: [provider] }));

    const fanOut = hive({
      input: t.object({}),
      member: modelWorker('summariseThree'),
      split: () => [{ topic: 'a' }, { topic: 'b' }, { topic: 'c' }],
      concurrency: 3,
      // Enough for one member's pre-flight estimate, not for two overlapping ones.
      budget: { tokensPerRun: 4_200 },
      onMemberError: 'collect',
      policy: allow(),
    }).named('cappedHive');

    const result = await fanOut({}, { ctx: ctxAs('user-7') });
    expect(result.ok).toBe(1);
    expect(result.failed).toBe(2);
    expect(result.members.filter((one) => one.status === 'failed').map((one) => one.code)).toEqual([
      'X_AI_BUDGET_EXCEEDED',
      'X_AI_BUDGET_EXCEEDED',
    ]);
    // The run's real spend, from the hive's own derived ledger — not zero, and not three members'.
    expect(result.tokens).toBeGreaterThan(0);
    expect(result.cost.currency).toBe('USD');
  });
});

describe('cancellation reaches the members', () => {
  test("a sibling's abort reaches an in-flight member's own ctx, and not the caller's", async () => {
    const seenAborted: boolean[] = [];
    let open = (): void => {};
    const opened = new Promise<'opened'>((resolve) => {
      open = () => resolve('opened');
    });
    const member = action({
      input: t.object({ id: t.string }),
      output: t.object({ id: t.string }),
      policy: allow(),
      mcp: { expose: true },
      async handle({ input, ctx }) {
        if (input.id === 'boom') {
          open();
          throw new Error('member exploded');
        }
        await Promise.race([opened, ticks(200)]);
        // Two more hops so the sibling's `catch` has run: this is the scheduler seam again.
        await ticks(20);
        seenAborted.push(ctx.signal.aborted);
        return { id: input.id };
      },
    }).named('watchOne');

    const caller = new AbortController();
    const fanOut = hive({
      input: t.object({}),
      member,
      split: () => [{ id: 'boom' }, { id: 'watch' }],
      concurrency: 2,
      onMemberError: 'abort',
      policy: allow(),
    }).named('linkedHive');

    const ctx = ctxOf({ actor: userActor({ id: 'user-7' }), signal: caller.signal });
    const result = await fanOut({}, { ctx });
    // The member saw ITS OWN aborted signal — a hive that ran members on the parent context
    // could not have told it anything.
    expect(seenAborted).toEqual([true]);
    // ...and the caller's signal is untouched: `onMemberError: 'abort'` is the hive stopping,
    // not the request being cancelled, so the partial harvest is still returned.
    expect(caller.signal.aborted).toBe(false);
    expect(result.members.map((one) => one.status)).toEqual(['failed', 'ok']);
  });

  test('an aborted caller unwinds the whole hive with X_ABORTED, never a partial answer', async () => {
    const log: string[] = [];
    const caller = new AbortController();
    const member = action({
      input: t.object({ id: t.string }),
      output: t.object({ id: t.string }),
      policy: allow(),
      mcp: { expose: true },
      handle({ input }) {
        log.push(input.id);
        caller.abort();
        return { id: input.id };
      },
    }).named('abortingOne');

    const fanOut = hive({
      input: t.object({}),
      member,
      split: () => [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      concurrency: 1,
      minMembers: 2,
      onMemberError: 'collect',
      policy: allow(),
    }).named('cancelledHive');

    const ctx = ctxOf({ actor: userActor({ id: 'user-7' }), signal: caller.signal });
    await expect(fanOut({}, { ctx })).rejects.toMatchObject({ code: 'X_ABORTED' });
    // Two members' work never bought, and no partial result handed back to nobody.
    expect(log).toEqual(['a']);
  });
});

describe('a hive that runs nothing says so', () => {
  test('an empty split is X_HIVE_EMPTY, never a successful run of zero members', async () => {
    const fanOut = hive({
      input: t.object({}),
      member: worker([]),
      split: () => [],
      onMemberError: 'collect',
      policy: allow(),
    }).named('emptyHive');

    await expect(fanOut({}, { ctx: ctxAs('user-7') })).rejects.toMatchObject({
      code: 'X_HIVE_EMPTY',
    });
  });
});

describe('a below-floor split is not fanned out, and loses nothing', () => {
  test('every input still runs when the split is under minMembers', async () => {
    const log: string[] = [];
    const fanOut = hive({
      input: t.object({}),
      member: worker(log),
      split: () => [{ id: 'only' }],
      minMembers: 4,
      concurrency: 8,
      onMemberError: 'collect',
      policy: allow(),
    }).named('floorHive');

    const result = await fanOut({}, { ctx: ctxAs('user-7') });
    expect(log).toEqual(['only']);
    expect(result.ok).toBe(1);
    expect(result.members).toHaveLength(1);
  });
});

describe('hive() is an action factory, not a ninth primitive', () => {
  test('it returns a real action and projects the member output through its own schema', () => {
    const fanOut = hive({
      input: t.object({}),
      member: worker([]),
      split: () => [{ id: 'a' }],
      onMemberError: 'collect',
      policy: allow(),
      mcp: { expose: true, description: 'Work on everything' },
    }).named('projectingHive');

    expect(isAction(fanOut)).toBe(true);
    expect(fanOut.describe().kind).toBe('action');
    // The model-tool projection (`@ultimat3/mcp`'s `toolFrom` is the MCP one, a tier away).
    expect(toLlmTool(asProjectableAction(fanOut)).name).toBe('projectingHive');
    expect(fanOut.job().name).toBe('action:projectingHive');
    // The member's own `output` rides inside the `ok` arm — a hive publishes what it harvested,
    // not an opaque object.
    const schema = JSON.stringify(fanOut.describe().output);
    expect(schema).toContain('members');
    expect(schema).toContain('skipped');
    expect(schema).toContain('actor');
  });
});

/**
 * The fan-out's two bounds, and `concurrency` is the one this whole sweep's ratchet cites as its
 * measured example: `Math.max(1, Math.min(NaN, inputs.length))` is `NaN`, `Array.from({ length:
 * NaN }, worker)` is an EMPTY worker list, so no member ran, `members` came back as an array of
 * holes, and the hive reported `0 ok / 0 failed / 0 skipped` — a clean run over inputs nothing
 * touched, which is the one outcome the three arms exist to make impossible.
 */
