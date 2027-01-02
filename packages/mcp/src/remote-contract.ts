/** What `mcpClient()` (`remote-client.ts`) takes and answers, and a tool as the remote server describes it. */

import type { OutboundFetch } from '@ultimat3/core/outbound';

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
