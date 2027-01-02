// `defineAppMcp` — one call that makes a GENERATED app's own dashboard AI-first.
//
// The framework's dev server drives the framework. This is the other half: a user's app
// exposes its own actions and queries as MCP tools so the user's agents can drive the
// user's app. Same projection, same policies, same registry — an app gets a real MCP server
// for the price of `mcp: { expose: true }` on the primitives it already wrote.
//
// Deliberately one function: an app author should never have to know that `ToolRegistry`,
// `frameworkResources` and `mcpHttpRoute` exist.

import { noteToolNames } from '@ultimat3/action';
import type { ErrorAudience } from '@ultimat3/core';
import type { RequestFacts as McpRequestFacts, RateLimitStore } from '@ultimat3/http';
import { liveRateLimitStore } from '@ultimat3/http';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import type { McpCatalog } from './app-catalog';
import { appCatalogSource } from './app-catalog';
import type { AnyAppToolDefinition, AppTools } from './app-tool';
import { appToolPrimitives } from './app-tool';
import type { McpAuditHook } from './audit-hook';
import { withConfirmations } from './confirmation-gate';
import type { McpConfirmations } from './confirmations';
import { McpToolDuplicateError } from './errors';
import { exposedPrimitives } from './exposed';
import { toolsFrom, toolsListed } from './from-action';
import { noteIncluded } from './include-early';
import { jobStatusPrimitive } from './job-status-tool';
import { jobToolBrand } from './job-tool';
import type { McpCatalogDetail } from './meta-catalog-render';
import type { McpSplitOptions } from './meta-split-options';
import type { McpResourceGroups, McpSurfaceOption } from './meta-surface';
import type { McpOAuth } from './oauth-metadata';
import type { ListedPrimitive } from './projectable';
import { asProjectable } from './projectable';
import type { McpRecipe } from './recipes';
import { withRecipes } from './recipes-surface';
import type { DocsToolOptions, ExtraRecipes } from './recipes-tool';
import type { AnyMcpTool } from './registry';
import type { McpPrompt, McpResource } from './resources';
import { toPrompts } from './resources';
import type { McpScopes } from './scopes';
import { withScopes } from './scopes';
import type { McpServerInput } from './server';
import { type McpServer, mcpServer } from './server';
import type { McpInstructions, McpNotFound } from './server-voice';
import type { McpTenant } from './tenant';
import type { McpRateLimits, McpRouteDescriptor, ResolvedToken } from './transport-http';
import { mcpHttpRoute } from './transport-http';

/** Schema map behind the authored `tools` record; inferred per tool, never written by hand. */
export type AppToolSchemas = Readonly<Record<string, StandardSchemaV1>>;

