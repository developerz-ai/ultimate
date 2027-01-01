/**
 * What a recipe step may name, on the surface the server SERVES: a tool by name, or a meta door
 * checked against its published schema and, for a literal resource and action, that action's.
 */

import { isJsonObject } from '@ultimat3/core';
import {
  DELETE_RESOURCE,
  effectOf,
  READ_RESOURCE,
  toolForEffect,
  WRITE_RESOURCE,
} from './meta-split';
import type { McpSurface, MetaSurface } from './meta-surface';
import { DESCRIBE_RESOURCE, LIST_RESOURCES, schemaOf } from './meta-surface';
import { PLACEHOLDER, placeholderPaths } from './recipe-markdown';
import type { AnyMcpTool, McpCaller, ToolListEntry } from './registry';
import { visibleToCaller } from './registry';
import { validateArgs } from './validate-args';
import type { JsonSchema } from './wire';

/** Why one step fails the boot check: a name nothing serves, or an example its schema refuses. */
export interface StepProblem {
  readonly kind: 'unknown' | 'invalid';
  readonly detail: string;
}

export interface RecipeTargetInput {
  /** The final flat catalog, `docs` and `list_tenants` included. */
  readonly tools: readonly AnyMcpTool[];
  /** The meta surface the server builds, `undefined` for a flat-only server. */
  readonly meta?: MetaSurface | undefined;
  /** `tenant.arg`: published on every tool and door, so an example may name it. */
  readonly tenantArg?: string | undefined;
  /** A per-caller `catalog:` adds resources at request time: an address the boot lacks may exist. */
  readonly dynamic?: boolean;
}

/** `live` and `confirmed_by_user` ride `delete_resource`'s params too, and are lifted off them. */
const DOOR_FLAGS: readonly string[] = ['live', 'confirmed_by_user'];

/**
 * Boot checks and per-caller visibility read this one rule. A grouped tool named by itself still
 * boots, as before doors were checked, and is hidden from a meta caller, who cannot make that call.
 * An address only a per-caller `catalog:` may hold is not resolved: listing would run the app's
 * resolver on every `docs` and `resources/list`; the call is still gated, `replayRecipes` proves it.
 */
export class RecipeTarget {
  readonly #tools: ReadonlyMap<string, AnyMcpTool>;
  readonly #meta: MetaSurface | undefined;
  readonly #tenantArg: string | undefined;
  readonly #dynamic: boolean;
  /** Every door some caller is served, by name. */
  readonly #doors: ReadonlyMap<string, ToolListEntry>;

  constructor(input: RecipeTargetInput) {
    this.#tools = new Map(input.tools.map((tool) => [tool.name, tool]));
    this.#meta = input.meta;
    this.#tenantArg = input.tenantArg;
    this.#dynamic = input.dynamic === true;
    const surfaces = input.meta?.servable() ?? ['flat'];
    const doors = new Map<string, ToolListEntry>();
    for (const surface of surfaces) {
      if (surface === 'flat') continue;
      for (const entry of input.meta?.entries(surface) ?? []) doors.set(entry.name, entry);
    }
    this.#doors = doors;
  }

