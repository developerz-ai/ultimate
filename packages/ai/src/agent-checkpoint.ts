// Single responsibility: `onCheckpoint` — a signed handle for the run so far, handed to the app
// after a turn's tool results (or its correction) land and before the next turn is bought, so a
// worker that dies mid-run leaves something to `.continue()` from. Sealed only when the hook is
// declared: a run without it pays nothing and is byte-identical.

import type { Span } from '@ultimat3/core';
import type { AgentCheckpoint, TranscriptBinding } from './agent-continue';
import { sealTranscript } from './agent-continue';
import type { AgentRunUsage } from './agent-usage';
import { spentIn } from './agent-usage';
import type { AiMessage } from './provider';
import type { LlmToolCall } from './tools';

/** What one checkpoint is cut from: the transcript after turn `turn`, and the run's total. */
export interface CheckpointState {
  readonly turn: number;
  readonly messages: readonly AiMessage[];
  /** How many of `messages` are this turn's own — the tail the event hands over as `appended`. */
  readonly added: number;
  /** The deferred calls the turn parked the run on; empty for a turn the run goes on from. */
  readonly pending: readonly LlmToolCall[];
  readonly run: AgentRunUsage;
  /** Compactions so far, continuations included — signed, like a finished handle's. */
  readonly compacted: number;
}

export type Checkpointer = (state: CheckpointState) => Promise<void>;

/**
 * `undefined` without a hook — the loop then seals nothing. Awaited, and a throw fails the run, as
 * `onTurn`'s does: a checkpoint that silently stopped reads exactly like one that works.
 */
export function checkpointer<A>(
  hook: ((event: AgentCheckpoint, args: A) => void | Promise<void>) | undefined,
  args: A,
  binding: TranscriptBinding,
  span: Span,
): Checkpointer | undefined {
  if (hook === undefined) return undefined;
  return async ({ turn, messages, added, pending, run, compacted }) => {
    const transcript = sealTranscript(binding, {
      messages,
      turns: turn,
      ...spentIn(binding.model, run),
      ...(compacted > 0 ? { compacted } : {}),
      pending: pending.map((call) => call.id),
    });
    span.addEvent('agent.checkpoint', { 'agent.checkpoint.turn': turn });
    // A copy, as the handle already is: the loop sends these messages next and its park names these
    // calls, so an app that edits what it was shown, say to hide a field, changes neither. By way of
    // JSON, as both of those go: a value it leaves out must not fail a run whose tools have acted.
    const appended = messages.slice(messages.length - added);
    const event = { run, appended, ...(pending.length === 0 ? {} : { pending }) };
    const shown = JSON.parse(JSON.stringify(event)) as typeof event;
    await hook({ turn, transcript, ...shown }, args);
  };
}