export interface DefineAppMcpInput<TSchemas extends AppToolSchemas = AppToolSchemas> {
  /** Server identity the client shows the user. Defaults to the package name at boot. */
  readonly name?: string;
  readonly version?: string;
  /**
   * `'exposed'` projects every registered action and query that declared
   * `mcp: { expose: true }`, and quietly passes over the rest — that list is every primitive the
   * app registered, not one anyone wrote out. Additive: `actions`/`queries` below still work,
   * and an explicitly listed primitive wins over the registry's copy of the same name.
   */
  readonly include?: 'exposed';
  /**
   * Actions to project, as the app declared them: `actions: [publishPost]`. Naming one here IS
   * the request to expose it, so a listed action that never declared `mcp: { expose: true }` is
   * `X_MCP_TOOL_UNDECLARED` at boot rather than a tool missing from the catalog — exposure stays
   * declared next to the policy, never in this list.
   */
  readonly actions?: readonly ListedPrimitive[];
  /** Queries to project. Same rule, same error. */
  readonly queries?: readonly ListedPrimitive[];
  /** App-specific readable documents (a catalog export, a report). */
  readonly resources?: readonly McpResource[];
  /**
   * How-to recipes, each served as `docs://<section>/<name>` (section `recipes` unless set) and
   * through a read-only `docs` tool. Every step names a tool of THIS server and its example must
   * pass that tool's input — checked here, so a renamed tool fails the boot instead of sending an
   * agent to nothing. With recipes declared, `resources:` may not hold a URI under a section they
   * use, `docs://recipes/` always included (`X_MCP_RECIPE_URI_RESERVED`).
   */
  readonly recipes?: readonly McpRecipe[];
  /**
   * The caller's OWN recipes beside `recipes:` — a tenant's runbooks — asked per request, listed
   * by `docs` as `source: 'caller'` and on `resources/list` to that caller alone. Not checked at
   * boot (they do not exist yet): one naming a tool the caller cannot call is simply not shown.
   */
  readonly extraRecipes?: ExtraRecipes;
  /**
   * The `docs` tool's presentation: `description` replaces its default one, `index: 'map'` makes
   * `docs({})` answer a text map grouped by section instead of JSON. Only with recipes.
   */
  readonly docsTool?: DocsToolOptions;
  /** Prompts the app ships: a path to a versioned artifact, or the full descriptor. */
  readonly prompts?: readonly (string | McpPrompt)[];
  /**
   * Hand-written tools for things no primitive covers. Rare — prefer an action. Authored as a
   * record whose KEY is the tool name; the array of ready `McpTool`s stays accepted for
   * surfaces that build their catalog programmatically (`@ultimat3/admin` does).
   */
  readonly tools?: readonly AnyMcpTool[] | AppTools<TSchemas>;
  /**
   * Tools that exist per caller — a tenant's connectors, a project's integrations — resolved for
   * every `tools/list` and `tools/call` (never cached) and served beside `tools` under the same
   * gates. Each is a `runtimeTool()`, borrowing a declared `permission`; `groups` adds resources to
   * a meta surface. A name taken twice is `X_MCP_CATALOG_TOOL_DUPLICATE`, a resolver that throws or
   * answers anything unservable `X_MCP_CATALOG_UNRESOLVED` — the request fails, never a smaller list.
   *
   * ```ts
   * catalog: async (caller) => ({
   *   tools: (await connectorsOf(caller.actor)).map((row) =>
   *     runtimeTool({ name: row.name, description: row.description, inputSchema: row.schema,
   *       permission: 'connector:call', destructive: false, run: ({ input, ctx }) => call(ctx, row, input) })),
   * }),
   * ```
   */
  readonly catalog?: McpCatalog;
  /**
   * One token across tenants: `resolveToken` answers the PERSON, and every `tools/call` names its
   * tenant under `arg` — stripped before validation, checked by `resolve` (`null` answers as a
   * hidden tool), and the actor `resolve` answers is the caller for every gate and the policy.
   * `list_tenants` serves `list`; a call naming none is `X_MCP_TENANT_REQUIRED`. `discover` names
   * a tool that lists the tenants in its place, `optional` the tools a call may reach with none.
   */
  readonly tenant?: McpTenant;
  /**
   * What this app adds to the `'meta-split'` dispatchers. `fields`: string fields of its own on
   * their envelopes (a `reason`), validated there and handed to a tool as `door.fields`, never
   * as input. `stricter`: sends one call to `delete_resource` by its arguments — preview, then
   * `confirmed_by_user`. `previewing`: refuses a call before that preview or prompt. `miss`:
   * answers a call that locates nothing with the app's own refusal.
   * `X_MCP_SPLIT_INVALID` at boot on a surface that is never `'meta-split'`.
   */
  readonly split?: McpSplitOptions;
  /**
   * Scope name → the tools that capability covers, by tool name. The connection gate, and the
   * second of the three outcomes: a caller that may SEE a tool but whose token does not carry
   * its scope is refused `X_MCP_SCOPE_DENIED` naming the scope, BEFORE the policy runs.
   *
   * Declared here rather than on the primitive because a scope is a property of the TOKEN, not
   * of the operation — `x token grant orders:write` and this map name the same thing, and the
   * policy beside the action stays the only rule that reads the input.
   *
   * ```ts
   * scopes: { 'orders:write': ['refundOrder'], 'catalog:admin': ['reindexCatalog'] },
   * ```
   */
  readonly scopes?: McpScopes;
  /**
   * `'flat'` (the default — nothing changes for an app that omits it): one tool per primitive.
   * `'meta'`: a CONSTANT `tools/list` — `list_resources`, `describe_resource`,
   * `manage_resource` — with every tool named in `groups` behind them; the rest (`docs`,
   * `whoami`) stay flat beside them. A function decides per population, from the caller alone:
   *
   * ```ts
   * surface: (caller) => (caller.role?.startsWith('staff') ? 'meta' : 'flat'),
   * ```
   *
   * Same policies, scopes, visibility and audit either way: `manage_resource` resolves to the
   * tool and runs it on the path a flat `tools/call` takes.
   */
  readonly surface?: McpSurfaceOption;
  /**
   * The meta catalog: resource name → `{ description, tools }`, by TOOL NAME like `scopes`.
   * Required with a surface that can be `'meta'`; refused with one that cannot. A name no tool
   * answers to is `X_MCP_GROUP_UNKNOWN`, a tool in two groups `X_MCP_GROUP_CONFLICT`.
   */
  readonly groups?: McpResourceGroups;
  /**
   * How much of each action `list_resources` says — chosen once, here. `'full'` (the default):
   * description and parameter hint per action. `'compact'`: names and tags only, the rest in
   * `describe_resource` — for a catalog whose full listing outgrows a model's turn.
   */
  readonly catalogDetail?: McpCatalogDetail;
  /**
   * Past this many characters a `describe_resource` that names no `actions` answers an outline: names
   * and first lines, the names alone or how many there are, the first that fits, and how to read the
   * schema of some. At least 1,000. Default: no limit.
   */
  readonly describeMaxChars?: number;
  /**
   * `initialize`'s `instructions` — the advice a client that honours it puts in the model's context:
   * the entry-point call, the three or four goals most sessions are, the traps. A string, or a
   * function of the caller for per-population advice (the same shape as `surface`):
   *
   * ```ts
   * instructions: (caller) =>
   *   caller.role?.startsWith('staff')
   *     ? 'Staff console. Start with list_resources({}); writes are audited.'
   *     : 'Start with docs({}) — recipes for sending a notification and reading its evidence.',
   * ```
   *
   * An upgrade, never a dependency: many clients drop it, so the same advice belongs in the tool
   * descriptions too.
   */
  readonly instructions?: McpInstructions;
  /**
   * Whose `fix:` line a refusal carries. Defaults to `'caller'`: this server answers remote agents,
   * so an error that declares a `callerFix` (a denial, a missing scope, an invalid argument) renders
   * it — "ask the account owner to grant post:publish" — instead of the developer's
   * `x policy explain …`, which stays in the log line. `'developer'` restores the author's fix.
   */
  readonly errorAudience?: ErrorAudience;
  /**
   * How a call of a door or a tool is answered when the tenant, resource or action in its arguments
   * is absent or hidden. `'error'` (the default): JSON-RPC `-32601`, which a client may keep from
   * its model. `'result'`: an `isError` result every client shows, `X_MCP_TOOL_UNKNOWN`, naming the
   * call that lists what this token reaches and the nearest visible names. One answer for absent
   * and hidden either way. A door of your own that forwards to this server and reads `-32601` as
   * "not found" reads this code as well.
   */
  readonly notFound?: McpNotFound;
  /**
   * How long a client may keep `tools/list`, in milliseconds. Default 0: it asks each time. On a
   * meta surface the list is the doors, which change with a deploy: `300_000` is true there, and
   * saves the agent the list on every turn. Not for a list that follows something live, a flag in
   * `visibleTo` or ungrouped `catalog` tools: for so long a client may miss the change.
   */
  readonly toolsListTtlMs?: number;
  /**
   * Bearer-token resolution, handed how the request arrived (`McpRequestFacts`) as a second
   * argument it may ignore. Omit to expose no HTTP route (stdio/embedded only).
   */
  resolveToken?(
    token: string,
    facts: McpRequestFacts,
  ): Promise<ResolvedToken | null> | ResolvedToken | null;
  /**
   * Every gate decision as data — each `tools/call` and `resources/read` outcome and every refused
   * token — after its `mcp.*` log line is written. What an action or query DID still goes to
   * core's `auditSink` port; this is what the gate decided, mostly before anything ran. A hook that
   * throws changes no answer (`audit-hook.ts`).
   */
  readonly onAudit?: McpAuditHook | undefined;
  /**
   * Tools whose every call waits for a person: `mcpConfirmations({ tools, store, permission })`,
   * which IS the approve/reject action — register it like any other so a person can reach it. A
   * name it gates that this server does not project is `X_MCP_CONFIRMATION_TOOL_UNKNOWN` at boot.
   */
  readonly confirmations?: McpConfirmations | undefined;
  /** Mount path. Defaults to `/mcp`. */
  readonly path?: string;
  /**
   * Bytes the route holds for one request. Defaults to `DEFAULT_MCP_BODY_LIMIT_BYTES` (1 MiB).
   * Forwarded since 2026-09-07: `mcpHttpRoute` took it and this — the one path an app builds the
   * route through — never passed it on, so `X_MCP_BODY_TOO_LARGE`'s fix line named a knob the app
   * could not reach.
   */
  readonly bodyLimitBytes?: number | undefined;
  /**
   * Requests per minute per caller, by class — defaults to `MCP_RATE_LIMITS` — and failed
   * authentications per minute per address (`unauthenticated`). ENFORCED by the route, so this is
   * the app's one knob over what an agent, or a stranger guessing tokens, may spend here.
   */
  readonly rateLimits?: McpRateLimits | undefined;
  /**
   * Where those buckets are counted. Default: the store the boot installed, `runtime.rateLimitStore`
   * or Postgres over the app's pool, where every limit of the app is counted — so N replicas hold a
   * caller to these numbers together, and not each to all of them.
   */
  readonly rateLimitStore?: RateLimitStore | undefined;
  /**
   * OAuth discovery for remote MCP clients (the MCP authorization spec, RFC 9728): the route's 401
   * says `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`,
   * and the boot serves that document (and the root one) naming `authorizationServers`. The
   * authorization server is `mcpAuthorizationServer(...)`: its `routes` go in `runtime.routes`,
   * its consent page is the app's, and its `oauth` and `resolveToken` are handed in here.
   *
   * ```ts
   * oauth: as.oauth, resolveToken: as.resolveToken,
   * ```
   */
  readonly oauth?: McpOAuth | undefined;
}

