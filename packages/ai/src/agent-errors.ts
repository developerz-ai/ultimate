// The X_AGENT_* codes an UNATTENDED run needs, and the one a continuation's handle is refused by, apart from ./errors only because one file has
// one job and that catalogue is at its ceiling — the split `hive-errors.ts` made. The codes, their
// titles and the single `registerErrorCodes` call stay in ./error-codes.

import { UltimateError } from '@ultimat3/core';
import type { LlmToolCall } from './tools';

/**
 * The loop asked for the same tool calls and read the same results, turn after turn.
 *
 * Call AND result, never the call alone: polling one tool with one argument is legitimate while
 * what comes back keeps changing, and it stops being progress the moment it does not. A turn that
 * repeats both can only be followed by a turn that repeats both, so every further turn buys the
 * same non-answer over a transcript that is one turn longer.
 */
export class AgentToolLoopError extends UltimateError {
  constructor(input: {
    agent: string;
    /** Laps of the cycle. */
    repeats: number;
    /** Turns in one lap: 1 is the same turn over and over, 2 is A,B,A,B. */
    cycle: number;
    tools: readonly string[];
  }) {
    super({
      code: 'X_AGENT_TOOL_LOOP',
      cause:
        input.cycle === 1
          ? `agent "${input.agent}" made the same tool calls (${input.tools.join(', ')}) and read the same results ${input.repeats} turns in a row`
          : `agent "${input.agent}" went round the same ${input.cycle} tool turns (${input.tools.join(', ')}), reading the same results, ${input.repeats} times in a row`,
      fix: 'maxRepeatedToolCalls: 5   # on the agent, ONLY for a tool that is polled and answers identically while it waits — otherwise tell the template what to do when a tool result does not change, then bump its version',
      meta: { agent: input.agent, repeats: input.repeats, cycle: input.cycle, tools: input.tools },
    });
  }
}

/**
 * The run was still going when its declared `deadlineMs` elapsed. Distinct from `X_ABORTED` — the
 * caller did not leave, the declaration ran out — and from `X_AGENT_MAX_TURNS`, because the fix is
 * about wall clock: a slow tool or a slow model, not a loop with no exit.
 */
export class AgentDeadlineError extends UltimateError {
  constructor(input: { agent: string; deadlineMs: number }) {
    super({
      code: 'X_AGENT_DEADLINE',
      cause: `agent "${input.agent}" was still running after its ${input.deadlineMs}ms deadline; whatever was in flight (setup, a model call or a tool) was signalled to stop, and no further turn or tool was started`,
      fix: 'deadlineMs: 300_000   # on the agent, only once a trace shows the run converging — otherwise lower maxTurns, or shorten the slow tool the agent.turn span events name',
      meta: { agent: input.agent, deadlineMs: input.deadlineMs },
    });
  }
}

/**
 * A transcript handle handed to `.continue()` did not pass its screen. The handle is data an app
 * stored and read back, so it is refused BEFORE anything is loaded, reserved or sent: a transcript
 * with a tool call nothing answers is a 400 from every provider, and one from another agent or
 * another format would resume a conversation this declaration never had.
 */
export class AgentTranscriptInvalidError extends UltimateError {
  constructor(input: { agent: string; reason: string; fix?: string }) {
    super({
      code: 'X_AGENT_TRANSCRIPT_INVALID',
      cause: `agent "${input.agent}" cannot continue from the transcript it was given: ${input.reason}`,
      fix:
        input.fix ??
        'agent.run(input, { ctx })   # start a new run and store ITS transcript — pass back exactly the value .run() or .continue() returned, from the same agent and prompt version',
      meta: { agent: input.agent },
    });
  }
}

/**
 * One run's `offerTools()` named a tool the declaration does not list. Refused rather than
 * dropped, for the reason `X_AGENT_TOOL_UNEXPOSED` is: a name that reads as offered and silently is
 * not is the worst of both — and a per-run choice can only NARROW the declared catalogue, never
 * add to it, so the declaration stays the agent's whole blast radius.
 */
