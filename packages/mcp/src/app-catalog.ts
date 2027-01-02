// `defineAppMcp({ catalog })` — the app's per-caller resolver, checked into what the server serves.
//
// Only `runtimeTool()` values pass (so every runtime tool borrows a declared permission); each one's
// `scope` is held to the boot `scopes:` map exactly as `withScopes` holds a static tool; and each is
// wrapped by the registered confirmation gate a static tool gets. The catalog is asked per request,
// never cached; what one tool's own declaration decides is kept with that tool, and what a whole
// answer decides with that set of tools (`catalogSets`).

import { toolGateRevision } from '@ultimat3/action';
import { renderCauseValue } from '@ultimat3/core';
import { McpCatalogUnresolvedError } from './catalog-errors';
import { gateLabelCurrent, registeredGate } from './confirmation-gate';
import type { McpResourceGroup, McpResourceGroups } from './meta-surface';
import type { AnyMcpTool, McpCaller } from './registry';
import type { McpRuntimeTool } from './runtime-tool';
import { builtRuntimeTool } from './runtime-tool';
import type { McpScopes } from './scopes';
import type { McpCatalogSource, McpResolvedCatalog } from './server-catalog';
import { settled } from './server-catalog';

/** What the app's resolver answers for one caller. */
export interface McpRuntimeCatalog {
  /** Built by `runtimeTool()` — nothing else is servable. */
  readonly tools: readonly McpRuntimeTool[];
  /** Resources for `list_resources` on a meta surface, beside `groups:` — new names only. */
  readonly groups?: McpResourceGroups;
}

/**
 * The tools THIS caller may call beyond the static ones, asked for every `tools/list` and every
 * `tools/call`. It already filters by caller, so a runtime tool takes no `visibleTo`. On a `tenant`
 * server, `tools/list` asks it for the person and `tools/call` for the call's tenant actor.
 */
export type McpCatalog = (caller: McpCaller) => Promise<McpRuntimeCatalog> | McpRuntimeCatalog;

export function appCatalogSource(
  catalog: McpCatalog,
  scopes: McpScopes | undefined,
): McpCatalogSource {
  // Per server, because `scopes` is: another server checks the same tool against its own map.
  const accepted: Accepted = new WeakMap();
  const sets = catalogSets();
  return async (caller) =>
    sets.resolve(await catalog(caller), (answer) => checked(answer, scopes, accepted));
}

/**
 * The runtime tools this server accepted, as it serves them. An app that keeps the tools it built
 * answers the same ones on the next request, and a `runtimeTool()` is copied and frozen when it is
 * built, so nothing here depends on the caller or can change but the gate's label, which is asked
 * again. A refusal is never kept: it is worked out, and worded, on every request.
 */
type Accepted = WeakMap<McpRuntimeTool, AnyMcpTool>;

/** Test-only probe. A count that climbs once per REQUEST rather than once per tool is the memo gone. */
let checks = 0;
export const checkedToolCount = (): number => checks;

function checked(
  resolved: McpRuntimeCatalog,
  scopes: McpScopes | undefined,
  accepted: Accepted,
): McpResolvedCatalog {
  if (typeof resolved !== 'object' || resolved === null || !Array.isArray(resolved.tools)) {
    throw new McpCatalogUnresolvedError({
      cause: 'the catalog resolver answered something other than { tools: runtimeTool()[] }',
    });
  }
  const tools = resolved.tools.map((entry, index): AnyMcpTool => {
    const kept = accepted.get(entry);
    if (kept !== undefined && gateLabelCurrent(kept)) return kept;
    checks += 1;
    const tool = builtRuntimeTool(entry);
    if (tool === undefined) {
      throw new McpCatalogUnresolvedError({
        cause: `catalog entry ${index} was not built by runtimeTool(), so it carries no declared permission`,
      });
    }
    const served = registeredGate(scoped(tool, entry.scope, scopes));
    accepted.set(entry, served);
    return served;
  });
  return {
    tools,
    ...(resolved.groups === undefined ? {} : { groups: resolved.groups }),
  };
}

/** Outcome 2 for a runtime tool: a key of the boot `scopes:` map, required exactly when there is one. */
function scoped(
  tool: AnyMcpTool,
  scope: string | undefined,
  scopes: McpScopes | undefined,
): AnyMcpTool {
  const name = renderCauseValue(tool.name);
  if (scopes === undefined) {
    if (scope === undefined) return tool;
    throw new McpCatalogUnresolvedError({
      cause: `runtime tool ${name} names scope ${renderCauseValue(scope)}, and defineAppMcp declares no scopes:`,
    });
  }
  if (scope === undefined) {
    throw new McpCatalogUnresolvedError({
      cause: `runtime tool ${name} names no scope, and defineAppMcp declares scopes: — it would answer every token`,
    });
  }
  if (!Object.hasOwn(scopes, scope)) {
    throw new McpCatalogUnresolvedError({
      cause: `runtime tool ${name} names scope ${renderCauseValue(scope)}, which scopes: does not declare`,
    });
  }
  return { ...tool, scope };
}

// What follows from an answer alone is worked out once per SET: the same runtime tools in the same
// order, the same groups word for word, under the same declared gates. Nothing of the caller is in it:
// visibility, scope and policy are asked of the finished view on every call, so two callers with one
// set share it and differ there.
//
// A set is recognised by comparing all of it, never by a key somebody has to keep honest. A runtime
// tool is frozen when it is built, so the same object is the same tool; the arrays and groups are the
// app's to change in place, so they are compared with copies made here.

/** What a set costs beside its entries, in entries: its maps, its arrays, its view (2.8 KB of 3.2). */
export const SET_WEIGHT = 12;

