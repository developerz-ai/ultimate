// `read_resource` / `write_resource` / `delete_resource` on a `'meta-split'` surface: locate (the
// visibility gate) → the tool its effect names, else `X_MCP_WRONG_TOOL` → the shared resolver →
// for `delete_resource`, preview unless `live: true`, and commit only with `confirmed_by_user:
// true` → the server's `dispatch`. Every call that runs goes through the flat path's one dispatch.
//
// `delete_resource` is the STRICTER door, so it also takes a write, and a read the app's
// `stricter` hook demands it for (`meta-split-options.ts`). The other two are never widened.
// A call that locates nothing answers the hidden not-found, unless the app's `miss` hook throws; a
// preview or a confirmation prompt answers in the tool's place, unless its `previewing` hook does.

import { isJsonObject } from '@ultimat3/core';
import { McpUserConfirmationRequiredError, McpWrongToolError } from './meta-errors';
import type { MetaHost } from './meta-host';
import { notLocated, resolveAddressed } from './meta-host';
import { DELETE_RESOURCE, effectOf, toolForEffect } from './meta-split';
import type { McpSplitCall } from './meta-split-options';
import {
  commitParamsOf,
  demandsStricter,
  fieldsOf,
  missRefusal,
  previewRefusal,
} from './meta-split-options';
import type { MetaSurface } from './meta-surface';
import { schemaOf } from './meta-surface';
import type { AnyMcpTool, McpCaller, ToolArgs } from './registry';
import { previewResult } from './result-json';
import { isUnread } from './runtime-schema';
import { admitted, lateFault } from './tool-thrown';
import type { JsonRpcId, JsonRpcResponse } from './wire';
import { resultResponse } from './wire';

/** The tool-level arguments of `delete_resource`, accepted top-level or (where models put them) in `params`. */
const LIVE = 'live';
const CONFIRMED = 'confirmed_by_user';

