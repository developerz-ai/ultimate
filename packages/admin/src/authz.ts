// ONE authz seam for the whole admin. Every surface — the rendered button, the HTTP call
// behind it, the MCP tool, the nav item, the search result — asks this interface and nobody
// re-implements the question. That is the invariant the admin exists to keep: the UI cannot
// show what the call would refuse.
//
// The interface is structural on purpose: `policyAuthz()` in policy-bridge.ts adapts
// @ultimat3/policy into it, a host app can supply its own, and tests can supply a stub —
// but there is still exactly one decision per request.

import type { ActorFactMap, ActorKind, ActorOrigin } from '@ultimat3/core';
import { ADMIN_PERMISSION_SPEC, type AdminPermission } from './permissions';

export interface AdminActor {
  readonly id: string;
  /**
   * Core's `Actor.kind`, so a rule that refuses agents (`actor.kind === 'agent'`) fires on the
   * admin as on every other surface. Absent: `'user'`, what every hand-built `AdminActor` was.
   * `policy-bridge.ts` rebuilt each caller as a user, so an agent over admin MCP or a queued batch
   * chunk passed a rule written to refuse it.
   */
  readonly kind?: ActorKind;
  /** Core's `Actor.scopes` (framework capabilities, `tenancy:cross`) — never an MCP token's. */
  readonly scopes?: readonly string[];
  /** Set under `impersonate()`: who is really acting. A rule refusing impersonation reads it. */
  readonly onBehalfOf?: ActorOrigin;
  /**
   * The tenant this operator acts under. NOT optional in practice on a multi-tenant app: the
   * admin's subject reached `policyAuthz` with `orgId: undefined`, so an org-scoped rule could
   * not fire and a role-only rule allowed — while `adminList`/`adminSearch` add no tenant
   * predicate of their own. Absent still means "single-tenant app", which is why the type keeps
   * it optional; a rule that reads it must fail closed on `undefined` like any other policy.
   */
  readonly orgId?: string;
  readonly roles?: readonly string[];
  /**
   * Direct grants — `Actor.permissions`, held with or without a role (a break-glass account, a
   * staff session not yet enrolled in MFA). The request pipeline decides on roles AND these; the
   * admin read roles only, so a route the pipeline opened answered a 403 screen.
   */
  readonly permissions?: readonly string[];
  /**
   * The app's own facts (`ActorFacts`), as its routes resolved them: a rule that reads one decides
   * here as it does there. They live for the request. An audit entry and a queued chunk hold no
   * value of one, and a rule that reads one from the queue is refused (`batch-facts.ts`).
   */
  readonly facts?: ActorFactMap | undefined;
  /** BCP-47. Drives every `t()` call and every `Intl` format in the admin. */
  readonly locale?: string;
  /** IANA zone. The admin refuses to render a timestamp without one. */
  readonly timeZone?: string;
}

/** What a decision is about: an entity row, an action's input, or nothing (a page). */
export interface AdminSubject {
  readonly entity?: string;
  readonly id?: string;
  readonly input?: unknown;
  /**
   * The already-loaded row, for a row-level rule. `null` means "no row was loaded", which the
   * policy layer treats as no evidence of permission — same contract as an `action`'s `row:`
   * loader. Absent entirely means the surface has no row to load (a list page, a create form).
   *
   * Without it every admin decision evaluated with `row: null` and `input = { entity, id }`, so
   * an ownership rule could not fire at all and the coarse `admin:read` + `<entity>:read` pair
   * was the only gate on a single row.
   */
  readonly row?: unknown;
}

export interface AdminDecision {
  readonly allowed: boolean;
  readonly permission: string;
  /** An i18n key or a policy rule name — never a sentence. Rendered by the caller. */
  readonly reason: string;
  /** Rule-by-rule trace, shown verbatim in the `/_x` policy panel. */
  readonly trace: readonly string[];
}

export interface AdminAuthzQuery {
  readonly permission: string;
  readonly actor: AdminActor;
  readonly subject?: AdminSubject;
}

export interface AdminAuthz {
  decide(query: AdminAuthzQuery): AdminDecision;
}

export function adminAllowed(
  permission: string,
  reason: string,
  trace: readonly string[] = [],
): AdminDecision {
  return { allowed: true, permission, reason, trace };
}

export function adminDenied(
  permission: string,
  reason: string,
  trace: readonly string[] = [],
): AdminDecision {
  return { allowed: false, permission, reason, trace };
}

