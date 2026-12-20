// Whether one update's `groups:` already move every `@ultimat3/*` package as ONE PR: Dependabot puts
// a dependency in the FIRST group it matches, so the group holding the pattern must be the first
// that can match an `@ultimat3/` name, and nothing may narrow it (an exclude, an update type, a
// dependency type, security updates only). A narrowed or shadowed group is the app's to repair.

import { isJsonObject } from '@ultimat3/core';

export type Coverage =
  /** The first group an `@ultimat3/` name can land in holds the pattern, unnarrowed. */
  | { readonly kind: 'grouped' }
  /** No group holds the pattern: inserting the scaffold's group first fixes it. */
  | { readonly kind: 'ungrouped' }
  /** A group holds it but does not move them as one: `group` and `why`, for a manual repair. */
  | { readonly kind: 'restricted'; readonly group: string; readonly why: string };

const UPDATE_TYPES = ['major', 'minor', 'patch'] as const;

const strings = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/**
 * Whether the Dependabot glob `pattern` (`*` matches any run of characters) can match some name
 * starting with `prefix`: a `*` before the prefix ends absorbs the rest of it.
 */
export function reaches(pattern: string, prefix: string): boolean {
  for (let at = 0; at < pattern.length; at += 1) {
    if (pattern[at] === '*' || at >= prefix.length) return true;
    if (pattern[at] !== prefix[at]) return false;
  }
  return pattern.length > prefix.length;
}

function narrowed(group: Readonly<Record<string, unknown>>, prefix: string): string | undefined {
  const excluded = strings(group['exclude-patterns']).filter((item) => reaches(item, prefix));
  if (excluded.length > 0) return `its exclude-patterns leave out ${excluded.join(', ')}`;
  if (group['update-types'] !== undefined) {
    const types = strings(group['update-types']);
    const missing = UPDATE_TYPES.filter((type) => !types.includes(type));
    if (missing.length > 0) return `its update-types leave out ${missing.join(', ')}`;
  }
  if (group['dependency-type'] !== undefined) {
    return `its dependency-type ${String(group['dependency-type'])} leaves the other dependency type out`;
  }
  const applies = group['applies-to'];
  if (applies !== undefined && applies !== 'version-updates') {
    return `its applies-to ${String(applies)} leaves version updates out`;
  }
  return undefined;
}

/** The verdict on one update's `groups` mapping, for the glob `pattern` (`@ultimat3/*`). */
export function coverage(groups: Readonly<Record<string, unknown>>, pattern: string): Coverage {
  const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
  const entries = Object.entries(groups).flatMap(([name, group]) =>
    isJsonObject(group) ? [{ name, group, patterns: strings(group['patterns']) }] : [],
  );
  const holder = entries.find((entry) => entry.patterns.includes(pattern));
  if (holder === undefined) return { kind: 'ungrouped' };
  const first = entries.find((entry) => entry.patterns.some((item) => reaches(item, prefix)));
  if (first !== undefined && first !== holder) {
    return {
      kind: 'restricted',
      group: holder.name,
      why: `the earlier group ${first.name} takes @ultimat3/ names first (Dependabot uses the first group a dependency matches)`,
    };
  }
  const why = narrowed(holder.group, prefix);
  return why === undefined ? { kind: 'grouped' } : { kind: 'restricted', group: holder.name, why };
}