export class AgentToolUndeclaredError extends UltimateError {
  constructor(input: { agent: string; tools: readonly string[]; declared: readonly string[] }) {
    super({
      code: 'X_AGENT_TOOL_UNDECLARED',
      cause: `agent "${input.agent}" was offered tools its declaration does not list: ${input.tools.join(', ')} (declared: ${input.declared.join(', ') || 'none'})`,
      fix: "offerTools: () => ['<a name from the cause's declared list>']   # on the agent — or add the tool to its tools: first if this run really needs it",
      meta: { agent: input.agent, tools: input.tools },
    });
  }
}

/**
 * The next request would not fit the model's context window, and compaction could not make it
 * fit. Refused BEFORE the request is sent: a provider answers an over-long request with a 400 (or
 * a turn cut off at `model_context_window_exceeded`) after the whole transcript was paid for, and
 * a transcript cut to fit is a model reasoning over a run it can no longer see.
 */
export class AgentContextExhaustedError extends UltimateError {
  constructor(input: {
    agent: string;
    model: string;
    /** The next request's estimated prompt tokens. */
    estimate: number;
    /** The model's `contextWindow` less `maxTokens`. */
    limit: number;
    /** Why compaction did not bring it under. */
    reason: string;
    /**
     * What the provider said when it refused the request as over the window
     * (`X_AI_CONTEXT_OVERFLOW`): the run was SENT, and the refusal is the measurement.
     */
    refused?: string;
  }) {
    const size =
      input.refused === undefined
        ? `next request is estimated at ${input.estimate} prompt tokens, over the ${input.limit} model "${input.model}" has room for (contextWindow less maxTokens)`
        : `request was refused by the provider as over model "${input.model}"'s context window (${input.refused}); ${input.limit} tokens is its room (contextWindow less maxTokens)`;
    super({
      code: 'X_AGENT_CONTEXT_EXHAUSTED',
      cause: `agent "${input.agent}"'s ${size}, and compaction could not bring it under: ${input.reason}`,
      fix: 'compact: { at: 0.6, keepTurns: 2 }   # on the agent — compact earlier and keep fewer turns verbatim; or lower maxToolResultChars, or run on a model whose registerModel row has a larger contextWindow',
      meta: {
        agent: input.agent,
        model: input.model,
        estimate: input.estimate,
        limit: input.limit,
        reason: input.reason,
        ...(input.refused === undefined ? {} : { refused: input.refused }),
      },
    });
  }
}

/**
 * The run ended because the model called a deferred tool (`inProcessTool({ defer: true })`), whose
 * answer comes from outside it. Thrown because every way of calling an agent — a plain call, its
 * route, a job, another agent's tool — is owed an `output` and there is none yet; `.run()` and
 * `.continue()` put the signed handle on it, and `parkedOf(error)` reads both halves back.
 */
export class AgentParkedError extends UltimateError {
  constructor(input: { agent: string; pending: readonly LlmToolCall[]; kept: boolean }) {
    const waiting = input.pending.map((call) => call.name).join(', ');
    super({
      code: 'X_AGENT_PARKED',
      cause: `agent "${input.agent}" stopped to wait for ${input.pending.length === 1 ? 'the answer' : `${input.pending.length} answers`} of a deferred tool (${waiting})`,
      fix: input.kept
        ? 'const parked = parkedOf(error)   # store parked.transcript and parked.pending; when the answer is known: agent.continue(input, { transcript, toolResults: [{ toolUseId, content }] })'
        : 'agent.run(input, { ctx })   # instead of agent(input): .run() leaves the handle parkedOf(error) reads; for a job or a route that cannot, store it from onCheckpoint',
      meta: { agent: input.agent, [PENDING_META]: input.pending },
    });
  }
}

/** The `meta` key `X_AGENT_PARKED` lists the calls it waits on under. */
export const PENDING_META = 'pending';
