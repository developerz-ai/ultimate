// The per-caller catalog: what `tools/list` and `tools/call` read for ONE request, resolved per
// request (never cached) and laid over the boot catalog, which is read through and never copied, as
// a `ToolRegistry` and meta surface of its own, so every gate runs unchanged.
//
// The merge is made once for an answer its source declares `settled`; it holds no caller. A failure
// fails the request (`X_MCP_CATALOG_*`), and neither it nor the answer it refused is kept.
//
// Never a smaller catalog, never one name twice. `listedTools` is what one view shows one caller.

import type { ErrorAudience } from '@ultimat3/core';
import { fixFor, isJsonObject, logger, spellFix, stringField } from '@ultimat3/core';
import type { McpCatalogNameSource } from './catalog-errors';
import { McpCatalogToolDuplicateError, McpCatalogUnresolvedError } from './catalog-errors';
import { hangUpOf, reportServerFault } from './failure-report';
import { asFrameworkError, forAudience } from './framework-error';
import type { McpSplitOptions } from './meta-split-options';
import type { McpResourceGroups, McpSurfaceOption } from './meta-surface';
import { META_TOOL_NAMES, MetaSurface } from './meta-surface';
import type { AnyMcpTool, McpCaller, ToolListEntry } from './registry';
import { schemasReady, ToolRegistry } from './registry';
import type { McpTenant } from './tenant';
import { assertArgFree, LIST_TENANTS, withTenantArg } from './tenant';
import { raising } from './tool-thrown';
import type { JsonRpcId, JsonRpcResponse } from './wire';
import { errorResponse, INTERNAL_ERROR, resultResponse } from './wire';

/** What a catalog source answers for one caller: tools, and — on a meta server — their resources. */
export interface McpResolvedCatalog {
  readonly tools: readonly AnyMcpTool[];
  /** Resources for `list_resources`, beside the boot `groups:` — never one of the same name. */
  readonly groups?: McpResourceGroups | undefined;
}

const SETTLED = new WeakMap<McpResolvedCatalog, () => void>();

/**
 * Marks `resolved` as an answer that never changes: its source hands over this very object only for
 * these tools and groups, and copied both. Any other answer is merged again on every request.
 * `merged` is told once its view is made, so a source keeps no answer the merge refuses.
 */
export function settled(resolved: McpResolvedCatalog, merged: () => void): McpResolvedCatalog {
  const fixed = Object.freeze({ ...resolved, tools: Object.freeze([...resolved.tools]) });
  SETTLED.set(fixed, merged);
  return fixed;
}

/** What to call once `resolved` is merged; `undefined` for an answer its source did not settle. */
export const onMerged = (resolved: McpResolvedCatalog): (() => void) | undefined =>
  SETTLED.get(resolved);

/** `defineAppMcp({ catalog })`, already checked there (`runtimeTool()` only, scopes, confirmations). */
export type McpCatalogSource = (caller: McpCaller) => Promise<McpResolvedCatalog>;

/** The registry and meta surface one request reads. */
export interface CatalogView {
  readonly tools: ToolRegistry;
  readonly meta: MetaSurface | undefined;
}

export type CatalogAnswer =
  | { readonly ok: true; readonly view: CatalogView }
  | {
      readonly ok: false;
      readonly error: McpCatalogToolDuplicateError | McpCatalogUnresolvedError;
    };

/**
 * This server's merged view of each settled answer, for as long as its source keeps the answer, and
 * over how many static tools: one registered since may take a name of the set, so it is merged again.
 */
export type MergedViews = WeakMap<
  McpResolvedCatalog,
  { readonly view: CatalogView; readonly statics: number }
>;

/** What `McpServer` reads per request beyond its boot catalog. */
export interface PerCall {
  readonly catalog?: McpCatalogSource | undefined;
  readonly tenant?: McpTenant | undefined;
  /** The declaration a `'flat'` server holds a resolved catalog to: it has no meta surface to ask. */
  readonly surface?: McpSurfaceOption | undefined;
  readonly split?: McpSplitOptions | undefined;
  readonly views: MergedViews;
}

export interface CatalogRefused {
  readonly error: McpCatalogToolDuplicateError | McpCatalogUnresolvedError;
}

/** What a call says of it: a resolver cut short by the caller's hang-up is that, and no catalog's fault. */
export const thrownOf = ({ error }: CatalogRefused): unknown =>
  hangUpOf(error.sourceError) === undefined ? error : error.sourceError;

