/**
 * `mcpClient()` — this app as a CLIENT of another server's MCP endpoint, over `outbound()` so the
 * deadline, the dial screen, the size cap and redaction stay the framework's one path. Both eras:
 * modern first (stateless, `_meta` version, mirrored headers); a server that refuses it is spoken
 * to in the legacy handshake (`initialize`, `Mcp-Session-Id`, re-initialized once on a 404).
 */

import { finiteCount, isJsonObject, isUltimateError, logger, tryUseContext } from '@ultimat3/core';
import type { OutboundFetch } from '@ultimat3/core/outbound';
import { OUTBOUND_MAX_BYTES, outboundResponse } from '@ultimat3/core/outbound';
import { contentRefusal, eraRefusal, headersRefused, statedErrorCode } from './remote-era';
import type { McpRemoteFailure } from './remote-errors';
import {
  McpRemoteAuthRequiredError,
  McpRemoteListTooLargeError,
  McpRemoteRefusedError,
} from './remote-errors';
import { paramHeaderValues } from './remote-headers';
import type { ListBudget, RemoteToolList } from './remote-list';
import { listRemoteTools } from './remote-list';
import type { Listener } from './remote-listen';
import { openListener } from './remote-listen';
import {
  modernRequest,
  parseJson,
  readNotifications,
  readRpcAnswer,
  resourceMetadataOf,
  resultText,
} from './remote-wire';
import { MCP_LEGACY_VERSIONS, MCP_MODERN_VERSIONS } from './wire';

export interface McpClientOptions {
  /** The bounded label in every cause, log line and lock entry. */
  readonly name: string;
  readonly url: string;
  /** `'public'` (default) screens every address the name answers; `'named'` dials as written. */
  readonly dial?: 'public' | 'named';
  /** One whole call, retries included. Default 30 s, clamped by the request's own deadline. */
  readonly deadlineMs?: number;
  /** Headers per call — a bearer read fresh, so a rotated token is never cached here. */
  readonly auth?: () =>
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>;
  /**
   * The largest answer one call reads, in bytes; past it the read stops, `X_MCP_REMOTE_REFUSED`
   * (`meta.failure: 'transport'`, source `X_OUTBOUND_TOO_LARGE`). Default 16 MiB, `outbound()`'s.
   */
  readonly maxBytes?: number;
  /**
   * The most bytes one `listTools()` reads over ALL its pages; past it the read stops and the list is
   * refused, `McpRemoteListTooLargeError`. Default 16 MiB, or `maxBytes` where that is more: what one
   * page alone may be, so a list that fits one answer fits here.
   */
  readonly listMaxBytes?: number;
  /**
   * The transport: a test double, or a production one. Default `fetch`. It sits under `outbound()`,
   * so the dial screen, deadline, `maxBytes` and redirect refusal stay this client's whatever it
   * does; one that dials anywhere but the url it is handed takes the screen over
   * (`OutboundFetch`).
   */
  readonly fetch?: OutboundFetch;
  /**
   * The server said `notifications/tools/list_changed` — on a response stream, or on the `GET`
   * stream a legacy session holds open for it. `mcpTools()` re-lists and re-checks the lock here: a
   * changed list is never trusted silently.
   */
  readonly onToolsChanged?: () => void;
  /** The longest one legacy `GET` stream stays open before the next call re-opens it. Default 5 min. */
  readonly listenMs?: number;
}

/** One tool as the remote server describes it. Every string is UNTRUSTED input. */
export interface RemoteTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** The server's `readOnlyHint`, a claim — `tools.lock.json` is where a person accepts it. */
  readonly readOnlyHint: boolean;
}

export interface RemoteToolResult {
  readonly isError: boolean;
  readonly text: string;
}

