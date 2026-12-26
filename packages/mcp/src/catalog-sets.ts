// What a per-caller catalog answers is asked on every request; what follows from the answer alone is
// worked out once per SET: the same runtime tools in the same order, the same groups word for word,
// under the same declared gates. Nothing of the caller is in it: visibility, scope and policy are
// asked of the finished view on every call, so two callers with one set share it and differ there.
//
// A set is recognised by comparing all of it, never by a key somebody has to keep honest. A runtime
// tool is frozen when it is built, so the same object is the same tool; the arrays and groups are the
// app's to change in place, so they are compared with copies made here.

import { toolGateRevision } from '@ultimat3/action';
import type { McpRuntimeCatalog } from './app-catalog';
import type { McpResourceGroup, McpResourceGroups } from './meta-surface';
import type { McpRuntimeTool } from './runtime-tool';
import type { McpResolvedCatalog } from './server-catalog';
import { settled } from './server-catalog';

/**
 * The tools one server's kept sets may hold, summed: four sets of 4,000, or nearly two hundred of 100.
 * That is under 4 MB beside the tools themselves (0.75 MB for a set of 4,000, measured 2026-12-26),
 * and a comparison reads no more than this either. The least recently used set goes first, and the
 * newest stays whatever it weighs, or a catalog above the bound would be built on every request.
 */
export const KEPT_SETS_MAX_TOOLS = 20_000;

/** What a catalog answered, copied: its tools, and its groups in their order. */
interface Answered {
  readonly tools: readonly McpRuntimeTool[];
  readonly groups: readonly (readonly [name: string, group: Required<McpResourceGroup>])[];
}

interface KeptSet extends Answered {
  readonly resolved: McpResolvedCatalog;
  readonly weight: number;
}

export interface CatalogSets {
  /** What `answer` was resolved to before, or `resolve` of it: a throw is kept by nobody. */
  resolve(
    answer: McpRuntimeCatalog,
    resolve: (answer: McpRuntimeCatalog) => McpResolvedCatalog,
  ): McpResolvedCatalog;
}

export function catalogSets(max: number = KEPT_SETS_MAX_TOOLS): CatalogSets {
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
      const resolved = settled(resolve({ tools: copy.tools, ...groups }));
      kept = within(max, [{ ...copy, resolved, weight: 1 + copy.tools.length }, ...kept]);
      return resolved;
    },
  };
}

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
  readonly [K in keyof Required<McpResourceGroup>]: (
    a: Required<McpResourceGroup>,
    b: McpResourceGroup,
  ) => boolean;
} = {
  description: (a, b) => a.description === b.description,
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
  const copied: [string, Required<McpResourceGroup>][] = [];
  for (const [name, group] of groups) {
    if (!isRecord(group) || typeof group.description !== 'string') return undefined;
    if (!Array.isArray(group.tools) || group.tools.some((tool) => typeof tool !== 'string')) {
      return undefined;
    }
    copied.push([name, { description: group.description, tools: [...group.tools] }]);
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