  /** Every name a step may use, sorted: what an unknown-tool refusal lists. */
  names(): readonly string[] {
    return [...this.#doors.keys(), ...this.#tools.keys()].sort();
  }

  /** The boot verdict on one step's name and example: `undefined` when it holds. */
  check(
    tool: string,
    example: Readonly<Record<string, unknown>> | undefined,
  ): StepProblem | undefined {
    const door = this.#doors.get(tool);
    if (door !== undefined) return this.#checkDoor(door, example);
    const flat = this.#tools.get(tool);
    if (flat === undefined) return { kind: 'unknown', detail: `names "${tool}"` };
    if (example === undefined) return undefined;
    return invalid(tool, issuesOf(this.#published(flat.inputSchema), example));
  }

  /** Whether `caller` can follow this step: its door or tool served to them, its action visible. */
  visible(
    tool: string,
    example: Readonly<Record<string, unknown>> | undefined,
    caller: McpCaller,
  ): boolean {
    const surface: McpSurface = this.#meta?.surfaceFor(caller) ?? 'flat';
    const meta = this.#meta;
    if (meta !== undefined && surface !== 'flat' && this.#doors.has(tool)) {
      if (!meta.entries(surface).some((entry) => entry.name === tool)) return false;
      if (tool === DESCRIBE_RESOURCE) {
        const named = literalNames(example?.['resources']);
        if (named.length === 0 || this.#dynamic) return true;
        const actions = this.#actionsNamed(example);
        return (
          meta.describe(named, caller, actions).ok &&
          actions.every((action) =>
            named.some((name) => {
              const described = meta.addressed(name, action);
              return described !== undefined && reachable(described, caller);
            }),
          )
        );
      }
      const target = addressed(meta, example);
      if (target === undefined) return true;
      return reachable(target, caller) && wrongDoor(tool, target, meta) === undefined;
    }
    const flat = this.#tools.get(tool);
    if (flat === undefined || !reachable(flat, caller)) return false;
    return surface === 'flat' || meta === undefined || !meta.isGrouped(tool);
  }

  #checkDoor(
    door: ToolListEntry,
    example: Readonly<Record<string, unknown>> | undefined,
  ): StepProblem | undefined {
    if (example === undefined) return undefined;
    const own = issuesOf(this.#published(door.inputSchema), example);
    if (own.length > 0) return invalid(door.name, own);
    const meta = this.#meta;
    if (meta === undefined || door.name === LIST_RESOURCES) return undefined;
    if (door.name === DESCRIBE_RESOURCE) {
      const named = literalNames(example['resources']);
      const missing = named.filter((name) => !meta.hasResource(name));
      const lost = this.#actionsNamed(example).filter(
        (action) => !named.some((name) => meta.addressed(name, action) !== undefined),
      );
      return this.#dynamic
        ? undefined
        : invalid(door.name, [
            ...missing.map((name) => `resources: no resource "${name}"`),
            ...lost.map((name) => `actions: no action "${name}" of them`),
          ]);
    }
    const resource = literal(example['resource']);
    const action = literal(example['action']);
    if (resource === undefined || action === undefined) return undefined;
    const tool = meta.addressed(resource, action);
    if (tool === undefined) {
      return this.#dynamic
        ? undefined
        : {
            kind: 'unknown',
            detail: `names ${door.name} → ${resource}/${action}, no action of the catalog`,
          };
    }
    const wrong = wrongDoor(door.name, tool, meta);
    if (wrong !== undefined) return invalid(door.name, [wrong]);
    const params = isJsonObject(example['params']) ? example['params'] : {};
    const handed = door.name === DELETE_RESOURCE ? withoutFlags(params, tool) : params;
    const lines = issuesOf(schemaOf(tool), handed).map((line) => `params.${line}`);
    return invalid(`${door.name} → ${resource}/${action}`, lines);
  }

  /** The literal `actions` of a describe step, none where a placeholder stands for a resource of them. */
  #actionsNamed(example: Readonly<Record<string, unknown>> | undefined): readonly string[] {
    const resources = example?.['resources'];
    const open = Array.isArray(resources) && literalNames(resources).length < resources.length;
    return open ? [] : literalNames(example?.['actions']);
  }

  /**
   * A `docs` call as this caller has to send it, with the tenant its own call named when it named
   * one: the listing, or the recipe `name`. Every answer that prints a call prints this one.
   */
  docsCall(caller: McpCaller, name?: string): string {
    const arg = this.#tenantArg;
    const args = [
      ...(arg === undefined || caller.tenant === undefined
        ? []
        : [`${arg}: ${JSON.stringify(caller.tenant)}`]),
      ...(name === undefined ? [] : [`name: '${name}'`]),
    ];
    return args.length === 0 ? 'docs({})' : `docs({ ${args.join(', ')} })`;
  }

  /** A schema as `tools/list` publishes it: the tenant arg beside its own fields, never required. */
  #published(schema: JsonSchema): JsonSchema {
    const arg = this.#tenantArg;
    if (arg === undefined || Object.hasOwn(schema.properties ?? {}, arg)) return schema;
    return { ...schema, properties: { ...schema.properties, [arg]: { type: 'string' } } };
  }
}

/** The tool a door step addresses with a literal resource and action, when the boot holds it. */
function addressed(
  meta: MetaSurface,
  example: Readonly<Record<string, unknown>> | undefined,
): AnyMcpTool | undefined {
  const resource = literal(example?.['resource']);
  const action = literal(example?.['action']);
  return resource === undefined || action === undefined
    ? undefined
    : meta.addressed(resource, action);
}

/** The door a split call of this tool has to take, as `meta-split-call.ts` admits it. */
function wrongDoor(door: string, tool: AnyMcpTool, meta: MetaSurface): string | undefined {
  if (door !== READ_RESOURCE && door !== DELETE_RESOURCE && door !== WRITE_RESOURCE) {
    return undefined;
  }
  const effect = effectOf(tool) ?? 'delete';
  const use = toolForEffect(effect);
  if (use === door) return undefined;
  // The stricter door also takes a write, and a read the app's `stricter` hook may demand.
  if (door === DELETE_RESOURCE && (effect === 'write' || meta.split?.stricter !== undefined)) {
    return undefined;
  }
  return `action "${tool.name}" runs through ${use}`;
}

function reachable(tool: AnyMcpTool, caller: McpCaller): boolean {
  if (!visibleToCaller(tool, caller)) return false;
  return tool.scope === undefined || caller.scopes.has(tool.scope);
}

/** The params the action is handed: the door's own flags lifted, unless the action declares them. */
function withoutFlags(
  params: Readonly<Record<string, unknown>>,
  tool: AnyMcpTool,
): Readonly<Record<string, unknown>> {
  const declared = schemaOf(tool).properties ?? {};
  return Object.fromEntries(
    Object.entries(params).filter(
      ([key]) => !DOOR_FLAGS.includes(key) || Object.hasOwn(declared, key),
    ),
  );
}

/** A `"<name>"` placeholder stands for any value, so an address it holds is no boot fact. */
const literal = (value: unknown): string | undefined =>
  typeof value === 'string' && !PLACEHOLDER.test(value) ? value : undefined;

/** The literal names of a `resources` list: a `"<name>"` placeholder is deferred, never a reason to skip the rest. */
function literalNames(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.map(literal).filter((name): name is string => name !== undefined);
}

/** The schema's refusals of `example`, less those at a `"<name>"` placeholder (any value). */
function issuesOf(schema: JsonSchema, example: Readonly<Record<string, unknown>>): string[] {
  const checked = validateArgs(schema, example);
  if (checked.ok) return [];
  const open = new Set(placeholderPaths(example));
  return checked.issues
    .filter((issue) => !open.has(issue.path))
    .map((issue) => `${issue.path || '(root)'}: ${issue.message}`);
}

const invalid = (at: string, lines: readonly string[]): StepProblem | undefined =>
  lines.length === 0 ? undefined : { kind: 'invalid', detail: `(${at}): ${lines.join(', ')}` };
