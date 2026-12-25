// The declaration registries: `policies` (a permission, where it is enforced), `errorCodes` (a
// code, the package that owns it) and an operation's declared `errors:`. Each is keyed by a string
// a consumer matches on — a permission it grants, a code it branches on — so losing an entry is
// breaking and the metadata beside it is internal.

import type { ManifestChange } from './diff-change';
import { diffScalar, index } from './diff-change';
import type { ErrorCodeFact, PolicyFact } from './schema';

export function diffPolicies(
  before: readonly PolicyFact[],
  after: readonly PolicyFact[],
): readonly ManifestChange[] {
  const changes: ManifestChange[] = [];
  const afterByName = index(after, (p) => p.permission);
  const beforeByName = index(before, (p) => p.permission);

  for (const policy of before) {
    const next = afterByName.get(policy.permission);
    const path = `policies.${policy.permission}`;
    if (next === undefined) {
      // The rule this permission names is enforced nowhere now; an actor holding the grant is
      // the only thing left that still believes in it.
      changes.push({ kind: 'breaking', path, detail: 'policy removed' });
      continue;
    }
    changes.push(
      ...diffScalar(
        'internal',
        `${path}.description`,
        policy.description,
        next.description,
        (from, to) => `description "${from}" -> "${to}"`,
      ),
    );
    // A NEW enforcement site refuses callers that reached that surface yesterday; one dropped widens
    // access and is reported, never fatal.
    changes.push(...diffEnforcedIn(path, policy.enforcedIn, next.enforcedIn));
  }
  for (const policy of after) {
    if (!beforeByName.has(policy.permission)) {
      changes.push({
        kind: 'additive',
        path: `policies.${policy.permission}`,
        detail: 'policy added',
      });
    }
  }
  return changes;
}

/**
 * `action:<name>` and `query:<name>`: the operation carries its own policy, and its own line says
 * whether a caller is refused. Read here as well, a new action under a permission already in use
 * was a break nobody could make, and a rule that widened was reported as one more.
 */
const isOperation = (site: string): boolean => /^(action|query):/.test(site);

function diffEnforcedIn(
  path: string,
  before: readonly string[],
  after: readonly string[],
): readonly ManifestChange[] {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return [
    ...after
      .filter((site) => !beforeSet.has(site))
      .map((site) => ({
        kind: isOperation(site) ? ('internal' as const) : ('breaking' as const),
        path: `${path}.enforcedIn.${site}`,
        detail: isOperation(site)
          ? 'now enforced here'
          : 'now enforced here; callers that reached this surface are refused',
      })),
    ...before
      .filter((site) => !afterSet.has(site))
      .map((site) => ({
        kind: isOperation(site) ? ('internal' as const) : ('additive' as const),
        path: `${path}.enforcedIn.${site}`,
        detail: isOperation(site)
          ? 'no longer enforced here'
          : 'no longer enforced here; access widened',
      })),
  ];
}

export function diffErrorCodes(
  before: readonly ErrorCodeFact[],
  after: readonly ErrorCodeFact[],
): readonly ManifestChange[] {
  const changes: ManifestChange[] = [];
  const afterByCode = index(after, (e) => e.code);
  const beforeByCode = index(before, (e) => e.code);

  for (const fact of before) {
    const next = afterByCode.get(fact.code);
    const path = `errorCodes.${fact.code}`;
    if (next === undefined) {
      // A code is stable forever once shipped — every `catch` matching on it, every runbook and
      // every `x errors explain` argument stops resolving the moment it leaves the file.
      changes.push({ kind: 'breaking', path, detail: 'error code removed' });
      continue;
    }
    // Which package declares it is a fact about the framework, not about the caller: the code
    // string is what anyone matches on, and it did not move.
    changes.push(
      ...diffScalar(
        'internal',
        `${path}.package`,
        fact.package,
        next.package,
        (from, to) => `owner ${from} -> ${to}`,
      ),
    );
  }
  for (const fact of after) {
    if (!beforeByCode.has(fact.code)) {
      changes.push({
        kind: 'additive',
        path: `errorCodes.${fact.code}`,
        detail: 'error code added',
      });
    }
  }
  return changes;
}

/**
 * An action's or a query's `errors:` (`ActionFact.errors`, `QueryFact.errors`), code by code: a
 * caller branches on each, so a code leaving the list is breaking and one joining it additive.
 * Absent is the open contract — declaring a list adds a promise, dropping it withdraws every one.
 * For `diffActions`/`diffQueries` to call per operation, with the operation's dotted path.
 */
export function diffDeclaredErrors(
  path: string,
  before: readonly string[] | undefined,
  after: readonly string[] | undefined,
): readonly ManifestChange[] {
  if (before === undefined && after === undefined) return [];
  if (before === undefined) {
    return [{ kind: 'additive', path: `${path}.errors`, detail: 'errors declared' }];
  }
  if (after === undefined) {
    return [
      {
        kind: 'breaking',
        path: `${path}.errors`,
        detail: 'errors list removed; the codes it declared are no longer a contract',
      },
    ];
  }
  const kept = new Set(after);
  const had = new Set(before);
  return [
    ...[...before]
      .sort()
      .filter((code) => !kept.has(code))
      .map((code) => ({
        kind: 'breaking' as const,
        path: `${path}.errors.${code}`,
        detail: 'declared error removed; a caller branching on it is no longer told it can happen',
      })),
    ...[...after]
      .sort()
      .filter((code) => !had.has(code))
      .map((code) => ({
        kind: 'additive' as const,
        path: `${path}.errors.${code}`,
        detail: 'declared error added',
      })),
  ];
}
