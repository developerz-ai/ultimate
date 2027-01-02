/**
 * One model turn's tool calls, run as a BOUNDED fan-out: at most `concurrency` in flight, results in
 * the order the model emitted the calls. The bound is what stands between an injected or confused
 * model asking for N calls and N concurrent invocations — and N pool checkouts — in one process.
 */

import type { Actor, Ctx } from '@ultimat3/core';
import { throwIfAborted } from '@ultimat3/core';
import { waitingOn } from './agent-deferred';
import type { RunDeadline } from './agent-guards';
import type { EmitChunk } from './agent-stream';
import { assistantTurn, settledResults, toolResultTurn } from './agent-transcript';
import { isDeferredResult } from './deferred-tool';
import type { AiMessage, GenerateResult } from './provider';
import type { LlmToolCall, LlmToolResult, ProjectableAction } from './tools';
import { runLlmToolCall } from './tools';

/**
 * Calls of one turn in flight at once, unless the agent declares `maxToolConcurrency`. Eight keeps
 * the speed-up of a turn that asked for a handful (serial cost 5x wall clock for five) while a turn
 * that asked for fifty cannot drain a database pool sized for the whole process.
 */
export const DEFAULT_TOOL_CONCURRENCY = 8;

export interface ToolBatchOptions {
  readonly concurrency: number;
  readonly discloseErrors?: boolean;
  /** Asked before EACH call starts — the run's abort and deadline checks: a throw starts nothing more. */
  readonly beforeCall?: () => void;
  /** Written as the batch runs, so a caller whose batch THREW can still read how far it got. */
  readonly progress?: ToolBatchProgress;
}

/** One batch, by call index: which calls started, and the result of each that completed. */
export interface ToolBatchProgress {
  readonly started: boolean[];
  readonly results: (LlmToolResult | undefined)[];
}

/**
 * Runs `calls` with at most `concurrency` in flight. Order is by INDEX, not by completion: each
 * worker writes its result into the call's own slot, so a fast tool answering first cannot be paired
 * with a slow tool's call. A worker takes its next call only after `beforeCall` passed, so a run that
 * was aborted or ran out of time mid-batch starts nothing new.
 */
export async function runToolBatch(
  tools: readonly ProjectableAction[],
  calls: readonly LlmToolCall[],
  actor: Actor,
  options: ToolBatchOptions,
): Promise<readonly LlmToolResult[]> {
  const results: LlmToolResult[] = new Array<LlmToolResult>(calls.length);
  const disclosure =
    options.discloseErrors === undefined ? {} : { discloseErrors: options.discloseErrors };
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < calls.length) {
      const index = next;
      next += 1;
      const call = calls[index];
      if (call === undefined) continue;
      options.beforeCall?.();
      if (options.progress !== undefined) options.progress.started[index] = true;
      const done = await runLlmToolCall(tools, call, actor, disclosure);
      results[index] = done;
      if (options.progress !== undefined) options.progress.results[index] = done;
    }
  };
  const width = Math.max(1, Math.min(options.concurrency, calls.length));
  await Promise.all(Array.from({ length: width }, worker));
  return results;
}

/** What one run's tool turns share — fixed before the first turn. */
export interface ToolRun {
  readonly tools: readonly ProjectableAction[];
  readonly ctx: Ctx;
  /** Read ONCE from `ctx`, never from the model: the only identity any tool runs as. */
  readonly actor: Actor;
  readonly deadline: RunDeadline;
  readonly emit: EmitChunk;
  readonly concurrency: number;
  readonly discloseErrors: boolean;
  readonly maxTurns: number;
  readonly chars: number;
  readonly redact: (text: string) => string;
  /** Whether the run's own resume would take back what it parks on, and go on (`mayPark`). */
  readonly parks: (
    turn: number,
    open: readonly AiMessage[],
    ids: readonly string[],
  ) => Promise<boolean>;
  readonly repeated: (calls: readonly LlmToolCall[], results: readonly LlmToolResult[]) => void;
  /**
   * Handed the transcript of a tool turn that THREW after a tool started — the abort, the deadline,
   * `X_AGENT_TOOL_LOOP` — so the failed run's handle holds every result that completed. Without
   * it a continuation resumes from before the turn and runs the same tools (a charge) again.
   */
  readonly interrupted?: (messages: readonly AiMessage[]) => void;
}

