// The META surface: three tools — `list_resources`, `describe_resource`, `manage_resource` — in
// place of one tool per primitive, so `tools/list` stays the same size however many primitives an
// app grows.
//
// The catalog, the lazy schemas and the address book live here; the DISPATCH stays in `server.ts`,
// on the same resolve → run → audit path a flat `tools/call` takes, so the three security outcomes,
// the policy inside `invoke` and the synchronous audit line are one code path reached through two
// doors — never a second implementation.
//
// A grouped tool is reachable ONLY through `manage_resource` for a meta caller, and a flat caller
// never sees the meta tools: what `tools/list` shows is what `tools/call` answers, per caller.

import type { McpEffect } from '@ultimat3/core';
import { McpToolDuplicateError } from './errors';
import { narrowed } from './failure-report';
import { assertListParams, listParamsSchema } from './list-params';
import { oneLineParams } from './meta-catalog-render';
import { McpGroupConflictError, McpGroupUnknownError, McpSurfaceInvalidError } from './meta-errors';
import { assertEffects, SPLIT_DISPATCHERS, SPLIT_TOOL_ENTRIES } from './meta-split';
import type { McpSplitOptions } from './meta-split-options';
import { assertSplit, splitEntries } from './meta-split-options';
import type { AnyMcpTool, McpCaller, ToolListEntry } from './registry';
import { LayeredMap, visibleToCaller } from './registry';
import type { JsonSchema } from './wire';
import { NO_ARGS } from './wire';

/**
 * `'meta'`: one `manage_resource` runs every grouped tool. `'meta-split'`: `read_resource`,
 * `write_resource` and `delete_resource` run them by declared effect (`meta-split.ts`).
 */
export type McpSurface = 'flat' | 'meta' | 'meta-split';

/**
 * Which surface a caller is served. A function decides per POPULATION — staff meta, customers flat
 * — from the caller alone, never the arguments. A function that throws or answers anything but the
 * literal `'meta'` or `'meta-split'` serves `'flat'`: the two surfaces reach the same tools under the same gates, so
 * the fallback changes the shape of the catalog, never what the caller may do.
 */
export type McpSurfaceOption = McpSurface | ((caller: McpCaller) => McpSurface);

/** One resource of the meta catalog: a slice or feature, and the tools it answers, by name. */
export interface McpResourceGroup {
  /** What the resource is, for an agent choosing where to look. */
  readonly description: string;
  /**
   * What an agent has to know to read the descriptions in it, such as what a mark in them means.
   * `describe_resource` answers it with the resource, whichever `actions` were asked for;
   * `list_resources` never shows it.
   */
  readonly note?: string | undefined;
  /** Tool names — a projected action/query or a hand-written tool. One group per tool. */
  readonly tools: readonly string[];
}

/** Resource name → its group. The key is what `manage_resource({ resource })` names. */
export type McpResourceGroups = Readonly<Record<string, McpResourceGroup>>;

export const LIST_RESOURCES = 'list_resources';
export const DESCRIBE_RESOURCE = 'describe_resource';
export const MANAGE_RESOURCE = 'manage_resource';
export const META_TOOL_NAMES: readonly string[] = [
  LIST_RESOURCES,
  DESCRIBE_RESOURCE,
  MANAGE_RESOURCE,
  ...SPLIT_DISPATCHERS,
];