export interface SplitRequest {
  readonly id: JsonRpcId;
  /** The dispatcher called: `read_resource`, `write_resource` or `delete_resource`. */
  readonly name: string;
  readonly caller: McpCaller;
  /** The envelope, already validated against the dispatcher's own schema. */
  readonly args: ToolArgs;
  /** The call's cancellation, which each hook reads as `useContext().signal`. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * Top-level arguments as the caller sent them, tenant included: on a tenant-scoped server
 * `tenantStep` strips `tenant.arg` before any door reads the call, so the value it resolved is said
 * again under it. Every refusal here that spells a call takes its arguments through this.
 */
export const withTenant = (
  args: ToolArgs,
  arg: string | undefined,
  tenant: string | undefined,
): Readonly<Record<string, unknown>> =>
  arg === undefined || tenant === undefined ? args : { [arg]: tenant, ...args };

export async function splitCall(
  host: MetaHost,
  meta: MetaSurface,
  request: SplitRequest,
): Promise<JsonRpcResponse> {
  const { id, name, args, signal } = request;
  const resource = args['resource'] as string;
  const action = args['action'] as string;
  // The door rides on the caller from here on, so every audit entry of this call names it and a
  // handler can read the envelope's declared fields — which are never part of the action input.
  const door = { tool: name, fields: fieldsOf(meta.split, name, args) };
  const caller: McpCaller = { ...request.caller, door };
  const params = isJsonObject(args['params']) ? args['params'] : {};
  const tool = meta.locate(resource, action, caller);
  if (tool === undefined) {
    const asked = { caller, tool: name, resource, action, params };
    const missed = await missRefusal(meta.split, asked, signal);
    return missed === undefined
      ? notLocated(host, meta, id, { resource, action }, caller)
      : host.refuse(id, action, missed.thrown, caller);
  }
  // `assertEffects` refused an undeclared write at boot, so `effectOf` answers for a served tool.
  const effect = effectOf(tool) ?? 'delete';
  const useTool = toolForEffect(effect);
  const hooked = meta.split?.stricter !== undefined;
  const misdirected = name === DELETE_RESOURCE ? effect === 'read' && !hooked : useTool !== name;
  const wrongTool = (use: string, demanded = false): JsonRpcResponse =>
    // Visibility already passed, and the effect is what `list_resources` shows this caller: the
    // refusal names nothing the catalog did not.
    host.refuse(
      id,
      action,
      new McpWrongToolError({
        resource,
        action,
        called: name,
        useTool: use,
        demanded,
        fields: withTenant(fieldsOf(meta.split, use, args), host.tools.tenantArg, caller.tenant),
        leaves: use === DELETE_RESOURCE || isUnread(tool.inputSchema) ? [] : flagsIn(params, tool),
      }),
      caller,
    );
  // Before its schema is asked for: the call is not for this tool, whatever that one takes.
  if (misdirected) return wrongTool(useTool);
  const late = await lateFault(tool, caller);
  if (late !== undefined) return host.refuse(id, action, late.thrown, caller);
  /** The call as both hooks are asked about it. */
  const asking = (valid: ToolArgs): McpSplitCall => ({
    caller,
    tool: name,
    resource,
    action,
    effect,
    params: valid,
    fields: door.fields,
  });
  /** Whether the app sends THIS call to `delete_resource`; its throw is the call's refusal. */
  const demanded = async (valid: ToolArgs): Promise<boolean | JsonRpcResponse> => {
    try {
      return await demandsStricter(meta.split, asking(valid), signal);
    } catch (thrown) {
      return host.refuse(id, action, thrown, caller);
    }
  };
  if (name !== DELETE_RESOURCE) {
    const resolved = resolveAddressed(host, tool, params, caller);
    if (!hooked || resolved.kind !== 'ok') return host.dispatch(id, action, resolved, caller);
    // The hook is asked only about a call that would otherwise run: in scope, valid, admitted.
    const refused = admitted(tool, caller);
    if (refused !== undefined) return host.refuse(id, action, refused, caller);
    const stricter = await demanded(resolved.args);
    if (typeof stricter !== 'boolean') return stricter;
    return stricter
      ? wrongTool(DELETE_RESOURCE, true)
      : host.dispatch(id, action, resolved, caller);
  }
  // The stricter door: a delete's own, a write's whenever it is sent here, and a read's only when
  // the app demands it for this call — a read nobody gated has one door, `read_resource`.
  const lifted = liftToolArgs(args, params, tool);
  const resolved = resolveAddressed(host, tool, lifted.params, caller);
  if (resolved.kind !== 'ok') return host.dispatch(id, action, resolved, caller);
  // The policy's actor half before any preview or confirmation prompt: a caller who may never run
  // this gets the denial, never an answer that rehearses the call.
  const refused = admitted(tool, caller);
  if (refused !== undefined) return host.refuse(id, action, refused, caller);
  if (effect === 'read') {
    const stricter = await demanded(resolved.args);
    if (typeof stricter !== 'boolean') return stricter;
    if (!stricter) return wrongTool(useTool);
  }
  const unconfirmed = lifted.live && lifted.confirmed !== true;
  // The framework answers the next two in the tool's place, so the app may refuse first: no user is
  // asked to approve a call that never runs. An action that declares `live` refuses in its own preview.
  if ((unconfirmed || !lifted.live) && !lifted.ownsPreview) {
    const never = await previewRefusal(meta.split, asking(resolved.args), signal);
    if (never !== undefined) return host.refuse(id, action, never.thrown, caller);
  }
  // An action that declares `live` authors its own preview: it is handed `live: false` and runs.
  if (!unconfirmed && (lifted.live || lifted.ownsPreview)) {
    return host.dispatch(id, action, resolved, caller);
  }
  let needs: Readonly<Record<string, string>>;
  try {
    needs = await commitParamsOf(meta.split, asking(resolved.args), signal);
  } catch (thrown) {
    return host.refuse(id, action, thrown, caller);
  }
  if (unconfirmed) {
    return host.refuse(
      id,
      action,
      new McpUserConfirmationRequiredError({
        resource,
        action,
        params: lifted.params,
        needs,
        // Every other top-level argument the caller sent: the dispatcher's declared envelope fields,
        // and the tenant, which `tenantStep` stripped before this door saw the call (#1727).
        extra: withTenant(args, host.tools.tenantArg, caller.tenant),
        // Asked of the params as SENT: `lifted` drops the flag for a tool that does not declare it.
        nestedApproval: Object.hasOwn(params, CONFIRMED),
      }),
      caller,
    );
  }
  // A nested approval is read before the top-level one, so a `false` the caller sent there would
  // refuse the very call this tells it to send: then, and where the app adds a param, the params are
  // said too, whole, so that `commit_with` can be laid over the call as it is given.
  const nested = [LIVE, CONFIRMED].some((flag) => Object.hasOwn(params, flag));
  const approval = Object.hasOwn(resolved.args, CONFIRMED) ? { [CONFIRMED]: true } : {};
  const committed =
    nested || Object.keys(needs).length > 0
      ? { params: { ...resolved.args, ...needs, ...approval } }
      : {};
  const preview = previewResult({
    preview: true,
    ran: false,
    resource,
    action,
    params: resolved.args,
    commit_with: { live: true, [CONFIRMED]: true, ...committed },
  });
  host.audit.toolCall({
    tool: action,
    outcome: preview.isError === true ? 'failed' : 'previewed',
    caller,
  });
  return resultResponse(id, preview);
}

/** The dispatcher's flags in `params` that only `delete_resource` takes out: elsewhere, unknown input. */
const flagsIn = (params: Readonly<Record<string, unknown>>, tool: AnyMcpTool): readonly string[] =>
  [LIVE, CONFIRMED].filter(
    (flag) => Object.hasOwn(params, flag) && !Object.hasOwn(schemaOf(tool).properties ?? {}, flag),
  );

interface Lifted {
  readonly params: Readonly<Record<string, unknown>>;
  readonly live: boolean;
  readonly confirmed: unknown;
  /** The action's own input declares `live`, so the preview is the action's to answer. */
  readonly ownsPreview: boolean;
}

/**
 * `live` and `confirmed_by_user` are the dispatcher's, not the action's: read top-level or from
 * `params` (nested wins, the precedence every other argument has) and removed from what the action
 * is handed — except `live` for an action whose own input declares it, which is then always
 * handed an explicit boolean so its preview branch never depends on its own default.
 */
function liftToolArgs(
  args: ToolArgs,
  params: Readonly<Record<string, unknown>>,
  tool: AnyMcpTool,
): Lifted {
  const declared = schemaOf(tool).properties ?? {};
  const ownsPreview = Object.hasOwn(declared, LIVE);
  // Nested wins, ALWAYS — a declared field too: a nested `confirmed_by_user: false` beside a
  // top-level `true` is a refusal, and reading the top level there would commit anyway.
  const pick = (key: string): unknown => (Object.hasOwn(params, key) ? params[key] : args[key]);
  const live = pick(LIVE) === true;
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if ((key === LIVE || key === CONFIRMED) && !Object.hasOwn(declared, key)) continue;
    Object.defineProperty(rest, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (ownsPreview) rest[LIVE] = live;
  return { params: rest, live, confirmed: pick(CONFIRMED), ownsPreview };
}
