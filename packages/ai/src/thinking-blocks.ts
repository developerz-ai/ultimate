// Single responsibility: the thinking a Messages API turn came with — kept block for block, and put
// back exactly where it stood, on the requests it is still valid on. The model that asked for a
// tool needs its reasoning when the result returns, and the API refuses (400) a block that was
// edited, that lost a neighbour, or that follows anything but what it was written after.
//
// Beside the message's `content`, never in it: only this wire has these blocks, so a provider that
// reads `content` alone sends what it always did.

import { fingerprint } from '@ultimat3/core';
import type { ModelId } from './models';
import type { AiContentBlock, AiMessage } from './provider';

/** One block as the API returned it. `thinking` is often `''`: the reasoning is in the signature. */
export type AiThinkingBlock =
  | { readonly type: 'thinking'; readonly thinking: string; readonly signature: string }
  | { readonly type: 'redacted_thinking'; readonly data: string };

/** One assistant turn's thinking, and what it was written under. */
export interface AiThinking {
  readonly model: ModelId;
  /** Fingerprint of the system prompt and the tools: a block is refused once either changes. */
  readonly under: string;
  /** Each block with the index in the message's `content` it stood before, in order. */
  readonly blocks: readonly { readonly at: number; readonly block: AiThinkingBlock }[];
}

/** What a request is made under: the two halves of `AiThinking` that must match for a replay. */
export type ThinkingScope = Pick<AiThinking, 'model' | 'under'>;

/** Marks off the blocks and tools that carry them. Deeper, `cache_control` is a tool's own word. */
const unmarked = (entries: unknown): unknown =>
  Array.isArray(entries)
    ? entries.map((entry) => ({ ...recordOf(entry), cache_control: undefined }))
    : (entries ?? null);

/** The scope of a Messages body, its cache marks left out: where to cache is not what was read. */
export function thinkingScope(body: Readonly<Record<string, unknown>>): ThinkingScope {
  const prefix = JSON.stringify([unmarked(body['system']), unmarked(body['tools'])]);
  return { model: String(body['model']), under: fingerprint(prefix) };
}

/**
 * The assistant message a response's `content` must be sent back as, when it holds thinking: every
 * block in the order it was said. `undefined` without any, and when one block could not be sent
 * back as it is (a kind this package does not model, a block with no signature): the turn then
 * returns without thinking, which the API takes, and never with part of it, which it refuses.
 */
export function thinkingTurn(
  raw: readonly unknown[],
  scope: () => ThinkingScope,
): AiMessage | undefined {
  const content: AiContentBlock[] = [];
  const blocks: AiThinking['blocks'][number][] = [];
  for (const entry of raw) {
    const block = recordOf(entry);
    if (block === undefined) return undefined;
    const { type, text, id, name } = block;
    if (type === 'text' && typeof text === 'string') {
      // The API refuses a blank text block, so one is never sent back.
      if (text.trim() !== '') content.push({ type, text });
    } else if (type === 'tool_use' && typeof id === 'string' && typeof name === 'string') {
      content.push({ type, id, name, input: recordOf(block['input']) ?? {} });
    } else {
      const thinking = thinkingBlockOf(block);
      if (thinking === undefined) return undefined;
      blocks.push({ at: content.length, block: thinking });
    }
  }
  if (blocks.length === 0 || content.length === 0) return undefined;
  return { role: 'assistant', content, thinking: { ...scope(), blocks } };
}

/**
 * `content`, one message's blocks as the wire takes them, with its thinking back in place — or as
 * it stands when the thinking belongs to another model or was written under another system prompt
 * or tool list.
 */
export function withThinking(
  content: unknown,
  thinking: AiThinking | undefined,
  scope: ThinkingScope,
): unknown {
  if (thinking === undefined || !Array.isArray(content)) return content;
  if (thinking.model !== scope.model || thinking.under !== scope.under) return content;
  const before = (index: number): readonly AiThinkingBlock[] =>
    thinking.blocks.flatMap(({ at, block }) => (at === index ? [block] : []));
  return [...content.flatMap((block, i) => [...before(i), block]), ...before(content.length)];
}

export const holdsThinking = (messages: readonly AiMessage[]): boolean =>
  messages.some((message) => message.thinking !== undefined);

/** `messages` with no thinking left in any: all or none is what the API takes. */
export const withoutThinking = (messages: readonly AiMessage[]): readonly AiMessage[] =>
  messages.map(({ role, content }) => ({ role, content }));

/**
 * What the thinking adds to the pre-flight estimate: a block is billed as input at the length of
 * the whole reasoning, which its signature carries, whatever its `thinking` text holds.
 */
export function thinkingTokenEstimate(
  messages: readonly AiMessage[],
  model: ModelId | undefined,
): number {
  let chars = 0;
  for (const { thinking } of messages) {
    if (thinking === undefined || (model !== undefined && thinking.model !== model)) continue;
    for (const { block } of thinking.blocks) {
      chars +=
        block.type === 'thinking'
          ? Math.max(block.thinking.length, block.signature.length)
          : block.data.length;
    }
  }
  return Math.ceil(chars / 4);
}

/**
 * `messages`, screened out of a stored transcript, with the thinking `raw` holds for them. One this
 * build cannot read drops all of it: a gap makes every later block invalid.
 */
export function withStoredThinking(
  raw: readonly unknown[],
  messages: readonly AiMessage[],
): readonly AiMessage[] {
  const out: AiMessage[] = [];
  for (const [index, message] of messages.entries()) {
    const stored = recordOf(raw[index])?.['thinking'];
    if (stored === undefined) {
      out.push(message);
      continue;
    }
    const thinking = message.role === 'assistant' ? thinkingOf(stored, message) : undefined;
    if (thinking === undefined) return messages;
    out.push({ ...message, thinking });
  }
  return out;
}

function thinkingOf(raw: unknown, message: AiMessage): AiThinking | undefined {
  const { model, under, blocks: entries } = recordOf(raw) ?? {};
  if (typeof model !== 'string' || typeof under !== 'string') return undefined;
  if (!Array.isArray(entries) || typeof message.content === 'string') return undefined;
  const blocks: AiThinking['blocks'][number][] = [];
  let last = 0;
  for (const entry of entries) {
    const { at, block } = recordOf(entry) ?? {};
    const read = thinkingBlockOf(recordOf(block) ?? {});
    if (typeof at !== 'number' || !Number.isInteger(at) || read === undefined) return undefined;
    if (at < last || at > message.content.length) return undefined;
    last = at;
    blocks.push({ at, block: read });
  }
  return blocks.length === 0 ? undefined : { model, under, blocks };
}

function thinkingBlockOf(block: Record<string, unknown>): AiThinkingBlock | undefined {
  const { type, thinking, signature, data } = block;
  if (type === 'thinking' && typeof thinking === 'string') {
    if (typeof signature !== 'string' || signature === '') return undefined;
    return { type, thinking, signature };
  }
  if (type === 'redacted_thinking' && typeof data === 'string' && data !== '') {
    return { type, data };
  }
  return undefined;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
