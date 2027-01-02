// The harness the `agent-deferred*.test.ts` suites share: one agent with a tool that runs and one
// that is answered later, and the two reads a test makes of a park. Not shipped.

import { expect } from 'bun:test';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { agent } from './agent';
import type { AgentCheckpoint, AgentTranscript } from './agent-continue';
import { ctx, INPUT, Input, Output, readDoc } from './agent-continue-fixture';
import type { AgentBudget } from './agent-def';
import type { AgentParked } from './agent-deferred';
import { parkedOf } from './agent-deferred';
import { inProcessTool } from './in-process-tool';
import { definePrompt } from './prompt';
import type { ProjectableAction } from './tools';

export const askOwner = inProcessTool({
  name: 'askOwner',
  description: 'Ask the owner a question and wait for the answer.',
  input: t.object({ question: t.string }),
  defer: true,
});

export const ASK = { call: 'askOwner', input: { question: 'Publish it?' } };

let seq = 0;
export function declare(
  extra: {
    maxTurns?: number;
    maxToolResultChars?: number;
    compact?: 'off';
    maxTokens?: number;
    budget?: AgentBudget;
    tools?: readonly ProjectableAction[];
    onCheckpoint?: (event: AgentCheckpoint) => void;
  } = {},
) {
  seq += 1;
  return agent({
    input: Input,
    output: Output,
    prompt: definePrompt<{ topic: string }>({
      id: `deferred-${seq}`,
      version: '1.0.0',
      system: 'RULES: ask before publishing.',
      template: 'Write about {{topic}}.',
    }),
    vars: ({ input }) => ({ topic: input.topic }),
    tools: [readDoc, askOwner],
    policy: allow(),
    ...extra,
  }).named(`deferred${seq}`);
}

export type Writer = ReturnType<typeof declare>;

/** What an app does with a handle: JSON into a column, JSON out of it. */
export const stored = (transcript: AgentTranscript): AgentTranscript =>
  JSON.parse(JSON.stringify(transcript)) as AgentTranscript;

/** Run to the park, and what the `catch` around the run stores. */
export async function park(writer: Writer): Promise<AgentParked> {
  const error: unknown = await writer.run(INPUT, { ctx: ctx() }).then(
    () => expect.unreachable('the run answered instead of parking'),
    (thrown: unknown) => thrown,
  );
  return parkedOf(error) ?? expect.unreachable(`not a park: ${String(error)}`);
}
