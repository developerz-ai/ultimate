// The answer, under `notFound: 'result'`, to a call whose tool exists and whose arguments reach
// nothing: a tenant, a resource or an action that is absent, or hidden from this caller. The words
// are the same for every one of those, and the names suggested come from `list_resources`' own rows
// for this caller, so the answer holds nothing that caller could not have read there.

import { nearestName, UltimateError } from '@ultimat3/core';
import type { MetaResource } from './meta-surface';
import { LIST_RESOURCES } from './meta-surface';
import type { McpTenant } from './tenant';
import { tenantLister } from './tenant-discover';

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
