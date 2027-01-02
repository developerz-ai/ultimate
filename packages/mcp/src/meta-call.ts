// A META caller's `tools/call`: the meta tools, and the refusal of a grouped tool called by its
// flat name; the split surface's dispatchers continue in `meta-split-call.ts`. Split from
// `server.ts` for the size ceiling only — it holds no gate of its own: every call it runs goes back
// through the server's `resolve` → `dispatch`, the flat path.

import { OUTLINES, outlineOf, renderCatalog } from './meta-catalog-render';
import { META_UNKNOWN_FIX } from './meta-errors';
import type { MetaHost } from './meta-host';
import { nearestAddresses, notLocated, resolveAddressed } from './meta-host';
import { splitCall, withTenant } from './meta-split-call';
import { DESCRIBE_RESOURCE, describedOf, LIST_RESOURCES, type MetaSurface } from './meta-surface';
import type { AnyMcpTool, McpCaller, McpToolResult } from './registry';
import { jsonResult, schemasReady, textResult } from './registry';
import { lateFault } from './tool-thrown';
import { validateArgs } from './validate-args';
import type { JsonRpcId, JsonRpcResponse } from './wire';
import { errorResponse, METHOD_NOT_FOUND, resultResponse } from './wire';

export type { MetaHost } from './meta-host';

export interface MetaRequest {
  readonly id: JsonRpcId;
  readonly name: string;
  readonly rawArgs: unknown;
  readonly caller: McpCaller;
  /** Aborts when the caller cancels this call. */
  readonly signal?: AbortSignal | undefined;
}

/** The characters an answer puts in front of the model. */
const lengthOf = ({ content }: McpToolResult): number =>
  content.reduce((sum, block) => sum + (block.type === 'text' ? block.text.length : 0), 0);

/** `undefined` hands an ungrouped tool (`docs`, `whoami`) to the flat path. */
export async function metaCall(
  host: MetaHost,
  meta: MetaSurface,
  request: MetaRequest,
): Promise<JsonRpcResponse | undefined> {
  const { id, name, caller, signal } = request;
  const surface = meta.surfaceFor(caller) === 'meta-split' ? 'meta-split' : 'meta';
  const entry = meta.entries(surface).find((tool) => tool.name === name);
  if (entry === undefined) {
    return meta.isGrouped(name) ? host.notFound(id, name, caller, META_UNKNOWN_FIX) : undefined;
  }
  const args = validateArgs(entry.inputSchema, request.rawArgs ?? {});
  if (!args.ok) {
    return host.dispatch(id, name, { kind: 'invalid-args', name, issues: args.issues }, caller);
  }
  const { catalogDetail, describeMaxChars } = host.voice;
  const refusedLate = async (shown: readonly AnyMcpTool[]) => {
    try {
      await schemasReady(shown);
      return undefined;
    } catch (thrown) {
      return host.refuse(id, name, thrown, caller);
    }
  };
  if (name === LIST_RESOURCES) {
    const late = catalogDetail === 'compact' ? undefined : await refusedLate(meta.late(caller));
    if (late !== undefined) return late;
    host.audit.toolCall({ tool: name, outcome: 'ok', caller });
    return resultResponse(
      id,
      textResult(renderCatalog(meta.listResources(caller), surface, catalogDetail)),
    );
  }
  if (name === DESCRIBE_RESOURCE) {
    const names = args.value['resources'] as readonly string[];
    const only = args.value['actions'] as readonly string[] | undefined;
    const chosen = meta.select(names, caller, only);
    if (!chosen.ok) {
      const asked =
        chosen.kind === 'action'
          ? { resource: names[0] ?? '', action: chosen.name }
          : { resource: chosen.name };
      const unreached = host.unreached(id, name, caller, () =>
        nearestAddresses(meta.listResources(caller), asked),
      );
      if (unreached !== undefined) return unreached;
      // Absent and hidden are one answer, with no `data`, exactly as for a tool.
      host.audit.toolCall({ tool: name, outcome: 'hidden', caller, code: 'X_MCP_TOOL_UNKNOWN' });
      return errorResponse(
        id,
        METHOD_NOT_FOUND,
        `${chosen.kind} not found: ${chosen.name} — ${META_UNKNOWN_FIX}`,
      );
    }
    const late = await refusedLate(chosen.selected.flatMap(({ tools }) => tools));
    if (late !== undefined) return late;
    host.audit.toolCall({ tool: name, outcome: 'ok', caller });
    const resources = describedOf(chosen.selected);
    let answer = jsonResult({ resources });
    if (describeMaxChars !== undefined && (only ?? []).length === 0) {
      const sent = withTenant({}, host.tools.tenantArg, caller.tenant);
      for (const detail of OUTLINES) {
        if (lengthOf(answer) <= describeMaxChars) break;
        answer = jsonResult(outlineOf(resources, detail, sent));
      }
    }
    return resultResponse(id, answer);
  }
  if (surface === 'meta-split')
    return splitCall(host, meta, { id, name, caller, signal, args: args.value });
  // `manage_resource`: address → the SAME resolve and dispatch a flat call takes, audited under
  // the tool it reached. Visibility first (a hidden pair is an absent pair), then the shared
  // resolver's scope → args (`resolveAddressed`).
  const resource = args.value['resource'] as string;
  const action = args.value['action'] as string;
  const tool = meta.locate(resource, action, caller);
  if (tool === undefined) return notLocated(host, meta, id, { resource, action }, caller);
  const late = await lateFault(tool, caller);
  if (late !== undefined) return host.refuse(id, action, late.thrown, caller);
  return host.dispatch(
    id,
    action,
    resolveAddressed(host, tool, args.value['params'] ?? {}, caller),
    caller,
  );
}