export interface AppMcp {
  readonly server: McpServer;
  /** The projected catalog, so a test can assert exactly what the app exposes. */
  readonly tools: readonly AnyMcpTool[];
  /** `undefined` when no `resolveToken` was given. */
  readonly route: McpRouteDescriptor | undefined;
}

/**
 * Project an app's primitives into a ready MCP server.
 *
 * ```ts
 * // apps/admin/mcp.ts, at module scope — built earlier, the mount says X_MCP_INCLUDE_EARLY
 * export const mcp = defineAppMcp({
 *   name: 'acme-admin',
 *   path: '/admin/mcp',
 *   include: 'exposed',
 *   prompts: ['apps/web/app/posts/prompts/summarize.v3.md'],
 *   tools: {
 *     seatReport: {
 *       description: 'Seats used, remaining and the plan limit. Read-only.',
 *       input: t.object({}),
 *       policy: 'org:administer',
 *       async handle({ ctx }) {
 *         return seats(await ctx.orgs.byId(ctx.actor.orgId));
 *       },
 *     },
 *   },
 *   resolveToken: (token) => sessions.resolveAgentToken(token),
 * });
 * ```
 */
export function defineAppMcp<TSchemas extends AppToolSchemas>(
  input: DefineAppMcpInput<TSchemas>,
): AppMcp {
  // `toolsListed`, not `toolsFrom`: these two arrays are what the author wrote out, so an
  // undeclared entry is a mistake to report, not a primitive to pass over. ONE call over both
  // arrays, because `toolsListed` collects every offender before throwing — calling it twice
  // would throw on the first undeclared action and never look at the queries, so the author
  // fixes one list, re-boots, and meets a second `X_MCP_TOOL_UNDECLARED`.
  const listed = toolsListed(
    [...(input.actions ?? []), ...(input.queries ?? [])].map(asProjectable),
  );
  // An explicitly listed primitive is a refinement of the registry's entry, not a rival to it,
  // so `include` fills the gaps rather than colliding with what the caller already spelled out.
  const exposed = input.include === 'exposed' ? exposedPrimitives() : [];
  const included = notNamed(toolsFrom(exposed), listed);
  const written = handWritten(input.tools);
  // One `job_status` for every `jobTool()` here, projected beside them; an app tool already named
  // that is a duplicate below, never a silent shadow.
  const status = jobStatusFor(input.tools);
  const named = [...listed, ...included, ...written, ...status];
  // Unique names FIRST: the scope map addresses tools by name, so a duplicate would make
  // "which tool did this scope gate?" unanswerable before the question is worth asking.
  //
  // Each list is tagged with the option that produced it, because "rename one" is only an
  // instruction if the reader knows which two declarations to look at.
  assertUniqueNames([
    { source: 'actions:/queries:', tools: listed },
    { source: "include: 'exposed'", tools: included },
    { source: 'tools:', tools: written },
    { source: 'jobTool()', tools: status },
  ]);
  // The `manifest` step reads these: a hand-written tool is in no registry, and a gate on one is real.
  noteToolNames(named.map((tool) => tool.name));
  // Scopes, then the gate: the gate wraps `handle`, which every resolve reaches last.
  const exempt = new Set(status.map((tool) => tool.name));
  const confirmed = withConfirmations(withScopes(named, input.scopes, exempt), input.confirmations);
  // Recipes last, over the FINAL catalog and the surface served: a step is checked against what a
  // caller can call, a door on a meta surface included.
  const {
    tools: projected,
    resources,
    resourceSources,
  } = withRecipes(
    confirmed,
    input.resources ?? [],
    input.recipes,
    input.extraRecipes,
    input.docsTool,
    {
      surface: input.surface,
      groups: input.groups,
      split: input.split,
      tenant: input.tenant,
      dynamic: input.catalog !== undefined,
    },
  );

  const config: McpServerInput = {
    tools: projected,
    resources,
    ...(resourceSources.length === 0 ? {} : { resourceSources }),
    prompts: toPrompts(input.prompts ?? []),
    serverInfo: { name: input.name ?? 'ultimate-app', version: input.version ?? '0.0.0' },
    ...(input.surface === undefined ? {} : { surface: input.surface }),
    ...(input.groups === undefined ? {} : { groups: input.groups }),
    ...(input.catalogDetail === undefined ? {} : { catalogDetail: input.catalogDetail }),
    ...(input.describeMaxChars === undefined ? {} : { describeMaxChars: input.describeMaxChars }),
    ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
    errorAudience: input.errorAudience ?? 'caller',
    ...(input.notFound === undefined ? {} : { notFound: input.notFound }),
    ...(input.toolsListTtlMs === undefined ? {} : { toolsListTtlMs: input.toolsListTtlMs }),
    ...(input.onAudit === undefined ? {} : { onAudit: input.onAudit }),
    ...(input.catalog === undefined
      ? {}
      : { catalog: appCatalogSource(input.catalog, input.scopes) }),
    ...(input.tenant === undefined ? {} : { tenant: input.tenant }),
    ...(input.split === undefined ? {} : { split: input.split }),
  };
  const server = mcpServer(config);

  const resolveToken = input.resolveToken;
  const route =
    resolveToken === undefined
      ? undefined
      : mcpHttpRoute({
          server,
          resolveToken,
          ...(input.path !== undefined ? { path: input.path } : {}),
          ...(input.bodyLimitBytes !== undefined ? { bodyLimitBytes: input.bodyLimitBytes } : {}),
          ...(input.rateLimits !== undefined ? { rateLimits: input.rateLimits } : {}),
          // Asked at each call: this runs as the app's modules load, before the boot has a store.
          rateLimitStore: input.rateLimitStore ?? liveRateLimitStore,
          ...(input.oauth === undefined
            ? {}
            : { oauth: input.oauth, scopes: Object.keys(input.scopes ?? {}) }),
        });

  const app: AppMcp = { server, tools: projected, route };
  // What `include` saw, so the mount can tell a catalog built before the scan finished
  // (`X_MCP_INCLUDE_EARLY`) from one built after it.
  if (input.include === 'exposed') {
    noteIncluded(
      app,
      exposed.map((primitive) => primitive.name),
    );
  }
  return app;
}

