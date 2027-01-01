// Single responsibility: one WHOLE `tools/list` of a remote server — its pages followed to the end or
// refused, the tools that cannot be called left out, and what each of the others owes in headers.
// Every string in it is the remote's, so nothing here is kept beyond the list it came in.

import { isJsonObject, logger, tryUseContext } from '@ultimat3/core';
import type { RemoteTool } from './remote-client';
import type { McpRemoteFailure, McpRemoteRefusedError } from './remote-errors';
import type { ParamHeader } from './remote-headers';
import { paramHeadersOf } from './remote-headers';

const MAX_TOOL_PAGES = 50;
/**
 * `listMaxBytes` unless the app says otherwise. A catalog of 2,500 tools is about 3 MiB, and parsed
 * it takes several times its size in memory: fifty pages of `maxBytes` each were a process's.
 */
export const DEFAULT_LIST_MAX_BYTES = 8 * 1024 * 1024;

/** What one listing may still read, over all its pages. The client takes each answer's bytes off. */
export interface ListBudget {
  left: number;
  /** Pages read whole. */
  pages: number;
}

export interface RemoteToolList {
  readonly tools: readonly RemoteTool[];
  /** Each tool's `x-mcp-header` parameters: what a modern call to it owes in headers. */
  readonly owed: Map<string, readonly ParamHeader[]>;
}

export interface RemoteListInput {
  readonly server: string;
  /** The most bytes all pages together may be. */
  readonly maxBytes: number;
  /** One page: the `tools/list` result at `cursor`, or the first, read within `budget`. */
  readonly page: (
    cursor: string | undefined,
    budget: ListBudget,
  ) => Promise<Record<string, unknown>>;
  /** Asked after a page answered: the first call is what settles the era. */
  readonly modern: () => boolean;
  readonly refused: (reason: string, failure: McpRemoteFailure) => McpRemoteRefusedError;
}

export async function listRemoteTools(input: RemoteListInput): Promise<RemoteToolList> {
  const tools: RemoteTool[] = [];
  const owed: RemoteToolList['owed'] = new Map();
  const budget: ListBudget = { left: input.maxBytes, pages: 0 };
  let cursor: string | undefined;
  // Paged; bounded so a server that loops its cursor cannot hold the boot forever — and a list
  // still unfinished at the bound is refused, never handed back as if it were whole.
  for (; budget.pages < MAX_TOOL_PAGES; budget.pages += 1) {
    const result = await input.page(cursor, budget);
    for (const raw of Array.isArray(result['tools']) ? result['tools'] : []) {
      if (!isJsonObject(raw) || typeof raw['name'] !== 'string') continue;
      const tool = remoteTool(raw);
      if (!input.modern()) tools.push(tool);
      else if (usable(input.server, tool, owed)) tools.push(tool);
    }
    cursor = typeof result['nextCursor'] === 'string' ? result['nextCursor'] : undefined;
    if (cursor === undefined) return { tools, owed };
  }
  throw input.refused(
    `paged past ${String(MAX_TOOL_PAGES)} tools/list pages without an end`,
    'malformed',
  );
}

/**
 * Whether a listed tool can be called: over modern HTTP one whose `x-mcp-header` annotations are
 * illegal MUST be left out of the list, and the rest stay. Says so in the log, by name. What a
 * usable one owes goes into `owed`.
 */
function usable(server: string, tool: RemoteTool, owed: RemoteToolList['owed']): boolean {
  const read = paramHeadersOf(tool.inputSchema);
  if ('headers' in read) {
    owed.set(tool.name, read.headers);
    return true;
  }
  // Listed at boot or from a script there is no request, and a tool missing in silence is a puzzle.
  (tryUseContext()?.logger ?? logger).warn('mcp.remote.tool_excluded', {
    server,
    tool: tool.name,
    reason: read.invalid,
  });
  return false;
}

function remoteTool(raw: Record<string, unknown>): RemoteTool {
  const annotations = isJsonObject(raw['annotations']) ? raw['annotations'] : {};
  return {
    name: String(raw['name']),
    description: typeof raw['description'] === 'string' ? raw['description'] : '',
    inputSchema: isJsonObject(raw['inputSchema']) ? raw['inputSchema'] : { type: 'object' },
    readOnlyHint: annotations['readOnlyHint'] === true,
  };
}
