/**
 * `onCheckpoint`: a signed handle between turns, so a run whose worker died resumes with
 * `.continue()` instead of re-buying every turn and re-running every tool. The resume is the
 * existing call; what this proves is that the handle exists mid-run and continues like any other.
 */

import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { stringField, UltimateError } from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { agent } from './agent';
import {
  ANSWER as COMPACT_ANSWER,
  READ as COMPACT_READ,
  ctx as compactCtx,
  compactedHead,
  declare as declareCompacting,
  scripted,
} from './agent-compact-fixture';
import type { AgentCheckpoint } from './agent-continue';
import * as continuation from './agent-continue';
import {
  ANSWER,
  ctx,
  INPUT,
  Input,
  model,
  Output,
  READ,
  ran,
  readDoc,
  resetRan,
  USAGE,
} from './agent-continue-fixture';
import { useFixtureModels } from './model-fixture';
import { definePrompt } from './prompt';
import type { AiMessage } from './provider';
import { configureAi } from './runtime';

useFixtureModels();
beforeEach(resetRan);

let seq = 0;
function declare(
  onCheckpoint:
    | ((
        event: AgentCheckpoint,
        args: { readonly input: { topic: string } },
      ) => void | Promise<void>)
    | undefined,
  maxTurns = 8,
) {
  seq += 1;
  return agent({
    input: Input,
    output: Output,
    prompt: definePrompt<{ topic: string }>({
      id: `checkpointed-${seq}`,
      version: '1.0.0',
      template: 'Write about {{topic}}.',
    }),
    vars: ({ input }) => ({ topic: input.topic }),
    tools: [readDoc],
    policy: allow(),
    maxTurns,
    ...(onCheckpoint === undefined ? {} : { onCheckpoint }),
  }).named(`checkpointed${seq}`);
}

/** The worker dying: nothing the loop can catch, after the app stored what it was handed. */
class WorkerDied extends UltimateError {
  constructor() {
    super({ code: 'X_TEST_WORKER_DIED', cause: 'the test killed the worker', fix: 'bun test' });
  }
}

const failed = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => expect.unreachable('the run answered'),
    (error: unknown) => error,
  );

describe('a run survives its worker', () => {
  test('resumes from the second checkpoint: earlier tools run once, the turns and bill carry on', async () => {
    const first = model(READ, READ, READ, ANSWER);
    const stored: AgentCheckpoint[] = [];
    const reviewer = declare((event) => {
      stored.push(event);
      if (event.turn === 2) throw new WorkerDied();
    });
    expect(stringField(await failed(reviewer(INPUT, { ctx: ctx() })), 'code')).toBe(
      'X_TEST_WORKER_DIED',
    );
    expect(stored.map((event) => event.turn)).toEqual([1, 2]);
    expect(first.seen.length).toBe(2);
    expect(ran).toBe(2);
    const handle = stored[1] ?? expect.unreachable('no second checkpoint');
    expect(handle.transcript.turns).toBe(2);
    expect(handle.run.usage.outputTokens).toBe(2 * USAGE.outputTokens);

    // The retry, on the same declaration: the remaining turns only — one more read, the answer.
    const second = model(READ, ANSWER);
    const resumed = await reviewer.continue(
      INPUT,
      { transcript: handle.transcript, user: 'Carry on from where you stopped.' },
      { ctx: ctx() },
    );
    expect(resumed.output).toEqual({ title: 'Tides' });
    expect(second.seen.length).toBe(2);
    expect(ran).toBe(3);
    expect(resumed.turns).toBe(4);
    expect(resumed.usage.usage.outputTokens).toBe(4 * USAGE.outputTokens);
    // The resumed run checkpoints on from where it was.
    expect(stored.map((event) => event.turn)).toEqual([1, 2, 3]);
  });

  test('maxTurns counts across the checkpoint and the resume', async () => {
    model(READ, READ);
    const stored: AgentCheckpoint[] = [];
    const reviewer = declare((event) => {
      stored.push(event);
      if (event.turn === 2) throw new WorkerDied();
    }, 3);
    await failed(reviewer(INPUT, { ctx: ctx() }));
    model(READ, ANSWER);
    const transcript = (stored[1] ?? expect.unreachable('no checkpoint')).transcript;
    const error = await failed(
      reviewer.continue(INPUT, { transcript, user: 'go on' }, { ctx: ctx() }),
    );
    expect(stringField(error, 'code')).toBe('X_AGENT_MAX_TURNS');
  });
});