export interface McpClient {
  readonly name: string;
  readonly url: string;
  listTools(options?: { readonly signal?: AbortSignal }): Promise<readonly RemoteTool[]>;
  callTool(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<RemoteToolResult>;
  /** Ends the legacy `GET` stream, if one is open. Calls still work; none re-opens it. */
  close(): void;
}

const DEFAULT_DEADLINE_MS = 30_000;
const DEFAULT_LISTEN_MS = 300_000;
const MODERN = MCP_MODERN_VERSIONS[0];
const LEGACY = MCP_LEGACY_VERSIONS[0];

export function mcpClient(options: McpClientOptions): McpClient {
  const state: { era?: 'modern' | 'legacy'; session?: string | null; next: number } = { next: 1 };
  const listenMs = finiteCount('mcpClient', 'listenMs', options.listenMs ?? DEFAULT_LISTEN_MS, 1);
  const maxBytes =
    options.maxBytes === undefined
      ? undefined
      : finiteCount('mcpClient', 'maxBytes', options.maxBytes, 1);
  const pageMaxBytes = maxBytes ?? OUTBOUND_MAX_BYTES;
  // Parsed, a list takes several times its size in memory: fifty pages of `maxBytes` each were a
  // process's. Never less than one answer may be by default: a smaller `maxBytes` is for the calls.
  const listMaxBytes = finiteCount(
    'mcpClient',
    'listMaxBytes',
    options.listMaxBytes ?? Math.max(OUTBOUND_MAX_BYTES, pageMaxBytes),
    1,
  );
  /** The open `GET` stream; `'unsupported'` once the server answered it 405, `'closed'` after close(). */
  let listener: Listener | 'unsupported' | 'closed' | undefined;
  /**
   * Each listed tool's `x-mcp-header` parameters: what a modern call to it owes in headers. The LAST
   * whole list's and no more: names are the remote's to choose, so an older list's would pile up. The
   * last one ASKED FOR: two can be out at once, and the older may be the one that ends last.
   */
  let owed: RemoteToolList['owed'] = new Map();
  let listsAsked = 0;
  let owedSince = 0;
  /** The one handshake in flight: concurrent calls that need a session share it, never race two. */
  let negotiating: Promise<void> | undefined;
  const refused = (
    reason: string,
    failure: McpRemoteFailure,
    status?: number,
    sourceError?: unknown,
  ) =>
    new McpRemoteRefusedError({
      server: options.name,
      url: options.url,
      reason,
      failure,
      ...(status === undefined ? {} : { status }),
      ...(sourceError === undefined ? {} : { sourceError }),
    });

  const rpcRefusal = (reason: string, rpcCode: number, status?: number, sourceError?: unknown) =>
    new McpRemoteRefusedError({
      server: options.name,
      url: options.url,
      reason,
      failure: 'rpc',
      rpcCode,
      ...(status === undefined ? {} : { status }),
      ...(sourceError === undefined ? {} : { sourceError }),
    });

  /** One POST. `undefined` body answer is a notification's 202. */
  const post = async (
    body: Record<string, unknown>,
    headers: Record<string, string>,
    signal: AbortSignal | undefined,
    budget?: ListBudget,
  ): Promise<{
    readonly headers: Headers;
    readonly text: string;
    readonly type: string | null;
  }> => {
    const auth = (await options.auth?.()) ?? {};
    // A page of a list may be no longer than what the list has left.
    const cap = Math.min(pageMaxBytes, budget?.left ?? pageMaxBytes);
    let answer: Response;
    try {
      answer = await outboundResponse(
        {
          url: options.url,
          vendor: `mcp:${options.name}`,
          dial: options.dial ?? 'public',
          deadlineMs: options.deadlineMs ?? DEFAULT_DEADLINE_MS,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...auth,
            ...headers,
          },
          body: JSON.stringify(body),
          maxBytes: cap,
          ...(signal === undefined ? {} : { signal }),
        },
        options.fetch === undefined ? {} : { fetch: options.fetch },
      );
    } catch (error) {
      if (!isUltimateError(error)) throw error;
      // An abort is the caller's decision, never the server's fault: it passes through.
      if (error.code === 'X_ABORTED') throw error;
      if (budget !== undefined && error.code === 'X_OUTBOUND_TOO_LARGE') {
        // The tighter cap refuses. Where the two are one number it is the list's refusal if the app
        // set one for the list, and that of one answer if it did not.
        const both = budget.left === pageMaxBytes && options.listMaxBytes !== undefined;
        if (both || budget.left < pageMaxBytes) {
          throw new McpRemoteListTooLargeError({
            server: options.name,
            url: options.url,
            maxBytes: listMaxBytes,
            pages: budget.pages,
            liftsPage: both,
            sourceError: error,
          });
        }
      }
      const reason =
        error.code === 'X_OUTBOUND_TOO_LARGE'
          ? `answered past the client's byte cap (${error.code})`
          : `was not reachable (${error.code})`;
      throw refused(reason, 'transport', undefined, error);
    }
    // A token is wanted, or the one sent is no longer good: never an era to fall back from.
    if (answer.status === 401) {
      const metadata = resourceMetadataOf(answer.headers.get('www-authenticate'));
      throw new McpRemoteAuthRequiredError({
        server: options.name,
        url: options.url,
        ...(metadata === undefined ? {} : { resourceMetadata: metadata }),
      });
    }
    if (!answer.ok) {
      const status = answer.status;
      const code = status === 400 ? statedErrorCode(parseJson(await answer.text())) : undefined;
      if (code === undefined) throw refused(`answered HTTP ${String(status)}`, 'status', status);
      const said = `answered HTTP ${String(status)} with JSON-RPC error ${String(code)}`;
      throw rpcRefusal(said, code, status);
    }
    const read = await answer.arrayBuffer();
    if (budget !== undefined) budget.left -= read.byteLength;
    return {
      headers: answer.headers,
      text: new TextDecoder().decode(read),
      type: answer.headers.get('content-type'),
    };
  };