/** The boot view when there is no catalog source, else this caller's merged one, or its refusal. */
export async function viewOf(
  perCall: PerCall | undefined,
  boot: CatalogView,
  caller: McpCaller,
): Promise<CatalogView | CatalogRefused> {
  if (perCall?.catalog === undefined) return boot;
  const answer = await catalogFor(
    {
      view: boot,
      surface: perCall.surface,
      split: perCall.split,
      source: perCall.catalog,
      tenantArg: perCall.tenant?.arg,
      views: perCall.views,
    },
    caller,
  );
  return answer.ok ? answer.view : { error: answer.error };
}

/**
 * `tools/list` when the catalog cannot be served: one `-32603` with `{ code, cause, fix }` attached
 * — a 5xx, so a `'caller'` audience reads the hidden cause. `tools/call` renders it as a result, and
 * its audit reports it; a list has no audit line, so it is reported here.
 */
function catalogRefusal(
  id: JsonRpcId,
  error: McpCatalogToolDuplicateError | McpCatalogUnresolvedError,
  audience: ErrorAudience,
  caller: McpCaller,
): JsonRpcResponse {
  // The resolver's own throw is asked: the wrapper's code would hide that the caller hung up.
  const left = hangUpOf(error.sourceError);
  if (left === undefined) {
    reportServerFault({ error }, { method: 'tools/list', caller, code: error.code, subject: {} });
  }
  // Always framework-shaped — these are our own classes; the fallback only satisfies the type.
  const shown = forAudience(
    asFrameworkError(error) ?? {
      code: error.code,
      title: error.title,
      cause: error.cause,
      fix: error.fix,
    },
    audience,
  );
  const fix = spellFix(fixFor(shown, audience));
  const answer = errorResponse(id, INTERNAL_ERROR, `tool catalog unavailable — ${fix}`, {
    code: shown.code,
    cause: shown.cause,
    fix,
    ...(shown.docs === undefined ? {} : { docs: shown.docs }),
  });
  return left === undefined ? answer : raising(answer, left);
}

export interface CatalogBoot {
  /** The boot tools (with `list_tenants`) and their meta surface, which every resolved view shares. */
  readonly view: CatalogView;
  readonly surface: McpSurfaceOption | undefined;
  /** The app's `split:`, so a resolved view's dispatchers are the boot ones. */
  readonly split?: McpSplitOptions | undefined;
  readonly source: McpCatalogSource;
  /** `tenant.arg`, which no runtime tool may declare either. */
  readonly tenantArg: string | undefined;
  readonly views: MergedViews;
}

/** Resolve `boot.source` for this caller and merge it, or the refusal — logged once, here. */
export async function catalogFor(boot: CatalogBoot, caller: McpCaller): Promise<CatalogAnswer> {
  try {
    const resolved = await boot.source(caller);
    const statics = boot.view.tools.size;
    const known = boot.views.get(resolved);
    if (known?.statics === statics) return { ok: true, view: known.view };
    const view = merge(boot, resolved);
    const merged = onMerged(resolved);
    if (merged !== undefined) {
      boot.views.set(resolved, { view, statics });
      merged();
    }
    return { ok: true, view };
  } catch (thrown) {
    const error =
      thrown instanceof McpCatalogToolDuplicateError || thrown instanceof McpCatalogUnresolvedError
        ? thrown
        : McpCatalogUnresolvedError.threw(thrown);
    logger.error('mcp.catalog.unresolved', {
      surface: 'mcp',
      code: error.code,
      cause: error.cause,
      actor: caller.actor.id,
      ...(caller.tenant === undefined ? {} : { tenant: caller.tenant }),
    });
    return { ok: false, error };
  }
}

function merge(boot: CatalogBoot, resolved: McpResolvedCatalog): CatalogView {
  if (!isJsonObject(resolved) || !Array.isArray(resolved.tools)) {
    throw new McpCatalogUnresolvedError({
      cause: 'the catalog resolver answered something other than { tools: [...] }',
    });
  }
  // Built with the reserved name, as the boot registry is: `params` reaches `resolve` through the
  // meta dispatchers without passing `tenantStep`.
  const tools = new ToolRegistry(boot.tenantArg, boot.view.tools);
  const held = resolved.tools.map((tool) => argHeld(boot.tenantArg, tool));
  for (const tool of held) {
    const first = takenBy(tool.name, boot.view.tools, tools);
    if (first !== undefined) {
      throw new McpCatalogToolDuplicateError({ name: tool.name, kind: 'tool', first });
    }
    tools.register(tool);
    // A late one at each call (`argHeld`): here it would refuse the whole catalog, once it has been read.
    if (boot.tenantArg !== undefined && tool.schemaReady === undefined) {
      refused(() => assertArgFree(boot.tenantArg ?? '', tool));
    }
  }
  return { tools, meta: metaOf(boot, { ...resolved, tools: held }) };
}