/** The three constant entries, as `tools/list` publishes them. */
export const META_TOOL_ENTRIES: readonly ToolListEntry[] = [
  {
    name: DESCRIBE_RESOURCE,
    title: 'Describe resources',
    description:
      "Full input schemas for the actions of one or more resources (batched). Call it before manage_resource when list_resources' one-line params are not enough. Read-only.",
    inputSchema: {
      type: 'object',
      properties: {
        resources: { type: 'array', items: { type: 'string' } },
        actions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only these actions of them, by name.',
        },
      },
      required: ['resources'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: LIST_RESOURCES,
    title: 'List resources',
    description:
      'The catalog: every resource this caller may use, each with its actions (query or action), a one-line parameter hint and whether a write waits for a human to confirm. Read-only.',
    inputSchema: NO_ARGS,
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: MANAGE_RESOURCE,
    title: 'Manage a resource',
    description:
      'Run one action of one resource: { resource, action, params }. Same policies, scopes and audit as calling the action directly. Writes may change state or send mail — read the action first.',
    inputSchema: {
      type: 'object',
      properties: {
        resource: { type: 'string' },
        action: { type: 'string' },
        params: { type: 'object' },
      },
      required: ['resource', 'action'],
      additionalProperties: false,
    },
    // The door to every grouped tool, reads and writes alike: a client has to assume the worst of
    // it. `list_resources` says per action which is which.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
];

/**
 * The catalog pair as the `'meta-split'` surface publishes it: the same tools, worded for three
 * dispatchers instead of one. `'meta'` keeps its entries byte for byte.
 */
const CATALOG_ENTRIES: readonly ToolListEntry[] = META_TOOL_ENTRIES.filter(
  (entry) => entry.name !== MANAGE_RESOURCE,
).map((entry) =>
  entry.name === DESCRIBE_RESOURCE
    ? {
        ...entry,
        description:
          "Full input schemas for the actions of one or more resources (batched), each with the tool that runs it. For when list_resources' one-line params are not enough. Read-only.",
      }
    : {
        ...entry,
        description:
          'The catalog: every resource this caller may use, each action with a one-line parameter hint and the tool that runs it — read_resource, write_resource or delete_resource. Read-only.',
      },
);

export interface MetaAction {
  readonly name: string;
  readonly kind: 'query' | 'action';
  /** An action's declared effect — the dispatcher that runs it on `'meta-split'`. A query has none. */
  readonly effect?: McpEffect;
  readonly description: string;
  /** One line an agent can compose a call from: `radicado: string, note?: string`. */
  readonly params: string;
  readonly confirms?: true;
  readonly scope?: string;
}

export interface MetaResource {
  readonly name: string;
  readonly description: string;
  readonly actions: readonly MetaAction[];
}

export interface DescribedAction extends Omit<MetaAction, 'params'> {
  readonly inputSchema: JsonSchema;
}

/** One resource of a `describe_resource`, and the actions of it that are asked for. */
export interface SelectedResource {
  readonly name: string;
  readonly group: McpResourceGroup;
  readonly tools: readonly AnyMcpTool[];
}

export interface DescribedResource extends Omit<MetaResource, 'actions'> {
  readonly note?: string;
  readonly actions: readonly DescribedAction[];
}

export class MetaSurface {
  readonly #option: McpSurfaceOption;
  readonly #groups: LayeredMap<McpResourceGroup>;
  /** Tool name → the resource that answers it. */
  readonly #home: LayeredMap<string>;
  readonly #tools: LayeredMap<AnyMcpTool>;
  /** Every grouped tool's effect was checked at boot, so `'meta-split'` may be served. */
  readonly #split: boolean;
  /** The app's `split:` — its envelope fields and hooks. Read by the split dispatch. */
  readonly split: McpSplitOptions | undefined;

  private constructor(
    option: McpSurfaceOption,
    groups: LayeredMap<McpResourceGroup>,
    home: LayeredMap<string>,
    tools: LayeredMap<AnyMcpTool>,
    split: boolean,
    options: McpSplitOptions | undefined,
  ) {
    this.#split = split;
    this.split = options;
    this.#option = option;
    this.#groups = groups;
    this.#home = home;
    this.#tools = tools;
  }

  /**
   * Validate at BOOT and build, or `undefined` for a flat-only server. Every refusal is one an
   * author would otherwise meet as a tool silently missing from, or doubly present in, a catalog.
   */
  static build(input: {
    readonly surface?: McpSurfaceOption | undefined;
    readonly groups?: McpResourceGroups | undefined;
    readonly tools: readonly AnyMcpTool[];
    readonly split?: McpSplitOptions | undefined;
  }): MetaSurface | undefined {
    assertEveryListParams(input.tools);
    const option = input.surface ?? 'flat';
    const entries = Object.entries(input.groups ?? {});
    if (option === 'flat') {
      if (input.split !== undefined) assertSplit(input.split, false);
      if (entries.length === 0) return undefined;
      throw new McpSurfaceInvalidError({
        cause: `groups: declares ${entries.length} resource(s), and surface is 'flat' for every caller, so no caller would ever see them`,
      });
    }
    if (option !== 'meta' && option !== 'meta-split' && typeof option !== 'function') {
      throw new McpSurfaceInvalidError({ cause: `surface is ${JSON.stringify(option)}` });
    }
    if (entries.length === 0) {
      throw new McpSurfaceInvalidError({
        cause:
          "surface can be 'meta' or 'meta-split', and groups: declares no resource, so list_resources would always answer empty",
      });
    }
    return MetaSurface.#layer(option, entries, input.tools, input.split);
  }

  /**
   * This surface with one catalog's tools and resources over it, held to the checks `build` makes.
   * What is here already was checked at boot and is read through, never copied.
   */
  over(input: {
    readonly groups?: McpResourceGroups | undefined;
    readonly tools: readonly AnyMcpTool[];
  }): MetaSurface {
    assertEveryListParams(input.tools);
    const entries = Object.entries(input.groups ?? {});
    return MetaSurface.#layer(this.#option, entries, input.tools, this.split, this);
  }

  static #layer(
    option: McpSurfaceOption,
    entries: readonly (readonly [string, McpResourceGroup])[],
    added: readonly AnyMcpTool[],
    options: McpSplitOptions | undefined,
    below?: MetaSurface,
  ): MetaSurface {
    const tools = new LayeredMap<AnyMcpTool>(below === undefined ? undefined : below.#tools);
    for (const tool of added) tools.set(tool.name, tool);
    for (const name of META_TOOL_NAMES) {
      if (tools.has(name)) throw new McpToolDuplicateError({ name });
    }
    const groups = new LayeredMap<McpResourceGroup>(
      below === undefined ? undefined : below.#groups,
    );
    const home = new LayeredMap<string>(below === undefined ? undefined : below.#home);
    const grouped: AnyMcpTool[] = [];
    for (const [group, declared] of entries) {
      groups.set(group, declared);
      for (const name of declared.tools) {
        const tool = tools.get(name);
        if (tool === undefined) {
          const projected = tools.entries().map(([known]) => known);
          throw new McpGroupUnknownError({ group, name, projected: projected.sort() });
        }
        const claimed = home.get(name);
        if (claimed !== undefined) {
          throw new McpGroupConflictError({ name, groups: [claimed, group] });
        }
        home.set(name, group);
        grouped.push(tool);
      }
    }
    // 'meta-split' is held to the split's contract at boot. A FUNCTION is held to it once any
    // grouped tool declares an effect — the app has opted in; until then it can only serve 'meta'
    // (`surfaceFor`), so an app written before the split boots exactly as it did.
    const held = below === undefined ? false : below.#split;
    const split =
      held ||
      option === 'meta-split' ||
      (typeof option === 'function' && grouped.some((tool) => tool.effect !== undefined));
    if (split) {
      // The first effect over a surface that had none holds the tools below to the contract too.
      const unheld = below === undefined || held ? [] : below.#home.entries();
      assertEffects([...unheld.flatMap(([name]) => tools.get(name) ?? []), ...grouped]);
    }
    if (options !== undefined) assertSplit(options, split);
    return new MetaSurface(option, groups, home, tools, split, options);
  }

  /**
   * The surface this caller is served. Fail-closed to `'flat'` — see `McpSurfaceOption`. A function's
   * `'meta-split'` serves `'meta'` while no grouped tool declares an effect (see `build`).
   */
  surfaceFor(caller: McpCaller): McpSurface {
    const option = this.#option;
    if (typeof option !== 'function') return option;
    try {
      const chosen = option(caller);
      if (chosen === 'meta-split') return this.#split ? 'meta-split' : 'meta';
      return chosen === 'meta' ? 'meta' : 'flat';
    } catch (error) {
      narrowed('surface', option, error);
      return 'flat';
    }
  }

  /** Every surface some caller may be served: a function may answer any of them. */
  servable(): readonly McpSurface[] {
    const option = this.#option;
    if (typeof option !== 'function') return [option];
    return this.#split ? ['flat', 'meta', 'meta-split'] : ['flat', 'meta'];
  }

  /**
   * The tool `{ resource, action }` addresses for SOME caller — a boot check's question, with no
   * caller to ask. `locate` is the per-call gate.
   */
  addressed(resource: string, action: string): AnyMcpTool | undefined {
    return this.#home.get(action) === resource ? this.#tools.get(action) : undefined;
  }

  /** True when `name` is a resource of the boot catalog. */
  hasResource(name: string): boolean {
    return this.#groups.has(name);
  }

  /** The constant `tools/list` entries of a meta surface: the catalog pair plus its dispatcher(s). */
  static entriesFor(surface: Exclude<McpSurface, 'flat'>): readonly ToolListEntry[] {
    return surface === 'meta' ? META_TOOL_ENTRIES : [...CATALOG_ENTRIES, ...SPLIT_TOOL_ENTRIES];
  }

  /** `entriesFor` as THIS server publishes it: the dispatchers carry the app's `split.fields`. */
  entries(surface: Exclude<McpSurface, 'flat'>): readonly ToolListEntry[] {
    return surface === 'meta' || this.split?.fields === undefined
      ? MetaSurface.entriesFor(surface)
      : [...CATALOG_ENTRIES, ...splitEntries(this.split)];
  }

  /** True when a META caller must reach this tool through a dispatcher, not by its name. */
  isGrouped(name: string): boolean {
    return this.#home.has(name);
  }

  /** `list_resources`: only what this caller may see; a resource with nothing visible is absent. */
  listResources(caller: McpCaller): readonly MetaResource[] {
    const out: MetaResource[] = [];
    for (const [name, group] of sorted(this.#groups.entries())) {
      const actions = this.#visibleActions(group, caller).map(actionOf);
      if (actions.length > 0) out.push({ name, description: group.description, actions });
    }
    return out;
  }

  /**
   * What `describe_resource` is asked for: every action of these resources or `only` some, or the FIRST
   * name this caller cannot see there. Absent and hidden are one answer, exactly as they are for a tool.
   */
  select(
    names: readonly string[],
    caller: McpCaller,
    only: readonly string[] = [],
  ):
    | { readonly ok: true; readonly selected: readonly SelectedResource[] }
    | { readonly ok: false; readonly kind: 'resource' | 'action'; readonly name: string } {
    const selected: SelectedResource[] = [];
    const wanted = new Set(only);
    for (const name of new Set(names)) {
      // A `Map`, so a name like `__proto__` or `constructor` is just a missing key.
      const group = this.#groups.get(name);
      const actions = group === undefined ? [] : this.#visibleActions(group, caller);
      if (group === undefined || actions.length === 0) return { ok: false, kind: 'resource', name };
      const tools =
        only.length === 0 ? actions : actions.filter((tool) => wanted.delete(tool.name));
      if (tools.length > 0) selected.push({ name, group, tools });
    }
    const [missing] = wanted;
    return missing === undefined
      ? { ok: true, selected }
      : { ok: false, kind: 'action', name: missing };
  }

  /**
   * The tool `{ resource, action }` addresses, or `undefined` when that pair is not a visible
   * member — the caller then gets the not-found an absent tool gets. Visibility is checked HERE so
   * a hidden tool is never reached; scope, arguments and policy stay with the shared resolver.
   */
  locate(resource: string, action: string, caller: McpCaller): AnyMcpTool | undefined {
    if (this.#home.get(action) !== resource) return undefined;
    const tool = this.#tools.get(action);
    if (tool === undefined || !visibleToCaller(tool, caller)) return undefined;
    return tool;
  }

  /** The tools `listResources` lists whose schema is given late. */
  late(caller: McpCaller): readonly AnyMcpTool[] {
    return this.#groups
      .entries()
      .flatMap(([, group]) => group.tools.flatMap((name) => this.#tools.get(name) ?? []))
      .filter((tool) => tool.schemaReady !== undefined && visibleToCaller(tool, caller));
  }

  #visibleActions(group: McpResourceGroup, caller: McpCaller): readonly AnyMcpTool[] {
    return [...group.tools]
      .sort()
      .map((name) => this.#tools.get(name))
      .filter((tool): tool is AnyMcpTool => tool !== undefined && visibleToCaller(tool, caller));
  }
}

/** The full schemas of what was selected, each already there (`schemasReady`). */
export const describedOf = (selected: readonly SelectedResource[]): readonly DescribedResource[] =>
  selected.map(({ name, group, tools }) => ({
    name,
    description: group.description,
    ...(group.note === undefined ? {} : { note: group.note }),
    actions: tools.map(
      (tool): DescribedAction => ({ ...headOf(tool), inputSchema: schemaOf(tool) }),
    ),
  }));

/** The schema a meta call is validated against: the list whitelist when one is declared. */
export function schemaOf(tool: AnyMcpTool): JsonSchema {
  return tool.listParams === undefined
    ? tool.inputSchema
    : listParamsSchema(tool.listParams, tool.inputSchema);
}

/** Every action's row of the catalog, kept with its tool: nothing in it depends on the caller. */
const rows = new WeakMap<AnyMcpTool, MetaAction>();

/** Test-only probe. A count that climbs once per REQUEST rather than once per tool is the memo gone. */
let described = 0;
export const describedActionCount = (): number => described;

function actionOf(tool: AnyMcpTool): MetaAction {
  const kept = rows.get(tool);
  if (kept !== undefined) return kept;
  described += 1;
  let hint: { readonly of: unknown; readonly text: string } | undefined;
  const row: MetaAction = {
    ...headOf(tool),
    // Worked out where it is shown, which a compact listing never does, and again once a late schema is there.
    get params() {
      const { properties } = tool.inputSchema;
      if (hint === undefined || hint.of !== properties) {
        hint = { of: properties, text: oneLineParams(schemaOf(tool)) };
      }
      return hint.text;
    },
  };
  rows.set(tool, row);
  return row;
}

function headOf(tool: AnyMcpTool): Omit<MetaAction, 'params'> {
  const effect = tool.destructive === false ? undefined : tool.effect;
  return {
    name: tool.name,
    // `=== false`, as `ToolRegistry.verbClass` meters it — one answer per tool. An omitted flag is
    // an action: the header's "untagged = read-only query" holds only for a DECLARED read.
    kind: tool.destructive === false ? 'query' : 'action',
    ...(effect === undefined ? {} : { effect }),
    description: tool.description,
    ...(tool.confirms === true ? { confirms: true } : {}),
    ...(tool.scope === undefined ? {} : { scope: tool.scope }),
  };
}

function sorted<V>(entries: readonly (readonly [string, V])[]): readonly (readonly [string, V])[] {
  return [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function assertEveryListParams(tools: readonly AnyMcpTool[]): void {
  for (const tool of tools) {
    if (tool.listParams !== undefined) {
      assertListParams(tool.name, tool.listParams, tool.inputSchema);
    }
  }
}
