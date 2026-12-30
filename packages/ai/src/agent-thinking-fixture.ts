// The harness the `agent-thinking*.test.ts` suites share: a Messages API that signs every thinking
// block over what precedes it and refuses one sent back after a different prefix — the documented
// check (platform.claude.com, "Prefix checks on thinking blocks"), so a wrong replay fails here as it
// does there. Not shipped (`!src/**/*-fixture.ts`).

import { ctxOf, fingerprint, timingSafeEqual, userActor } from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { agent } from './agent';
import { SUMMARY_INSTRUCTION } from './agent-compact';
import type { AgentCompaction, AgentCompactOption } from './agent-compact-def';
import { anthropicProvider } from './anthropic-provider';
import type { AiFetch } from './fetch-seam';
import { providerGateway } from './gateway';
import { registerModel } from './models';
import { definePrompt } from './prompt';
import type { Provider } from './provider';
import { installAiGateway, resetAiRuntime } from './runtime';
import type { ProjectableAction } from './tools';

export const THINKER = 'thinker-1';
export const OTHER = 'thinker-2';

export type WireBlock = Readonly<Record<string, unknown>>;
export interface Body {
  readonly model: string;
  readonly system?: unknown;
  readonly tools?: unknown;
  readonly messages: readonly { readonly role: string; readonly content: string | WireBlock[] }[];
  readonly stream?: boolean;
}

/** One scripted answer: `think` and `redacted` are signed by the API, the rest is as written. */
export type Said =
  | { readonly think: string }
  | { readonly redacted: true }
  | { readonly text: string }
  | { readonly call: string; readonly input: Record<string, unknown> }
  | { readonly raw: WireBlock };

export const READ: Said = { call: 'readDoc', input: { id: 'kb-1' } };
export const ANSWER: Said = { call: 'respond', input: { title: 'Tides' } };

const isThinking = (block: WireBlock): boolean =>
  block['type'] === 'thinking' || block['type'] === 'redacted_thinking';
const signatureOf = (block: WireBlock): string => String(block['signature'] ?? block['data']);
export const thinkingIn = (body: Body | undefined): readonly WireBlock[] =>
  (body?.messages ?? []).flatMap(({ content }) =>
    typeof content === 'string' ? [] : content.filter(isThinking),
  );
export const isSummary = (body: Body): boolean =>
  JSON.stringify(body.messages.at(-1)).includes(SUMMARY_INSTRUCTION.slice(0, 40));

/** The API's own record of one conversation: what stands before a block, and the block before it. */
function signer(body: Body) {
  const seen: unknown[] = [body.system ?? null, body.tools ?? null];
  let previous = '';
  const bare = (value: unknown): string =>
    JSON.stringify(value, (key, inner: unknown) => (key === 'cache_control' ? undefined : inner));
  return {
    pass: (value: unknown): void => void seen.push(bare(value)),
    sign: (): string => `${body.model}:${fingerprint([bare(seen), previous])}`,
    follow: (signature: string): void => {
      previous = signature;
    },
  };
}

export interface MessagesApi {
  readonly sent: Body[];
  /** Why a request was refused, in the API's words. Empty on a run that replayed correctly. */
  readonly refused: string[];
  readonly fetch: AiFetch;
}

/** Call N answers `turns[N-1]`, the last repeating; a compaction's summary call answers text. */
export function messagesApi(turns: readonly (readonly Said[])[]): MessagesApi {
  const sent: Body[] = [];
  const refused: string[] = [];
  let answered = 0;
  const fetch: AiFetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Body;
    sent.push(body);
    const chain = signer(body);
    for (const [m, message] of body.messages.entries()) {
      chain.pass(message.role);
      const blocks = typeof message.content === 'string' ? [] : message.content;
      if (typeof message.content === 'string') chain.pass(message.content);
      for (const [b, block] of blocks.entries()) {
        if (!isThinking(block)) {
          chain.pass(block);
          continue;
        }
        const signature = signatureOf(block);
        if (!timingSafeEqual(signature, chain.sign())) {
          const why = `messages.${m}.content.${b}: the block is bound to a different conversation`;
          refused.push(why);
          return Response.json(
            { type: 'error', error: { type: 'invalid_request_error', message: why } },
            { status: 400 },
          );
        }
        chain.follow(signature);
      }
    }
    const summary = isSummary(body);
    const said = summary
      ? [{ text: 'SUMMARY: read the pages.' }]
      : (turns[Math.min(answered, turns.length - 1)] ?? [ANSWER]);
    if (!summary) answered += 1;
    chain.pass('assistant');
    const content = said.map((one, index): WireBlock => {
      if ('think' in one || 'redacted' in one) {
        const signature = chain.sign();
        chain.follow(signature);
        return 'think' in one
          ? { type: 'thinking', thinking: one.think, signature }
          : { type: 'redacted_thinking', data: signature };
      }
      const block: WireBlock =
        'raw' in one
          ? one.raw
          : 'text' in one
            ? { type: 'text', text: one.text }
            : {
                type: 'tool_use',
                id: `call-${sent.length}-${index}`,
                name: one.call,
                input: one.input,
              };
      chain.pass(block);
      return block;
    });
    const calls = content.some((block) => block['type'] === 'tool_use');
    const stop_reason = calls ? 'tool_use' : 'end_turn';
    // No input reported: the compaction trigger stays the estimate's, as the compact suites do it.
    const usage = { input_tokens: 0, output_tokens: 50 };
    return body.stream === true
      ? new Response(sse(content, stop_reason, usage))
      : Response.json({ type: 'message', role: 'assistant', content, stop_reason, usage });
  };
  return { sent, refused, fetch };
}