/**
 * The record form is normalized into primitives and then handed to the SAME `toolsFrom` that
 * projects an action — which is what makes "one projection, one authz path" true rather than
 * asserted. The array form is already a projected catalog and passes through untouched, so a
 * surface that builds its tools programmatically (`@ultimat3/admin`) keeps working verbatim.
 */
function handWritten(
  tools: readonly AnyMcpTool[] | AppTools<AppToolSchemas> | undefined,
): readonly AnyMcpTool[] {
  if (tools === undefined) return [];
  if (Array.isArray(tools)) return tools as readonly AnyMcpTool[];
  return toolsFrom(appToolPrimitives(tools as Readonly<Record<string, AnyAppToolDefinition>>));
}

/** `job_status`, once, when the record holds any `jobTool()`; else nothing. */
function jobStatusFor(
  tools: readonly AnyMcpTool[] | AppTools<AppToolSchemas> | undefined,
): readonly AnyMcpTool[] {
  if (tools === undefined || Array.isArray(tools)) return [];
  const brands = Object.values(tools as Readonly<Record<string, AnyAppToolDefinition>>)
    .map((def) => jobToolBrand(def))
    .filter((brand) => brand !== undefined);
  return brands.length === 0 ? [] : toolsFrom([jobStatusPrimitive(brands)]);
}

function notNamed(
  tools: readonly AnyMcpTool[],
  exclude: readonly AnyMcpTool[],
): readonly AnyMcpTool[] {
  const taken = new Set(exclude.map((tool) => tool.name));
  return tools.filter((tool) => !taken.has(tool.name));
}

/**
 * A duplicate tool name is caught here rather than at first call: two primitives projecting
 * to one name means the agent silently reaches the wrong one, which is the worst failure
 * mode available. Boot-time, loud, and named.
 */
function assertUniqueNames(
  groups: readonly { readonly source: string; readonly tools: readonly AnyMcpTool[] }[],
): void {
  const seen = new Map<string, string>();
  for (const group of groups) {
    for (const tool of group.tools) {
      const first = seen.get(tool.name);
      if (first !== undefined) {
        throw new McpToolDuplicateError({
          name: tool.name,
          declaredBy: first === group.source ? [first] : [first, group.source],
        });
      }
      seen.set(tool.name, group.source);
    }
  }
}
