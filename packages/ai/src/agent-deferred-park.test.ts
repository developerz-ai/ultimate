/**
 * A run parks only on a handle its own resume takes back. The failure first: the park was decided
 * from the calls and the handle screened at `.continue()`, so a handle too heavy, or one with a
 * refused call in it, was stored, a person was asked, and their answer had nowhere to go.
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { installLogSink } from '@ultimat3/core';
import type { Money } from '@ultimat3/money';
import type { AgentCheckpoint } from './agent-continue';
import { MAX_TRANSCRIPT_CHARS, transcriptOf } from './agent-continue';
import { ANSWER, BETTER, ctx, INPUT, model, READ, resetRan } from './agent-continue-fixture';
import type { AgentBudget } from './agent-def';
import { ASK, declare, park, stored } from './agent-deferred-fixture';
import { asyncRefusal } from './bounds-fixture';
import { useFixtureModels } from './model-fixture';
import { configureAi } from './runtime';

useFixtureModels();
beforeEach(resetRan);

const yes = (toolUseId: string) => ({ toolUseId, content: 'Yes.' });

describe('a call to a tool nobody offered', () => {
  const GONE = { call: 'dropTable', input: { table: 'orders' } };

  test('beside a question: the run parks, and the answer is taken', async () => {
    const { seen } = model({ calls: [ASK, GONE] }, ANSWER);
    const writer = declare();
    const { transcript, pending } = await park(writer);
    expect(pending.map((call) => call.name)).toEqual(['askOwner']);
    const done = await writer.continue(
      INPUT,
      { transcript: stored(transcript), toolResults: [yes('call-1-1')] },
      { ctx: ctx() },
    );
    expect(done.output).toEqual({ title: 'Tides' });
    // The refusal the model was owed is still what that call is answered with.
    expect(JSON.stringify(seen[1]?.messages.at(-1))).toContain('dropTable');
  });

  test('earlier in a finished run: that run still continues', async () => {
    model(GONE, ANSWER, BETTER);
    const writer = declare();
    const { transcript } = await writer.run(INPUT, { ctx: ctx() });
    const resume = { transcript: stored(transcript), user: 'Better.' };
    const next = await writer.continue(INPUT, resume, { ctx: ctx() });
    expect(next.output).toEqual({ title: 'Tides, revised' });
  });
});

test('a resume with no user text sends none, whatever a redactor makes of an empty string', async () => {
  const { seen } = model(ASK, ANSWER);
  configureAi({ redact: (text) => (text === '' ? '[redacted]' : text) });
  const writer = declare();
  const { transcript } = await park(writer);
  await writer.continue(INPUT, { transcript, toolResults: [yes('call-1')] }, { ctx: ctx() });
  expect(seen[1]?.messages.at(-1)?.content).toEqual([
    { type: 'tool_result', tool_use_id: 'call-1', content: 'Yes.' },
  ]);
});

// JSON has no -0 and no infinity, so the handle an app stored was not the one that was signed.
test.each([-0, Number.POSITIVE_INFINITY])(
  'a tool argument JSON writes otherwise (%p) does not break the signature',
  async (at) => {
    model({ call: 'readDoc', input: { id: 'kb-1', at } }, ASK, ANSWER);
    const writer = declare();
    const { transcript } = await park(writer);
    expect(stored(transcript)).toEqual(transcript);
    const resume = { transcript: stored(transcript), toolResults: [yes('call-2')] };
    const done = await writer.continue(INPUT, resume, { ctx: ctx() });
    expect(done.output).toEqual({ title: 'Tides' });
  },
);

describe('a handle heavier than a resume takes', () => {
  const HEAVY = { topic: 'x'.repeat(MAX_TRANSCRIPT_CHARS) };

  test('is not parked on: the call reads as unanswered, and the log says why', async () => {
    const { seen } = model({ calls: [READ, ASK] }, ANSWER);
    const events: AgentCheckpoint[] = [];
    const writer = declare({ compact: 'off', onCheckpoint: (event) => void events.push(event) });
    const lines: string[] = [];
    const release = installLogSink((line) => lines.push(line));
    let output: unknown;
    try {
      ({ output } = await writer.run(HEAVY, { ctx: ctx() }));
    } finally {
      release();
    }
    expect(output).toEqual({ title: 'Tides' });
    expect(events.map((event) => event.pending)).toEqual([undefined]);
    expect(JSON.stringify(seen[1]?.messages.at(-1))).toContain('Not answered: ');
    const said = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(said.filter((line) => line['msg'] === 'ai.agent.not_parked')).toEqual([
      expect.objectContaining({
        level: 'warn',
        reason: expect.stringContaining('over the 2000000 a handle may weigh'),
      }),
    ]);
    expect(lines.join('')).not.toContain('xxxx');
  });

  test('one that fits parks, and the checkpoint carries the very same handle', async () => {
    model(ASK);
    const events: AgentCheckpoint[] = [];
    const writer = declare({ compact: 'off', onCheckpoint: (event) => void events.push(event) });
    const { transcript } = await park(writer);
    expect(events.map((event) => event.transcript)).toEqual([transcript]);
  });
});

// Each scripted turn is 1,200 tokens and one cent, and the next one's worst case is under a cent.
describe('a run whose next turn its own budget refuses', () => {
  const usd = (minor: number): Money => ({ minor, currency: 'USD' });
  const SPENT: readonly (readonly [string, AgentBudget])[] = [
    ['costPerRun', { costPerRun: usd(1) }],
    ['tokensPerRun, used up', { tokensPerRun: 1_200 }],
    ['tokensPerRun, short of one turn', { tokensPerRun: 1_250 }],
  ];

  test.each(SPENT)('does not park: %s', async (_, budget) => {
    const { seen } = model({ calls: [READ, ASK] }, ANSWER);
    const lines: string[] = [];
    const release = installLogSink((line) => lines.push(line));
    const error = await asyncRefusal(() =>
      declare({ maxTokens: 100, budget }).run(INPUT, { ctx: ctx() }),
    ).finally(release);
    // What the answer would have met, said before a person is asked for it.
    expect(error.code).toBe('X_AI_BUDGET_EXCEEDED');
    expect(seen).toHaveLength(1);
    // The handle holds the turn, the call that ran included, and waits on nothing.
    expect(transcriptOf(error)?.pending ?? []).toEqual([]);
    expect(JSON.stringify(transcriptOf(error)?.messages.at(-1))).toContain('page 1');
    expect(lines.join('')).toContain('ai.agent.not_parked');
  });

  test.each([
    ['costPerRun', { costPerRun: usd(3) }],
    ['tokensPerRun', { tokensPerRun: 3_000 }],
  ])('parks where it admits one, and the answer is read: %s', async (_, budget) => {
    model(ASK, ANSWER);
    const writer = declare({ maxTokens: 100, budget });
    const { transcript } = await park(writer);
    const resume = { transcript: stored(transcript), toolResults: [yes('call-1')] };
    const { output } = await writer.continue(INPUT, resume, { ctx: ctx() });
    expect(output).toEqual({ title: 'Tides' });
  });
});