  const rpc = async (
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    sent?: { id?: number },
    budget?: ListBudget,
  ): Promise<Record<string, unknown>> => {
    const id = state.next++;
    if (sent !== undefined) sent.id = id;
    let body: Record<string, unknown>;
    let headers: Record<string, string>;
    if (state.era === 'legacy') {
      body = { jsonrpc: '2.0', id, method, params };
      headers = { 'mcp-protocol-version': LEGACY };
      if (typeof state.session === 'string') headers['mcp-session-id'] = state.session;
    } else {
      const { name, arguments: args } = params;
      const marks = method === 'tools/call' ? owed.get(String(name)) : undefined;
      const values = paramHeaderValues(marks ?? [], isJsonObject(args) ? args : {});
      ({ body, headers } = modernRequest(MODERN, id, method, params, values));
    }
    const answer = await post(body, headers, signal, budget);
    heard(answer.type, answer.text);
    const message = readRpcAnswer(answer.type, answer.text, id);
    if (message === undefined) {
      throw refused(`answered ${method} with no JSON-RPC response`, 'malformed');
    }
    const error = message['error'];
    if (isJsonObject(error)) {
      const code = typeof error['code'] === 'number' ? error['code'] : 0;
      throw rpcRefusal(
        `answered ${method} with JSON-RPC error ${String(code)}`,
        code,
        undefined,
        error,
      );
    }
    if (!isJsonObject(message['result'])) {
      throw refused(`answered ${method} with no result`, 'malformed');
    }
    return message['result'];
  };