/** The same message as the stream sends it: every delta kind, the signature last. */
function sse(content: readonly WireBlock[], stop_reason: string, usage: unknown): string {
  const frames: WireBlock[] = [{ type: 'message_start', message: { usage } }];
  for (const [index, block] of content.entries()) {
    const start = (content_block: WireBlock): void =>
      void frames.push({ type: 'content_block_start', index, content_block });
    const delta = (inner: WireBlock): void =>
      void frames.push({ type: 'content_block_delta', index, delta: inner });
    const halves = (text: string): readonly string[] => [text.slice(0, 3), text.slice(3)];
    if (block['type'] === 'thinking') {
      start({ type: 'thinking', thinking: '', signature: '' });
      for (const thinking of halves(String(block['thinking']))) {
        delta({ type: 'thinking_delta', thinking });
      }
      delta({ type: 'signature_delta', signature: block['signature'] });
    } else if (block['type'] === 'text') {
      start({ type: 'text', text: '' });
      for (const text of halves(String(block['text']))) delta({ type: 'text_delta', text });
    } else if (block['type'] === 'tool_use') {
      start({ ...block, input: {} });
      for (const partial_json of halves(JSON.stringify(block['input']))) {
        delta({ type: 'input_json_delta', partial_json });
      }
    } else start(block);
    frames.push({ type: 'content_block_stop', index });
  }
  frames.push({ type: 'message_delta', delta: { stop_reason }, usage });
  frames.push({ type: 'message_stop' });
  return frames.map((f) => `event: ${String(f['type'])}\ndata: ${JSON.stringify(f)}\n\n`).join('');
}

export interface Installed {
  readonly contextWindow?: number;
  /** What the real provider serves; the rest is `more`'s. */
  readonly models?: readonly string[];
  readonly more?: readonly Provider[];
}

/** `api` behind the real provider, with whatever other providers a test adds. */
export function install(api: MessagesApi, setup: Installed = {}): void {
  const { contextWindow = 1_000_000, models = [THINKER, OTHER], more = [] } = setup;
  resetAiRuntime();
  for (const id of [THINKER, OTHER]) {
    registerModel({
      id,
      family: 'thinkers',
      contextWindow,
      maxOutput: 64_000,
      inputPerMillion: { minor: 500, currency: 'USD' },
      outputPerMillion: { minor: 2_500, currency: 'USD' },
      cacheMinimumTokens: 512,
      reasoning: { effort: true, adaptive: true, disableThinkingUpTo: undefined },
    });
  }
  const own = anthropicProvider({ models, apiKey: 'k', fetch: api.fetch });
  installAiGateway(
    providerGateway({
      defaultModel: THINKER,
      providers: [...more, own],
      sleep: () => Promise.resolve(),
    }),
  );
}

let pages = 0;
/** Every page differs, so no run trips the loop guard. */
const readDoc = (page: string): ProjectableAction => ({
  name: 'readDoc',
  description: 'Read one document',
  mcp: { expose: true },
  run: () => Promise.resolve(`page ${++pages}: ${page}`),
});

export const INPUT = { topic: 'tides' };
export const ctx = () => ctxOf({ actor: userActor({ id: 'u-1', orgId: 'org-1' }) });

export interface Declared {
  readonly maxTokens?: number;
  readonly compact?: AgentCompactOption;
  readonly fallbackModels?: readonly string[];
  readonly page?: string;
  /** Read at every call: a `system()` that says the date changes under a stored transcript. */
  readonly today?: () => string;
  readonly events?: AgentCompaction[];
  /** Offered beside `readDoc`. */
  readonly tools?: readonly ProjectableAction[];
}

let seq = 0;
export function declare(extra: Declared = {}) {
  seq += 1;
  return agent({
    input: t.object({ topic: t.string }),
    output: t.object({ title: t.string }),
    model: THINKER,
    prompt: definePrompt<{ topic: string }>({
      id: `thinking-${seq}`,
      version: '1.0.0',
      system: 'RULES: answer from the knowledge base only.',
      template: 'Write about {{topic}}.',
      thinking: 'adaptive',
    }),
    vars: ({ input }) => ({ topic: input.topic }),
    system: () => ({ run: `Today is ${extra.today?.() ?? '2026-12-24'}.` }),
    tools: [readDoc(extra.page ?? 'the tide table'), ...(extra.tools ?? [])],
    policy: allow(),
    maxTurns: 12,
    maxTokens: extra.maxTokens ?? 500,
    onCompact: (event) => void extra.events?.push(event),
    ...(extra.compact === undefined ? {} : { compact: extra.compact }),
    ...(extra.fallbackModels === undefined ? {} : { fallbackModels: extra.fallbackModels }),
  }).named(`thinking${seq}`);
}
