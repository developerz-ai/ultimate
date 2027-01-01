// The long-lived `GET` stream a legacy (2025-era) streamable-HTTP server pushes its own messages on
// — `notifications/tools/list_changed` among them, for a change that happened between two calls.
// One per session, through `outbound()` like every call, detached from the request that opened it
// (`runToCompletion`) and ended by `close()`. A `405` means the server offers none: never retried.

import {
  isJsonObject,
  isUltimateError,
  logger,
  runToCompletion,
  tryUseContext,
} from '@ultimat3/core';
import { sseFrameReader } from '@ultimat3/core/internal/sse-frames';
import type { OutboundFetch } from '@ultimat3/core/outbound';
import { outbound } from '@ultimat3/core/outbound';
import { McpRemoteRefusedError } from './remote-errors';
import { parseJson } from './remote-wire';

export interface ListenTarget {
  readonly name: string;
  readonly url: string;
  readonly dial: 'public' | 'named';
  /** The longest one stream stays open; the next call opens another. */
  readonly listenMs: number;
  /** Auth, protocol version and session id, read when the stream opens. */
  headers(): Promise<Readonly<Record<string, string>>>;
  readonly fetch?: OutboundFetch | undefined;
  /** Each notification's `method`, as it arrives. */
  heard(method: string): void;
}

/** How a stream ended: `'unsupported'` is the server saying it offers none (405), for good. */
export type ListenEnd = 'ended' | 'unsupported';

export interface Listener {
  readonly ended: Promise<ListenEnd>;
  close(): void;
}

/**
 * The longest event the stream may leave open. What is listened for is a notification, which is a
 * method name: past this the server is sending something else, and the stream is given back.
 */
export const MAX_LISTEN_EVENT_CHARS = 1_048_576;

const ONE_ATTEMPT = { attempts: 1, base: 0, max: 0, jitter: 'none' } as const;

export function openListener(target: ListenTarget): Listener {
  const controller = new AbortController();
  const ended = runToCompletion(() => listen(target, controller.signal), {
    signal: controller.signal,
  });
  return { ended, close: () => controller.abort() };
}

async function listen(target: ListenTarget, signal: AbortSignal): Promise<ListenEnd> {
  try {
    const answer = await outbound(
      {
        url: target.url,
        vendor: `mcp:${target.name}`,
        dial: target.dial,
        deadlineMs: target.listenMs,
        idleMs: target.listenMs,
        method: 'GET',
        headers: { accept: 'text/event-stream', ...(await target.headers()) },
        retry: ONE_ATTEMPT,
        read: 'stream',
        signal,
      },
      target.fetch === undefined ? {} : { fetch: target.fetch },
    );
    await readEvents(target, answer.stream);
    return 'ended';
  } catch (error) {
    if (isUltimateError(error) && error.meta?.['status'] === 405) return 'unsupported';
    // The listener is a bonus over the response streams, which still carry a change: a lost one
    // is said in the log and re-opened by the next call, never thrown into a caller's answer.
    if (!signal.aborted) {
      (tryUseContext()?.logger ?? logger).warn('mcp.remote.listen_ended', {
        server: target.name,
        code: isUltimateError(error) ? error.code : 'unknown',
      });
    }
    return 'ended';
  }
}

/** Each event of the stream as it ends, read by core's one frame reader. */
async function readEvents(target: ListenTarget, stream: ReadableStream<Uint8Array>): Promise<void> {
  const decoder = new TextDecoder();
  const reader = sseFrameReader(MAX_LISTEN_EVENT_CHARS);
  for await (const chunk of stream) {
    for (const frame of reader.push(decoder.decode(chunk, { stream: true }))) {
      const method = notificationOf(frame.data);
      if (method !== undefined) target.heard(method);
    }
    if (reader.over) {
      throw new McpRemoteRefusedError({
        server: target.name,
        url: target.url,
        reason: `sent one event past ${String(MAX_LISTEN_EVENT_CHARS)} characters on its GET stream`,
        failure: 'malformed',
      });
    }
  }
}

/** The `method` of a message that is a notification (no `id`); a keep-alive or anything else has none. */
function notificationOf(data: string): string | undefined {
  const message = parseJson(data);
  if (!isJsonObject(message) || message['id'] !== undefined) return undefined;
  return typeof message['method'] === 'string' ? message['method'] : undefined;
}
