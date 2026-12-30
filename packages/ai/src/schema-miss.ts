// Single responsibility: a turn the provider ended because a strict call broke its schema
// (`schema_enforcement_failed`) — raised by the provider once usage is known, and sent ONCE more by
// `llm()` and `agent()`. The discarded answer never enters the conversation, so the second request
// is the first one byte for byte; both are billed, and a second miss is the caller's to read.

import { isUltimateError } from '@ultimat3/core';
import type { Money } from '@ultimat3/money';
import { AiProviderUnexpectedError } from './answer-errors';
import { billedCall } from './billed';
import type { ModelId } from './models';
import type { TokenUsage } from './provider';
import { SCHEMA_MISS } from './wire';

/** Called by a provider when its answer is whole: thrown WITH the bill, never read as an answer. */
export function assertSchemaKept(turn: {
  readonly provider: string;
  readonly model: ModelId;
  readonly schemaMiss: boolean;
  readonly usage: TokenUsage;
  readonly cost: Money;
  /** What `cost` was before it was rounded up: a run that asks again adds this one. */
  readonly costExact: Money;
}): void {
  if (!turn.schemaMiss) return;
  const { provider, model, usage, cost, costExact } = turn;
  throw new AiProviderUnexpectedError({
    provider,
    model,
    reason: SCHEMA_MISS,
    billed: billedCall(usage, cost, costExact),
  });
}

export const isSchemaMiss = (error: unknown): boolean =>
  isUltimateError(error) &&
  error.code === 'X_AI_PROVIDER_UNEXPECTED' &&
  error.meta?.['reason'] === SCHEMA_MISS;

/** `send`, and `send` again when the first answer was ended as a schema miss. */
export async function resendOnSchemaMiss<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (!isSchemaMiss(error)) throw error;
    return send();
  }
}