/** One tool turn, landed: the transcript it leaves, and the deferred calls it is still owed. */
export interface LandedTurn {
  /** What the next turn sends — or, with `pending`, what the run parks on: those calls stay open. */
  readonly messages: readonly AiMessage[];
  readonly pending: readonly LlmToolCall[];
}

/**
 * One turn that asked for tools: run them, stream what happened, refuse a repeating loop, and
 * answer with the transcript the next turn sends. `answers` are the same turn's `respond` calls.
 */
export async function toolTurn(
  run: ToolRun,
  turn: number,
  result: GenerateResult,
  requested: readonly LlmToolCall[],
  answers: readonly LlmToolCall[],
  messages: readonly AiMessage[],
): Promise<LandedTurn> {
  const { deadline, emit } = run;
  const stop = (): void => {
    throwIfAborted(run.ctx);
    deadline.check();
  };
  stop();
  for (const call of requested) emit({ type: 'tool_call', turn, id: call.id, name: call.name });
  const progress: ToolBatchProgress = { started: [], results: [] };
  // Redacted once, whichever transcript below a result lands in: an app's redactor may number what it
  // hides, and the number of a second pass would be one no message holds.
  const redacted = new Map<LlmToolResult, LlmToolResult>();
  const shown = (done: LlmToolResult): LlmToolResult => {
    const once = redacted.get(done) ?? { ...done, content: run.redact(done.content) };
    redacted.set(done, once);
    return once;
  };
  const transcript = (results: readonly LlmToolResult[]): readonly AiMessage[] => [
    ...messages,
    assistantTurn(result),
    // Parallel tool use — one turn asking for a tool AND answering — is normal, and the answer is
    // speculative: it was written before the result it asked for existed. So the loop continues,
    // and the answer is REJECTED on the wire rather than dropped, because a replayed `respond`
    // block with no `tool_result` is a 400 and the whole run becomes `X_AI_PROVIDER_UNAVAILABLE`.
    toolResultTurn(results.map(shown), run.chars, answers),
  ];
  try {
    const results = await deadline.guard(
      // Inside the deadline's scope, so each tool's own `ctx.signal` carries it.
      deadline.scope(() =>
        runToolBatch(run.tools, requested, run.actor, {
          concurrency: run.concurrency,
          discloseErrors: run.discloseErrors,
          beforeCall: stop,
          progress,
        }),
      ),
    );
    const waiting = waitingOn(requested, results, turn >= run.maxTurns, answers);
    const ids = waiting.map((call) => call.id);
    // The parallel calls that DID run keep their results: resuming never runs one twice.
    const settled = results.filter((done) => !ids.includes(done.toolUseId));
    const open =
      settled.length + answers.length > 0
        ? transcript(settled)
        : [...messages, assistantTurn(result)];
    const pending = waiting.length > 0 && (await run.parks(turn, open, ids)) ? waiting : [];
    results.forEach((done, index) => {
      // A call the run waits on has no outcome to report yet.
      if (pending.length > 0 && ids.includes(done.toolUseId)) return;
      const name = requested[index]?.name ?? '';
      emit({ type: 'tool_result', turn, id: done.toolUseId, name, isError: done.isError === true });
    });
    emit({ type: 'turn', turn, maxTurns: run.maxTurns });
    if (pending.length > 0) return { messages: open, pending };
    // Before the next turn is bought: the same calls with the same results cannot lead anywhere a
    // further turn would not also lead.
    run.repeated(requested, results);
    return { messages: transcript(results), pending };
  } catch (error) {
    // Nothing started is nothing to remember: the handle stays at the request the turn answered.
    // A deferred call that "ran" did nothing either: its question had not left the process.
    const acted = progress.started.some((started, index) => {
      const done = progress.results[index];
      return started && !(done !== undefined && isDeferredResult(done));
    });
    if (acted) {
      run.interrupted?.(transcript(settledResults(requested, progress.started, progress.results)));
    }
    throw error;
  }
}
