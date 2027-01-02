// The bytes of one call to ANOTHER server's MCP endpoint: the headers each era owes, an answer that
// is JSON or an SSE stream (streamable HTTP lets a server pick either), and the JSON-RPC envelope
// read out of it. No state lives here — `remote-client.ts` holds the era and the session.

import { isJsonObject } from '@ultimat3/core';
import { sseFrameReader, takeFrames } from '@ultimat3/core/internal/sse-frames';
import type { OutboundFetch } from '@ultimat3/core/outbound';
import { defaultServerInfo, META_CLIENT_CAPABILITIES, META_PROTOCOL_VERSION } from './wire';

/** Each frame's data of a whole SSE body, parsed: core's frame reader, the last frame unterminated. */
const sseData = (text: string): readonly unknown[] =>
  takeFrames(`${text.replaceAll(/\r\n?/g, '\n')}\n\n`).frames.map((frame) => parseJson(frame.data));

export const isEventStream = (contentType: string | null): boolean =>
  contentType?.toLowerCase().startsWith('text/event-stream') === true;

/**
 * Whether `message` is the response to our request `id`. A request of the server's own has a `method`,
 * and ids that it counts itself, so the number alone may be ours by chance.
 */
export const isAnswerTo = (message: unknown, id: number): message is Record<string, unknown> =>
  isJsonObject(message) && message['id'] === id && message['method'] === undefined;

/** The answer body a streamable-HTTP server may send: a JSON-RPC response, or SSE carrying one. */
export function readRpcAnswer(
  contentType: string | null,
  text: string,
  id: number,
): Record<string, unknown> | undefined {
  // A server may interleave its own requests and notifications; only OUR answer counts.
  if (isEventStream(contentType)) return sseData(text).find((each) => isAnswerTo(each, id));
  const parsed = parseJson(text);
  return isJsonObject(parsed) ? parsed : undefined;
}

/** The `method` of every notification (no `id`) on an SSE answer; a JSON answer carries none. */
export function readNotifications(contentType: string | null, text: string): readonly string[] {
  if (!isEventStream(contentType)) return [];
  const methods: string[] = [];
  for (const parsed of sseData(text)) {
    if (
      isJsonObject(parsed) &&
      parsed['id'] === undefined &&
      typeof parsed['method'] === 'string'
    ) {
      methods.push(parsed['method']);
    }
  }
  return methods;
}

/** RFC 9728 §5.1: `resource_metadata="<url>"` in a 401's `WWW-Authenticate`, when it is there. */
export function resourceMetadataOf(challenge: string | null): string | undefined {
  const match = /resource_metadata="([^"]+)"/i.exec(challenge ?? '');
  return match?.[1];
}

export function parseJson(text: string): unknown {
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Not JSON is "no answer" — the caller names it as the server's refusal.
    return undefined;
  }
}

/**
 * A body value as a header value: printable ASCII verbatim, else the base64 sentinel — for a value
 * that already looks like the sentinel too, and for one a space at either end of would be stripped
 * from on the way, which the server compares and refuses.
 */
export function encodeHeader(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value) && !value.startsWith('=?') && value.trim() === value) {
    return value;
  }
  return `=?base64?${new TextEncoder().encode(value).toBase64()}?=`;
}

/** Which body field a modern request mirrors into `Mcp-Name`. */
const NAMED: ReadonlyMap<string, string> = new Map([
  ['tools/call', 'name'],
  ['prompts/get', 'name'],
  ['resources/read', 'uri'],
]);

/** `_meta`'s name for who is asking: the client's own `Implementation`. */
const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';

/**
 * A modern request: `_meta` carries the version and what this client can do — both REQUIRED, a server
 * answers 400 without either — and the headers mirror the body. No capability is declared: this
 * client answers no elicitation. `mirrored` are the call's own `Mcp-Param-*` (`remote-headers.ts`).
 */
export function modernRequest(
  version: string,
  id: number,
  method: string,
  params: Record<string, unknown>,
  mirrored: Readonly<Record<string, string>> = {},
): { readonly body: Record<string, unknown>; readonly headers: Record<string, string> } {
  const headers: Record<string, string> = {
    ...mirrored,
    'mcp-protocol-version': version,
    'mcp-method': method,
  };
  const field = NAMED.get(method);
  const named = field === undefined ? undefined : field === 'uri' ? params['uri'] : params['name'];
  if (typeof named === 'string') headers['mcp-name'] = encodeHeader(named);
  const meta = isJsonObject(params['_meta']) ? params['_meta'] : {};
  return {
    body: {
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          ...meta,
          [META_PROTOCOL_VERSION]: version,
          [META_CLIENT_INFO]: defaultServerInfo(),
          [META_CLIENT_CAPABILITIES]: {},
        },
      },
    },
    headers,
  };
}