  /** The legacy handshake. The era is decided only once it succeeds: a failure leaves it open. */
  const initialize = async (signal: AbortSignal | undefined): Promise<void> => {
    const id = state.next++;
    const answer = await post(
      {
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: LEGACY,
          capabilities: {},
          clientInfo: { name: 'ultimate', version: '1' },
        },
      },
      {},
      signal,
    );
    const message = readRpcAnswer(answer.type, answer.text, id);
    if (message === undefined || !isJsonObject(message['result'])) {
      throw refused(
        'refused both protocol eras (no server/discover, no initialize result)',
        'malformed',
      );
    }
    const opened = answer.headers.get('mcp-session-id');
    const notify = { jsonrpc: '2.0', method: 'notifications/initialized' };
    const session = opened === null ? {} : { 'mcp-session-id': opened };
    await post(notify, { 'mcp-protocol-version': LEGACY, ...session }, signal);
    state.era = 'legacy';
    state.session = opened;
  };

  /**
   * Joins the handshake in flight, or starts one. A handshake another caller's abort ended is
   * started again under this caller's own signal — someone else's abort is never this call's.
   */
  const negotiate = async (signal: AbortSignal | undefined): Promise<void> => {
    for (;;) {
      negotiating ??= initialize(signal).finally(() => {
        negotiating = undefined;
      });
      const shared = negotiating;
      try {
        await shared;
        return;
      } catch (error) {
        const theirs = isUltimateError(error) && error.code === 'X_ABORTED';
        if (!theirs || signal?.aborted === true) throw error;
      }
    }
  };

  /**
   * A legacy session's `GET` stream, opened once a session exists and re-opened by the next call
   * after it ends — only when someone listens for a change. A modern server is stateless: it has
   * no session to push on, so its changes ride the response streams alone.
   */
  const listen = (): void => {
    if (options.onToolsChanged === undefined || state.era !== 'legacy') return;
    if (listener !== undefined) return;
    const opened = openListener({
      name: options.name,
      url: options.url,
      dial: options.dial ?? 'public',
      listenMs,
      fetch: options.fetch,
      headers: async () => ({
        ...((await options.auth?.()) ?? {}),
        'mcp-protocol-version': LEGACY,
        ...(typeof state.session === 'string' ? { 'mcp-session-id': state.session } : {}),
      }),
      heard: (method) => {
        if (method === 'notifications/tools/list_changed') options.onToolsChanged?.();
      },
    });
    listener = opened;
    void opened.ended.then((end) => {
      if (listener !== opened) return;
      listener = end === 'unsupported' ? 'unsupported' : undefined;
    });
  };

  /** A notification riding a response stream: only a changed tool list is acted on. */
  const heard = (type: string | null, text: string): void => {
    if (readNotifications(type, text).includes('notifications/tools/list_changed')) {
      options.onToolsChanged?.();
    }
  };

  /** Whether the server answers `server/discover`, which every modern server must. */
  const speaksModern = async (signal: AbortSignal | undefined): Promise<boolean> => {
    try {
      await rpc('server/discover', {}, signal);
      return true;
    } catch (error) {
      if (isUltimateError(error) && error.code === 'X_ABORTED') throw error;
      return false;
    }
  };

  /** The era, decided once per client: modern unless the server refuses it. */
  const call = async (
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    sent?: { id?: number },
    budget?: ListBudget,
  ): Promise<Record<string, unknown>> => {
    listen();
    if (state.era === undefined && negotiating === undefined) {
      try {
        const result = await rpc(method, params, signal, sent, budget);
        state.era = 'modern';
        return result;
      } catch (error) {
        if (!(error instanceof McpRemoteRefusedError) || !eraRefusal(error)) throw error;
        // A sibling's first call settled the era while this one was out: its answer stands.
        if (state.era === 'modern') throw error;
        // `-32602` is also a modern server's answer to the call's own params (a tool it lacks):
        // the mandatory `server/discover` tells the two apart before any legacy handshake.
        if (contentRefusal(error, method)) {
          if (await speaksModern(signal)) state.era = 'modern';
          // Answered, or settled modern by a sibling while the probe was out: the refusal stands.
          if (state.era === 'modern') throw error;
        }
      }
    }
    if (state.era === undefined) {
      await negotiate(signal);
      listen();
    }
    try {
      return await rpc(method, params, signal, sent, budget);
    } catch (error) {
      // A legacy session the server forgot (404) is re-opened ONCE, as the transport spec says.
      if (!(error instanceof McpRemoteRefusedError) || error.meta?.['status'] !== 404) throw error;
      if (state.era !== 'legacy') throw error;
      // The session is gone, and so is any stream that hung off it: the new one gets its own.
      if (typeof listener === 'object') {
        listener.close();
        listener = undefined;
      }
      await negotiate(signal);
      listen();
      return rpc(method, params, signal, sent, budget);
    }
  };

  return {
    name: options.name,
    url: options.url,
    async listTools({ signal } = {}) {
      listsAsked += 1;
      const asked = listsAsked;
      const listed = await listRemoteTools({
        server: options.name,
        maxBytes: listMaxBytes,
        page: (cursor, budget) =>
          call('tools/list', cursor === undefined ? {} : { cursor }, signal, undefined, budget),
        modern: () => state.era === 'modern',
        refused,
      });
      if (asked > owedSince) {
        owedSince = asked;
        owed = listed.owed;
      }
      return listed.tools;
    },
    close() {
      if (typeof listener === 'object') listener.close();
      listener = 'closed';
    },
    async callTool(tool, args, callOptions = {}) {
      const { signal } = callOptions;
      const sent: { id?: number } = {};
      // As JSON once, for every send and for the headers: a value that writes itself (`toJSON`) is
      // mirrored as written, and what the caller changes meanwhile is in neither.
      const written = JSON.stringify({ name: tool, arguments: args });
      const params = JSON.parse(written) as Record<string, unknown>;
      try {
        const result = await call('tools/call', params, signal, sent);
        return { isError: result['isError'] === true, text: resultText(result) };
      } catch (error) {
        // The list this client has is not the server's: a lock is held to the new one, not to a retry.
        if (error instanceof McpRemoteRefusedError && headersRefused(error)) {
          options.onToolsChanged?.();
        }
        // Only an abort that interrupted a request already sent is news to the server.
        if (signal?.aborted === true && state.era === 'legacy' && sent.id !== undefined) {
          cancelled(tool, sent.id);
        }
        throw error;
      }
    },
  };

  /** Legacy servers hear a cancellation as a notification; best effort, and said so in the log. */
  function cancelled(tool: string, requestId: number): void {
    const headers: Record<string, string> = { 'mcp-protocol-version': LEGACY };
    if (typeof state.session === 'string') headers['mcp-session-id'] = state.session;
    const notice = {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId },
    };
    post(notice, headers, undefined).catch((error: unknown) => {
      (tryUseContext()?.logger ?? logger).warn('mcp.remote.cancel_unsent', {
        server: options.name,
        tool,
        code: isUltimateError(error) ? error.code : 'unknown',
      });
    });
  }
}
