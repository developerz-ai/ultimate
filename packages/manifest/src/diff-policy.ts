// How the policy of an action, a query or a channel moved: who passed before, and is any of them
// refused now.
//
// The flat `permissions` list says which grants a policy names and not what joins them, so
// `or(a, b)` and `and(a, b)` read the same there (#1878). The label says it: `and(…)` and `or(…)`
// over permissions, as `@ultimat3/policy` writes them. A label holding anything else is not
// judged, and the flat lists are compared instead, which over-reports.

import type { ManifestChange } from './diff-change';

/** Any fact that names the permissions it requires — an action, a query, a channel. */
export interface PermissionBearing {
  readonly permissions: readonly string[];
}

/** A fact with a policy: its label, and every permission the label names. */
interface Guarded extends PermissionBearing {
  readonly policy: string | null;
}

/** Every smallest set of grants the policy admits: an `or` of `and`s. */
type Admits = readonly ReadonlySet<string>[];

/** Past this many sets a policy is not judged here: nested alternatives multiply. */
const MAX_SETS = 256;

const holds = (grants: ReadonlySet<string>, admits: Admits): boolean =>
  admits.some((set) => [...set].every((permission) => grants.has(permission)));

/** `a, or(b, c)` → `a` and `or(b, c)`; `undefined` when the brackets do not close. */
function clausesOf(list: string): readonly string[] | undefined {
  const clauses: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < list.length; at += 1) {
    const char = list[at];
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (char === ',' && depth === 0) {
      clauses.push(list.slice(start, at).trim());
      start = at + 1;
    }
    if (depth < 0) return undefined;
  }
  return depth === 0 ? [...clauses, list.slice(start).trim()] : undefined;
}

/** The sets `label` admits, its permissions noted in `named`; `undefined` when it is not judged. */
function admitsOf(
  label: string,
  permissions: ReadonlySet<string>,
  named: Set<string>,
): Admits | undefined {
  if (permissions.has(label)) {
    named.add(label);
    return [new Set([label])];
  }
  const joined = /^(and|or)\((.*)\)$/.exec(label);
  const clauses = joined === null ? undefined : clausesOf(joined[2] ?? '');
  if (joined === null || clauses === undefined) return undefined;
  let admits: Admits = joined[1] === 'and' ? [new Set()] : [];
  for (const clause of clauses) {
    const own = admitsOf(clause, permissions, named);
    if (own === undefined) return undefined;
    admits =
      joined[1] === 'and'
        ? admits.flatMap((set) => own.map((other) => new Set([...set, ...other])))
        : [...admits, ...own];
    if (admits.length > MAX_SETS) return undefined;
  }
  return admits;
}

/** `undefined` for `allow`, `deny(…)`, `not(…)`, and a label its `permissions` do not bear out. */
function judged(fact: Guarded): Admits | undefined {
  const permissions = readPermissions(fact);
  if (typeof fact.policy !== 'string' || permissions === undefined) return undefined;
  const listed = new Set(permissions);
  const named = new Set<string>();
  const admits = admitsOf(fact.policy, listed, named);
  return named.size === listed.size ? admits : undefined;
}

/**
 * The change between two policies. A caller who passed and is refused now is breaking, and named;
 * a policy that only admits more is additive; one written differently for the same callers is
 * internal. A predicate is not in a label, so a changed one is not seen here.
 */
export function diffPolicy(
  path: string,
  before: Guarded,
  after: Guarded,
): readonly ManifestChange[] {
  const moved = `policy ${before.policy ?? 'none'} -> ${after.policy ?? 'none'}`;
  const change = (kind: ManifestChange['kind'], detail: string): ManifestChange => ({
    kind,
    path: `${path}.policy`,
    detail,
  });
  const admitted = judged(before);
  const admits = judged(after);
  if (admitted === undefined || admits === undefined) {
    return [
      ...(before.policy === after.policy ? [] : [change('breaking', moved)]),
      ...diffPermissions(path, before, after),
    ];
  }
  if (before.policy === after.policy) return [];
  const refused = admitted.find((grants) => !holds(grants, admits));
  if (refused !== undefined) {
    const grants = [...refused].sort().join(' and ');
    return [change('breaking', `${moved}; a caller holding only ${grants} is refused`)];
  }
  return admits.every((grants) => holds(grants, admitted))
    ? [change('internal', `${moved}; the same callers pass`)]
    : [change('additive', `${moved}; access widened`)];
}

/**
 * The permissions an operation REQUIRES, and the direction each move points.
 *
 * Gaining one is breaking: every caller holding yesterday's grant set is refused by an operation
 * that served them, and the failure arrives at runtime as a 403 with nothing in the build that
 * said so. Losing one is additive — nothing that worked stops working — but it is still reported,
 * because a grant quietly dropped from an operation is a widening of access a reviewer has to see.
 *
 * Every permission is taken as required, which is not so under an `or(…)`: `diffPolicy` asks this
 * only when a label cannot be judged.
 */
export function diffPermissions(
  path: string,
  before: PermissionBearing,
  after: PermissionBearing,
): readonly ManifestChange[] {
  const declared = readPermissions(before);
  const next = readPermissions(after);
  // Absence is no evidence, on either side. Unlike `mcp.expose` there is no value to fold it
  // into: `[]` asserts "this operation requires nothing", so reading an absent field as `[]`
  // would report every permission of every operation as newly required the first time an app
  // diffs against a manifest written before the field existed — a wall of false breakings for
  // an upgrade that changed no authorization at all.
  if (declared === undefined || next === undefined) return [];

  const changes: ManifestChange[] = [];
  const declaredSet = new Set(declared);
  const nextSet = new Set(next);
  for (const permission of next) {
    if (!declaredSet.has(permission)) {
      changes.push({
        kind: 'breaking',
        path: `${path}.permissions.${permission}`,
        detail: 'now required; callers granted the old set are refused',
      });
    }
  }
  for (const permission of declared) {
    if (!nextSet.has(permission)) {
      changes.push({
        kind: 'additive',
        path: `${path}.permissions.${permission}`,
        detail: 'no longer required; access widened',
      });
    }
  }
  return changes;
}

/** The list as the FILE carries it, or `undefined` when it carries nothing this can compare. */
function readPermissions(fact: PermissionBearing): readonly string[] | undefined {
  const value: unknown = fact.permissions;
  if (!Array.isArray(value)) return undefined;
  return value.every((entry) => typeof entry === 'string')
    ? (value as readonly string[])
    : undefined;
}