/**
 * What one server's kept sets may hold, summed: a set weighs `SET_WEIGHT`, its tools, its groups
 * and the names they list. Four sets of 4,000 grouped tools, or nearly two hundred of 100: 7 to 13 MB,
 * also when it is all groups (measured 2026-12-26). The static tools weigh nothing, because a view
 * reads them through and holds only its own. Nor does the described row of a tool, 0.3 KB: it lives
 * as long as the app keeps the tool. The least recently used set goes first, and the newest stays
 * whatever it weighs, or a catalog above the bound would be built on every request.
 */
export const KEPT_SETS_MAX_ENTRIES = 40_000;

/** A group with each of its fields there, so that a new one cannot be left out below. */
type WholeGroup = {
  readonly [K in keyof Required<McpResourceGroup>]: McpResourceGroup[K];
};

/** What a catalog answered, copied: its tools, and its groups in their order. */
interface Answered {
  readonly tools: readonly McpRuntimeTool[];
  readonly groups: readonly (readonly [name: string, group: WholeGroup])[];
}

interface KeptSet extends Answered {
  readonly resolved: McpResolvedCatalog;
  readonly weight: number;
}

export interface CatalogSets {
  /**
   * What `answer` was resolved to before, or `resolve` of it. Kept once it is merged (`onMerged`), so
   * neither a refusal here nor one of the merge takes the place of a set that works.
   */
  resolve(
    answer: McpRuntimeCatalog,
    resolve: (answer: McpRuntimeCatalog) => McpResolvedCatalog,
  ): McpResolvedCatalog;
}

export function catalogSets(max: number = KEPT_SETS_MAX_ENTRIES): CatalogSets {
  /** The most recently used first. */
  let kept: readonly KeptSet[] = [];
  let gates = toolGateRevision();
  return {
    resolve(answer, resolve) {
      // A gate declared since is on a tool's label, whichever set the tool is in.
      if (gates !== toolGateRevision()) {
        gates = toolGateRevision();
        kept = [];
      }
      const same = kept.find((set) => isSame(set, answer));
      if (same !== undefined) {
        if (kept[0] !== same) kept = [same, ...kept.filter((set) => set !== same)];
        return same.resolved;
      }
      const copy = copyOf(answer);
      // Not the shape a catalog has: its refusal is worded where it always was.
      if (copy === undefined) return resolve(answer);
      const groups = answer.groups === undefined ? {} : { groups: Object.fromEntries(copy.groups) };
      const own: McpRuntimeCatalog = { tools: copy.tools, ...groups };
      const at = gates;
      const resolved = settled(resolve(own), () => {
        if (at !== toolGateRevision()) return;
        // Two first requests may merge one set each: the later one takes the place of the other.
        const others = kept.filter((set) => !isSame(set, own));
        kept = within(max, [{ ...copy, resolved, weight: weightOf(copy) }, ...others]);
      });
      return resolved;
    },
  };
}

const weightOf = (set: Answered): number =>
  set.groups.reduce(
    (sum, [, group]) => sum + 1 + group.tools.length,
    SET_WEIGHT + set.tools.length,
  );

/** The first sets that weigh no more than `max` together, and the first one whatever it weighs. */
function within(max: number, sets: readonly KeptSet[]): readonly KeptSet[] {
  let weight = 0;
  const end = sets.findIndex((set, index) => {
    weight += set.weight;
    return index > 0 && weight > max;
  });
  return end === -1 ? sets : sets.slice(0, end);
}

/** How each field of a group is compared. One entry a field, so a new one cannot be left out. */
const SAME_FIELD: {
  readonly [K in keyof WholeGroup]: (a: WholeGroup, b: McpResourceGroup) => boolean;
} = {
  description: (a, b) => a.description === b.description,
  note: (a, b) => a.note === b.note,
  tools: (a, b) => Array.isArray(b.tools) && sameItems(a.tools, b.tools),
};
const SAME_FIELDS = Object.values(SAME_FIELD);

/** A loop, and over copies that are not frozen: this runs for every tool on every request. */
function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

function isSame(set: Answered, answer: McpRuntimeCatalog): boolean {
  if (!isRecord(answer) || !Array.isArray(answer.tools) || !sameItems(set.tools, answer.tools)) {
    return false;
  }
  const groups = groupsOf(answer.groups);
  return (
    groups !== undefined &&
    groups.length === set.groups.length &&
    set.groups.every(([name, group], index) => {
      const [otherName, other] = groups[index] ?? [];
      return (
        name === otherName && isRecord(other) && SAME_FIELDS.every((sameIn) => sameIn(group, other))
      );
    })
  );
}

/** A copy nobody outside holds, or `undefined` for an answer that is not a catalog's shape. */
function copyOf(answer: McpRuntimeCatalog): Answered | undefined {
  if (!isRecord(answer) || !Array.isArray(answer.tools)) return undefined;
  const groups = groupsOf(answer.groups);
  if (groups === undefined) return undefined;
  const copied: [string, WholeGroup][] = [];
  for (const [name, group] of groups) {
    if (!isRecord(group) || typeof group.description !== 'string') return undefined;
    if (!Array.isArray(group.tools) || group.tools.some((tool) => typeof tool !== 'string')) {
      return undefined;
    }
    const { description, note, tools } = group;
    copied.push([name, { description, note, tools: [...tools] }]);
  }
  return { tools: [...answer.tools], groups: copied };
}

const groupsOf = (
  groups: McpResourceGroups | undefined,
): readonly [string, McpResourceGroup][] | undefined => {
  if (groups === undefined) return [];
  return isRecord(groups) ? Object.entries(groups) : undefined;
};

const isRecord = <T>(value: T): value is T & object => typeof value === 'object' && value !== null;