/** A late schema is held to the tenant argument when it is there, as any other is at the merge. */
function argHeld(arg: string | undefined, tool: AnyMcpTool): AnyMcpTool {
  const ready = tool.schemaReady;
  if (arg === undefined || ready === undefined) return tool;
  return {
    ...tool,
    async schemaReady() {
      await ready();
      refused(() => assertArgFree(arg, tool));
    },
  };
}

/**
 * Who answers `name` already: a meta tool, reserved whatever the surface (a surface function may
 * serve them to the next caller), a static tool or `list_tenants`, or this catalog itself.
 */
function takenBy(
  name: string,
  boot: ToolRegistry,
  merged: ToolRegistry,
): McpCatalogNameSource | undefined {
  if (META_TOOL_NAMES.includes(name)) return 'a meta tool';
  if (boot.get(name) !== undefined) return name === LIST_TENANTS ? 'list_tenants' : 'tools:';
  return merged.get(name) === undefined ? undefined : 'catalog';
}

/** The resolved groups over the boot ones, held to every boot check `MetaSurface.build` makes. */
function metaOf(boot: CatalogBoot, resolved: McpResolvedCatalog): MetaSurface | undefined {
  const { groups, tools } = resolved;
  const meta = boot.view.meta;
  // A flat server: `build` refuses groups no caller would see, and builds nothing.
  if (meta === undefined) {
    const { surface, split } = boot;
    return refused(() => MetaSurface.build({ surface, groups, tools, split }));
  }
  for (const name of Object.keys(groups ?? {})) {
    if (meta.hasResource(name)) {
      throw new McpCatalogToolDuplicateError({ name, kind: 'resource', first: 'groups:' });
    }
  }
  return refused(() => meta.over({ groups, tools }));
}

/**
 * A boot refusal (`X_MCP_GROUP_UNKNOWN`, `X_MCP_EFFECT_UNDECLARED`, `X_MCP_TENANT_INVALID`…) met at
 * request time is this catalog's refusal, naming the boot code it failed.
 */
function refused<T>(check: () => T): T {
  try {
    return check();
  } catch (thrown) {
    const code = stringField(thrown, 'code') ?? 'a check';
    throw new McpCatalogUnresolvedError({
      cause: `the resolved catalog fails ${code}: ${stringField(thrown, 'cause') ?? ''}`,
      sourceError: thrown,
    });
  }
}

/** `meta` when this caller is served it, else `undefined` — one rule for the boot and a resolved view. */
export function metaServed(
  meta: MetaSurface | undefined,
  caller: McpCaller,
): MetaSurface | undefined {
  return meta !== undefined && meta.surfaceFor(caller) !== 'flat' ? meta : undefined;
}

/** `tools/list` for a request: the late schemas it shows are asked for first, or it is refused. */
export async function toolsListed(
  id: JsonRpcId,
  perCall: PerCall | undefined,
  boot: CatalogView,
  audience: ErrorAudience,
  caller: McpCaller,
): Promise<JsonRpcResponse> {
  const view = await viewOf(perCall, boot, caller);
  if ('error' in view) return catalogRefusal(id, view.error, audience, caller);
  const meta = metaServed(view.meta, caller);
  try {
    await schemasReady(
      view.tools.late(caller).filter((tool) => meta?.isGrouped(tool.name) !== true),
    );
  } catch (thrown) {
    if (!(thrown instanceof McpCatalogUnresolvedError)) throw thrown;
    return catalogRefusal(id, thrown, audience, caller);
  }
  return resultResponse(id, { tools: listedTools(view, perCall?.tenant, caller) });
}

export function listedTools(
  view: CatalogView,
  tenant: McpTenant | undefined,
  caller: McpCaller,
): readonly ToolListEntry[] {
  const flat = view.tools.list(caller);
  const meta = metaServed(view.meta, caller);
  const withArg = (entries: readonly ToolListEntry[]) =>
    tenant === undefined ? entries : withTenantArg(entries, tenant);
  if (meta === undefined) return withArg(flat);
  // Constant: the meta tools plus whatever the app left ungrouped (`docs`, `whoami`).
  const entries = meta.entries(meta.surfaceFor(caller) === 'meta' ? 'meta' : 'meta-split');
  return withArg(
    [...flat.filter((tool) => !meta.isGrouped(tool.name)), ...entries].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    ),
  );
}
