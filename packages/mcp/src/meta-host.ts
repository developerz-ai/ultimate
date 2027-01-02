// The server's half of a meta dispatch, handed to `meta-call.ts` and `meta-split-call.ts` so neither
// can grow a second path: its `dispatch` IS the flat `tools/call`'s resolve → run → audit.
//
// And the answer, under `notFound: 'result'`, to a call whose tool exists and whose arguments reach
// nothing: a tenant, a resource or an action that is absent, or hidden from this caller. The words
// are the same for every one of those, and the names suggested come from `list_resources`' own rows
// for this caller, so the answer holds nothing that caller could not have read there.

import { nearestName, UltimateError } from '@ultimat3/core';
import type { McpAuditor } from './audit-hook';
import { META_UNKNOWN_FIX } from './meta-errors';
import type { MetaResource, MetaSurface } from './meta-surface';
import { LIST_RESOURCES, schemaOf } from './meta-surface';
import type { AnyMcpTool, McpCaller, ToolRegistry, ToolResolution } from './registry';
import type { McpServerVoice } from './server-voice';
import type { McpTenant } from './tenant';
import { tenantLister } from './tenant-discover';
import { validateArgs } from './validate-args';
import type { JsonRpcId, JsonRpcResponse } from './wire';

/** The server's own two steps, handed in so this file cannot grow a second path. */
export interface MetaHost {
  readonly tools: ToolRegistry;
  readonly audit: McpAuditor;
  /** What the app chose for the sizes of its catalog. */
  readonly voice: Pick<McpServerVoice, 'catalogDetail' | 'describeMaxChars'>;
  dispatch(
    id: JsonRpcId,
    name: string,
    resolved: ToolResolution,
    caller: McpCaller,
  ): Promise<JsonRpcResponse>;
  notFound(id: JsonRpcId, name: string, caller: McpCaller, fix: string): JsonRpcResponse;
  /**
   * The same outcome under `notFound: 'result'`, for a door whose arguments reach nothing; `undefined`
   * where the app did not ask for it. `nearest` is asked only then, and of this caller's catalog.
   */
  unreached(
    id: JsonRpcId,
    name: string,
    caller: McpCaller,
    nearest: () => readonly McpAddress[],
  ): JsonRpcResponse | undefined;
  /** A coded refusal rendered and audited exactly as a thrown one — `tool-thrown.ts`. */
  refuse(id: JsonRpcId, name: string, error: unknown, caller: McpCaller): JsonRpcResponse;
}

/**
 * The shared resolver's scope → args for a tool a dispatcher located, with a list whitelist's
 * issues REPLACING the tool schema's: both are pure checks with nothing run between them, so which
 * is evaluated first is invisible — the answer names the whitelist, which is the contract
 * `describe_resource` published.
 */
export function resolveAddressed(
  host: MetaHost,
  tool: AnyMcpTool,
  input: unknown,
  caller: McpCaller,
): ToolResolution {
  const resolved = host.tools.resolve(tool.name, input, caller);
  if (resolved.kind === 'scope-denied' || resolved.kind === 'not-found') return resolved;
  const listed = validateArgs(schemaOf(tool), input);
  return listed.ok
    ? resolved
    : { kind: 'invalid-args', name: tool.name, issues: listed.issues, tool };
}

/**
 * A dispatcher's `{ resource, action }` that is no visible member: one answer for absent and hidden,
 * the app's choice which (`notFound`).
 */
export function notLocated(
  host: MetaHost,
  meta: MetaSurface,
  id: JsonRpcId,
  asked: { readonly resource: string; readonly action: string },
  caller: McpCaller,
): JsonRpcResponse {
  return (
    host.unreached(id, asked.action, caller, () =>
      nearestAddresses(meta.listResources(caller), asked),
    ) ?? host.notFound(id, asked.action, caller, META_UNKNOWN_FIX)
  );
}

/** What a door's arguments name. Without `action`: a resource asked of `describe_resource`. */
export interface McpAddress {
  readonly resource: string;
  readonly action?: string;
}

const MAX_SUGGESTED = 3;

/** `search_issues` of `github.search_issues`: models drop the part an app puts in front. */
const lastPart = (name: string): string => name.slice(name.lastIndexOf('.') + 1);

/**
 * The visible addresses a mistyped one most likely meant, or none. `visible` is what
 * `listResources(caller)` answered: this never sees that anything else exists.
 */
export function nearestAddresses(
  visible: readonly MetaResource[],
  asked: McpAddress,
): readonly McpAddress[] {
  const names = visible.map((resource) => resource.name);
  const near = names.includes(asked.resource) ? asked.resource : nearestName(asked.resource, names);
  const { action } = asked;
  if (action === undefined) return near === undefined ? [] : [{ resource: near }];
  const all = visible.flatMap(({ name, actions }) =>
    actions.map((entry) => ({ resource: name, action: entry.name })),
  );
  const exact = all.filter((entry) => entry.action === action);
  if (exact.length > 0) return exact.slice(0, MAX_SUGGESTED);
  const part = lastPart(action);
  for (const pool of [all.filter((entry) => entry.resource === near), all]) {
    const close =
      nearestName(
        action,
        pool.map((entry) => entry.action),
      ) ?? '';
    const closePart =
      nearestName(
        part,
        pool.map((entry) => lastPart(entry.action)),
      ) ?? '';
    for (const found of [
      pool.filter((entry) => lastPart(entry.action) === part),
      pool.filter((entry) => entry.action === close),
      pool.filter((entry) => lastPart(entry.action) === closePart),
    ]) {
      if (found.length > 0) return found.slice(0, MAX_SUGGESTED);
    }
  }
  return [];
}

/** `X_MCP_TOOL_UNKNOWN` for a name in a call's arguments, in words that say the same of every miss. */
export class McpUnreachedError extends UltimateError {
  constructor(input: {
    readonly tenant: McpTenant | undefined;
    /** The caller reaches tools through the meta doors, not by name. */
    readonly doors: boolean;
    readonly nearest: readonly McpAddress[];
  }) {
    const { tenant, doors, nearest } = input;
    const kinds = [
      ...(tenant === undefined ? [] : [tenant.arg]),
      ...(doors ? ['resource', 'action'] : ['tool']),
    ];
    const last = kinds.pop() ?? '';
    const named = kinds.length === 0 ? last : `${kinds.join(', ')} or ${last}`;
    const list = doors
      ? `${LIST_RESOURCES}({${tenant === undefined ? '' : ` ${tenant.arg} `}}) for ${tenant === undefined ? 'the' : 'its'} resources and actions`
      : 'tools/list for the tools';
    const where =
      tenant === undefined
        ? `Call ${list} this token reaches.`
        : `Call ${tenantLister(tenant)}({}) for every ${tenant.arg} this token reaches, and ${list}.`;
    const fix =
      nearest.length === 0
        ? `Do not retry this call. ${where}`
        : `Do not retry this call as it is. The nearest this token reaches: ${nearest.map((address) => JSON.stringify(address)).join(' or ')}. ${where}`;
    super({
      code: 'X_MCP_TOOL_UNKNOWN',
      cause: `no ${named} of that name is reachable with this token`,
      fix,
      callerFix: fix,
    });
  }
}