describe('the hook', () => {
  test('a throw fails the run before the next turn is bought', async () => {
    const script = model(READ, ANSWER);
    const error = await failed(
      declare(() => {
        throw new WorkerDied();
      })(INPUT, { ctx: ctx() }),
    );
    expect(stringField(error, 'code')).toBe('X_TEST_WORKER_DIED');
    expect(script.seen.length).toBe(1);
  });

  test("a throwing onCheckpoint leaves a handle holding the turn's tool results", async () => {
    model(READ);
    const reviewer = declare(() => {
      throw new WorkerDied();
    });
    const error = await failed(reviewer.run(INPUT, { ctx: ctx() }));
    expect(ran).toBe(1);
    const handle = continuation.transcriptOf(error) ?? expect.unreachable('no handle');
    // The request, the model's tool_use, and the result the tool already produced.
    expect(handle.messages.length).toBe(3);
    expect(JSON.stringify(handle.messages.at(-1))).toContain('page 1');

    const second = model(ANSWER);
    const resumed = await reviewer.continue(
      INPUT,
      { transcript: handle, user: 'go on' },
      { ctx: ctx() },
    );
    expect(resumed.output).toEqual({ title: 'Tides' });
    // The tool is not run a second time: the continuation was sent its result.
    expect(ran).toBe(1);
    expect(JSON.stringify(second.seen[0]?.messages)).toContain('page 1');
  });

  test('is not called after the answer, and without it nothing is sealed', async () => {
    const seal = spyOn(continuation, 'sealTranscript');
    try {
      model(READ, ANSWER);
      await declare(undefined)(INPUT, { ctx: ctx() });
      expect(seal).not.toHaveBeenCalled();

      model(READ, ANSWER);
      const turns: number[] = [];
      await declare((event) => void turns.push(event.turn))(INPUT, { ctx: ctx() });
      expect(turns).toEqual([1]);
      expect(seal).toHaveBeenCalledTimes(1);
    } finally {
      seal.mockRestore();
    }
  });

  test("is handed the run's own input, so the app knows which row the handle belongs to", async () => {
    model(READ, ANSWER);
    const topics: string[] = [];
    await declare((_event, { input }) => void topics.push(input.topic))(INPUT, { ctx: ctx() });
    expect(topics).toEqual([INPUT.topic]);
  });

  test('an edited checkpoint is refused by the same screen as any handle', async () => {
    model(READ, ANSWER);
    const stored: AgentCheckpoint[] = [];
    const reviewer = declare((event) => void stored.push(event));
    await reviewer(INPUT, { ctx: ctx() });
    const handle = (stored[0] ?? expect.unreachable('no checkpoint')).transcript;
    const error = await failed(
      reviewer.continue(
        INPUT,
        { transcript: { ...handle, turns: 0 }, user: 'go on' },
        { ctx: ctx() },
      ),
    );
    expect(stringField(error, 'code')).toBe('X_AGENT_TRANSCRIPT_INVALID');
  });

  test('a repair turn checkpoints, and its handle carries the correction', async () => {
    model({ answer: { title: 7 } }, ANSWER);
    const stored: AgentCheckpoint[] = [];
    expect(await declare((event) => void stored.push(event))(INPUT, { ctx: ctx() })).toEqual({
      title: 'Tides',
    });
    const handle = (stored[0] ?? expect.unreachable('no checkpoint')).transcript;
    expect(stored.map((event) => event.turn)).toEqual([1]);
    expect(JSON.stringify(handle.messages.at(-1))).toContain('title');
  });
});