/**
 * Every permission must hold. The first denial wins, and carries its own reason.
 *
 * An EMPTY list is refused, never granted. `permissions[length - 1] ?? ''` used to fall through to
 * `adminAllowed('')`, so a declared-but-empty gate opened for every actor, anonymous included — and the
 * decision it returned named no permission at all. `visibleNav` hands an author's
 * `item.permissions` straight here, so `permissions: []` on a nav item was that gate. `pages.ts`
 * already refuses an empty page list at declaration time (`X_ADMIN_PAGE_UNGUARDED`); this is the
 * same rule at the seam every surface shares, which is where the ones that never pass through
 * `defineAdmin` are decided.
 */
export function decideAll(
  authz: AdminAuthz,
  permissions: readonly string[],
  actor: AdminActor,
  subject?: AdminSubject,
): AdminDecision {
  if (permissions.length === 0) {
    return adminDenied('', 'admin.policy.none-declared', [
      'no permission was declared for this surface, so there is nothing to satisfy',
    ]);
  }
  const trace: string[] = [];
  for (const permission of permissions) {
    const decision = authz.decide(
      subject === undefined ? { permission, actor } : { permission, actor, subject },
    );
    trace.push(`${permission}: ${decision.allowed ? 'allow' : 'deny'} (${decision.reason})`);
    if (!decision.allowed)
      return adminDenied(permission, decision.reason, [...trace, ...decision.trace]);
  }
  const last = permissions[permissions.length - 1] ?? '';
  return adminAllowed(last, 'admin.policy.all-granted', trace);
}

export function isAllowed(
  authz: AdminAuthz,
  permissions: readonly string[],
  actor: AdminActor,
  subject?: AdminSubject,
): boolean {
  return decideAll(authz, permissions, actor, subject).allowed;
}

const impliedBy = (permission: string): readonly string[] => {
  // `Object.hasOwn` first, never the bare index read. `permission` is any string at runtime and
  // the table is a plain object, so the read consulted the PROTOTYPE CHAIN: an app that merges
  // untrusted JSON (the ordinary prototype-pollution shape) could give any granted permission an
  // `implies` the spec table never declared, and `expandPermissions` walks it. Fourth instance of
  // the class in the framework, after i18n's catalog lookup, schema's `coerce` and mcp's
  // `validate-args`. The cast was the tell that the key is not known to be a member.
  if (!Object.hasOwn(ADMIN_PERMISSION_SPEC, permission)) return [];
  const spec: { readonly implies: readonly string[] } | undefined =
    ADMIN_PERMISSION_SPEC[permission as AdminPermission];
  return spec?.implies ?? [];
};

/** Transitive closure of the admin permission implications (`destroy` ⇒ `write` ⇒ `read`). */
export function expandPermissions(granted: readonly string[]): readonly string[] {
  const out = new Set<string>();
  const walk = (permission: string): void => {
    if (out.has(permission)) return;
    out.add(permission);
    for (const next of impliedBy(permission)) walk(next);
  };
  for (const permission of granted) walk(permission);
  return [...out].sort();
}

/**
 * The admin permissions whose grant carries `permission` — `admin:write` is carried by
 * `admin:destroy`. The inverse of `expandPermissions`, so an authz that decides one name at a time
 * (`roleAuthz`) answers exactly what a grant-list authz answers for the same grants.
 */
export function impliersOf(permission: string): readonly string[] {
  return Object.keys(ADMIN_PERMISSION_SPEC).filter(
    (candidate) => candidate !== permission && expandPermissions([candidate]).includes(permission),
  );
}

/**
 * A grant-list authz for tests, seeds, and `x dev --actor`. Production always goes through
 * `policyAuthz()` so the app's real rules (ownership, org scoping) are the ones evaluated.
 */
export function staticAuthz(granted: readonly string[]): AdminAuthz {
  const set = new Set(expandPermissions(granted));
  return {
    decide({ permission }): AdminDecision {
      return set.has(permission)
        ? adminAllowed(permission, 'admin.policy.granted', [`static: ${permission} in grant list`])
        : adminDenied(permission, 'admin.policy.not-granted', [
            `static: ${permission} not in [${[...set].join(', ')}]`,
          ]);
    },
  };
}

/** No actor, no grants. The default for an unauthenticated request. */
export const anonymousAuthz: AdminAuthz = staticAuthz([]);