/**
 * The text a model reads from a `tools/call` result: text blocks as written, an embedded resource's
 * text under its URI, a link as what it links to. Bytes (an image, a blob) are named, never pasted.
 */
export function resultText(result: Record<string, unknown>): string {
  const content = Array.isArray(result['content']) ? result['content'] : [];
  const parts = content.map((block: unknown) => (isJsonObject(block) ? blockText(block) : ''));
  if (parts.length === 0 && result['structuredContent'] !== undefined) {
    return JSON.stringify(result['structuredContent']);
  }
  return parts.join('\n');
}

const textOf = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
};

function blockText(block: Record<string, unknown>): string {
  const type = textOf(block, 'type') ?? 'unknown';
  if (type === 'text') return textOf(block, 'text') ?? '';
  const inner = block['resource'];
  const resource = type === 'resource' && isJsonObject(inner) ? inner : block;
  const uri = textOf(resource, 'uri');
  const mime = textOf(resource, 'mimeType');
  const kind = mime === undefined ? '' : ` (${mime})`;
  if (uri === undefined) return `[${type} content${kind}]`;
  const label = [textOf(resource, 'name'), textOf(resource, 'description')]
    .filter((part) => part !== undefined && part !== uri)
    .join(' — ');
  const head = `[${type} ${uri}${label === '' ? '' : `: ${label}`}${kind}]`;
  const text = textOf(resource, 'text');
  return text === undefined ? head : `${head}\n${text}`;
}

/** In UTF-8 no part of a letter, and JSON writes both escaped: each ends a line of an event stream. */
const LINE_FEED = 0x0a;
const RETURN = 0x0d;

/** Behind the line that starts at `from`, or the end of `piece` where it goes on in the next one. */
function lineEnd(piece: Uint8Array, from: number): number {
  for (let at = from; at < piece.length; at += 1) {
    if (piece[at] === LINE_FEED || piece[at] === RETURN) return at + 1;
  }
  return piece.length;
}

/** The platform's own, looked up at the call: a sealed test network replaces it. */
const platformFetch: OutboundFetch = (url, init) =>
  fetch(url, { ...init, signal: init.signal ?? null });

/**
 * `body` up to the line that completes the answer to `id`; the rest is cancelled at the server. Not up to the
 * piece: what stands in one with the answer would count towards `maxBytes`, by how the wire cut it. What goes on
 * is as it was sent, since that is what `maxBytes` counts; only the frame reader is handed each line's end as LF.
 */
function untilAnswered(body: ReadableStream<Uint8Array>, id: number): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  // No cap of its own: whoever reads what comes out of here holds all of it to `maxBytes`.
  const reader = sseFrameReader(Number.MAX_SAFE_INTEGER);
  let returned = false;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(piece, controller) {
        for (let end = 0; end < piece.length; ) {
          const from = end;
          end = lineEnd(piece, from);
          // The LF of a CR LF, in one piece with it or not: the line ended at the CR.
          const second = returned && piece[from] === LINE_FEED;
          returned = piece[end - 1] === RETURN;
          if (second) continue;
          const line = decoder.decode(piece.subarray(from, end), { stream: true });
          const frames = reader.push(line.replaceAll('\r', '\n'));
          if (!frames.some(({ data }) => isAnswerTo(parseJson(data), id))) continue;
          // Its last line is whole with the LF after the CR, where the two came in one piece.
          if (returned && piece[end] === LINE_FEED) end += 1;
          controller.enqueue(piece.subarray(0, end));
          controller.terminate();
          return;
        }
        controller.enqueue(piece);
      },
    }),
  );
}

/**
 * `send`, whose event stream ends with the answer to `id`. A server may leave it open after that one:
 * read to its end, it was given up at the deadline as "not reachable", and a caller was told that a call
 * failed which had run. Any other answer is handed on as it came: a redirect that `send` followed itself
 * is refused by what `outbound()` reads off that very response.
 */
export const fetchUntilAnswered =
  (send: OutboundFetch | undefined, id: unknown): OutboundFetch =>
  async (url, init) => {
    const response = await (send ?? platformFetch)(url, init);
    const { body, headers, ok, redirected, status } = response;
    if (typeof id !== 'number' || body === null || !ok || redirected) return response;
    if (!isEventStream(headers.get('content-type'))) return response;
    return new Response(untilAnswered(body, id), { status, headers });
  };