describe('`appended`: what one turn added, for an app that shows the run live', () => {
  test('the tool turns and the correction, in order, are the whole transcript after the prompt', async () => {
    model(READ, { calls: [READ, READ] }, { answer: { title: 7 } }, ANSWER);
    const events: AgentCheckpoint[] = [];
    const run = await declare((event) => void events.push(event)).run(INPUT, { ctx: ctx() });
    expect(events.map((event) => event.appended?.map((message) => message.role))).toEqual([
      ['assistant', 'user'],
      ['assistant', 'user'],
      ['assistant', 'user'],
    ]);
    // Exactly what the next request sends, so nothing an app shows differs from what the model read.
    expect(events.flatMap((event) => event.appended ?? [])).toEqual(
      run.transcript.messages.slice(1, -1) as AiMessage[],
    );
    expect(events[1]?.appended?.[1]?.content).toHaveLength(2);
    expect(events.every((event) => event.pending === undefined)).toBe(true);
  });

  test('redacted, as the model is sent it', async () => {
    model(READ, ANSWER);
    configureAi({ redact: (text) => text.replaceAll('page 1', '[page]') });
    const events: AgentCheckpoint[] = [];
    await declare((event) => void events.push(event))(INPUT, { ctx: ctx() });
    expect(JSON.stringify(events[0]?.appended)).toContain('[page]');
    expect(JSON.stringify(events[0]?.appended)).not.toContain('page 1');
  });

  // An app strips what its screen must not show, in place: the event is a copy, so the next request
  // and the signed handle still say what the model said.
  test('what the hook does to it reaches neither the next request nor the handle', async () => {
    const { seen } = model(READ, ANSWER);
    const handles: string[] = [];
    await declare(({ appended = [], transcript }) => {
      const [asked] = appended;
      const block = typeof asked?.content === 'string' ? undefined : asked?.content[0];
      if (block?.type !== 'tool_use') return expect.unreachable('no call in the turn');
      Reflect.deleteProperty(block.input, 'id');
      (appended as AiMessage[]).length = 0;
      handles.push(JSON.stringify(transcript.messages));
    })(INPUT, { ctx: ctx() });
    expect(JSON.stringify(seen[1]?.messages[1])).toContain('"input":{"id":"kb-1"}');
    expect(handles[0]).toContain('"input":{"id":"kb-1"}');
  });
});

// What a provider of the app's own hands back is not always JSON. The handle and the next request are,
// so the event is too: a copy that could not be made failed the run after its tool had acted.
test('a tool argument JSON leaves out fails nothing: the event says what the next request sends', async () => {
  const { seen } = model({ call: 'readDoc', input: { id: 'kb-1', onDone: () => 'x' } }, ANSWER);
  const events: AgentCheckpoint[] = [];
  await declare((event) => void events.push(event))(INPUT, { ctx: ctx() });
  const sent = JSON.parse(JSON.stringify(seen[1]?.messages.slice(1))) as AiMessage[];
  expect(events[0]?.appended).toEqual(sent);
  expect(ran).toBe(1);
});

describe('after a compaction', () => {
  test('the next checkpoint holds the compacted messages and the signed count', async () => {
    scripted([...Array.from({ length: 7 }, () => COMPACT_READ), COMPACT_ANSWER]);
    const stored: AgentCheckpoint[] = [];
    await declareCompacting({
      compact: { keepTurns: 2 },
      onCheckpoint: (event) => void stored.push(event),
    })(INPUT, { ctx: compactCtx() });
    // The turn's own messages, not the summary that replaced the older ones.
    expect(stored.every((event) => event.appended?.length === 2)).toBe(true);
    const after = stored.find((event) => event.transcript.compacted === 1);
    expect(compactedHead(after?.transcript.messages[0])).toBe(true);
    // Before it, every handle was the whole transcript, uncounted.
    expect(stored[0]?.transcript.compacted).toBeUndefined();
  });
});
