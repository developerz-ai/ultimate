// Single responsibility: who is making the request. `agent` is a first-class kind because
// every action is also an MCP tool, and MCP callers go through the same authz as humans.
//
// `ActorFacts` is the extension seam: an app declares its own authz facts once, by module
// augmentation, and they ride on the SAME actor every surface already hands the policy layer —
// so a relational rule ("a friend of the author") never needs a second authz path.

/** `agent` = an MCP/LLM caller acting on behalf of a user or a service. */
export type ActorKind = 'user' | 'service' | 'agent' | 'anonymous';

export const ACTOR_KINDS = ['user', 'service', 'agent', 'anonymous'] as const;

/**
 * **The channel for every app-specific fact about who is calling.** `Actor` itself carries only
 * what every app has — `kind`, `id`, `orgId`, `roles`, `scopes` — and it never grows a field for
 * one app's vocabulary. A `memberId`, a `tz`, a plan tier, the friend set, the block set, the org
 * row: each is declared here, by module augmentation, and resolved ONCE per request, because a
 * policy predicate is synchronous and may not query.
 *
 * ```ts
 * declare module '@ultimat3/core' {
 *   interface ActorFacts {
 *     readonly memberId: string;
 *     readonly tz: string;
 *     readonly viewer: Viewer;
 *   }
 * }
 * ```
 *
 * Then `withFacts(actor, { memberId, tz })` at the request boundary and `actorFact(actor,
 * 'memberId')` everywhere else. Do not thread a second identity object beside the actor and do
 * not ask for a field on `Actor`/`ActorInit`: a fact declared here rides the SAME actor every
 * surface already hands the policy layer, so a relational rule never needs a second authz path.
 *
 * Same shape as `CtxServices` and `PermissionRegistry`, for the same reason: the app declares
 * once and every reader — predicate, action handler, component — is typed from that declaration
 * without a single surface package learning the app's vocabulary.
 */
export interface ActorFacts {
  /** Phantom member; never augment or read this key. */
  readonly __ultimate?: never;
}

/**
 * Generic over the interface so `type-pins.ts` can instantiate the machinery against a sample
 * fact set. Augmenting `ActorFacts` inside the framework would declare that fact for every app.
 */
export type FactKeysOf<F> = Exclude<keyof F, '__ultimate'>;

export type FactMapOf<F> = { readonly [K in FactKeysOf<F>]?: F[K] | undefined };

export type ActorFactKey = FactKeysOf<ActorFacts>;

/**
 * Every declared fact, each independently absent.
 *
 * Optional per key, and that is the load-bearing decision: nothing can prove a fact was
 * resolved — an actor is also minted by a test, a job runner and an MCP token exchange — so an
 * unresolved fact reads as `undefined` and a predicate must branch on it. An absent fact is not
 * a satisfied one, and here that is a type error rather than a convention.
 */
export type ActorFactMap = FactMapOf<ActorFacts>;

/**
 * Who is REALLY acting, when the effective actor is someone else. Two fields, both bounded and
 * both already log-safe — a support engineer's id and kind, never their email or name.
 */
export interface ActorOrigin {
  readonly actorId: string;
  readonly actorKind: ActorKind;
}

export interface Actor {
  readonly kind: ActorKind;
  readonly id: string;
  readonly orgId?: string | undefined;
  /** Application roles (`admin`, `editor`). Unrelated to the runtime `Role`. */
  readonly roles: readonly string[];
  /**
   * FRAMEWORK capabilities, checked with `hasScope()`. One reader in the whole framework —
   * `@ultimat3/entity`'s `crossTenant()`, gating `tenancy:cross` — and that narrowness is the
   * point: a scope is an escape hatch the framework itself honours, never the app's authz
   * vocabulary. That is `roles` and `permissions`, which `@ultimat3/policy` reads.
   */
  readonly scopes: readonly string[];
  /**
   * DIRECT grants, bypassing roles: what a service token or a break-glass account holds
   * (`post:publish`). `@ultimat3/policy` flattens these together with every grant `roles` expands
   * to, so the two are one set by the time a predicate runs, and neither is `scopes`.
   *
   * Declared here rather than on policy's own `Actor` (`As of 2026-08-19`). It was policy's, which
   * made it unreachable from the one place actors are built: core is tier 0 and cannot import
   * policy, so `build()` below had no field to carry and `userActor({ permissions })` compiled and
   * silently discarded the argument. Every caller worked around it with
   * `{ ...userActor({ id }), permissions: [...] }` — a spread over a frozen actor, producing an
   * UNFROZEN one — so the fixtures proving authz had a shape no request ever mints. `@ultimat3/auth`
   * carried a second, hand-synced copy of the declaration for the same tier reason.
   */
  readonly permissions: readonly string[];
  /** App-declared facts. Read it through `actorFact()`; never logged — `actorLabel` is id-only. */
  readonly facts?: ActorFactMap | undefined;
  /**
   * Set by `impersonate()`. Its absence is a positive statement — this actor is acting for
   * themselves — which is what makes a refund issued during impersonation distinguishable from
   * one the customer issued. Every surface that renders an actor renders this with it.
   */
  readonly onBehalfOf?: ActorOrigin | undefined;
  /**
   * The actor's SAVED language and IANA zone — the `user` rung of `@ultimat3/i18n`'s
   * `resolveLocale` and `@ultimat3/time`'s `resolveTimeZone`. Whoever authenticates sets them from
   * the user record; `@ultimat3/http` re-resolves `ctx.locale` / `ctx.tz` with them once the actor
   * is known, so a cookie the reader chose still wins exactly where those owners say it does.
   */
  readonly locale?: string | undefined;
  readonly tz?: string | undefined;
  /**
   * The id of the sign-in session this request authenticated with. `@ultimat3/auth` sets it on the
   * actor of a cookie sign-in (`authenticate`, `login`, `completeMfa`, a link, passkey or OAuth
   * sign-in) and on no other actor it builds — an api key's, an agent's, a service's. The
   * constructors keep an explicit value, as a test passing one wants. Not a credential: it is the
   * public half of the cookie, the id a device list and `revokeSession` already name. What a
   * sign-in OWNS hangs off it — a push device is removed when this session ends.
   */
  readonly sessionId?: string | undefined;
}

export interface ActorInit {
  readonly id: string;
  readonly orgId?: string | undefined;
  readonly roles?: readonly string[] | undefined;
  readonly scopes?: readonly string[] | undefined;
  /** Direct grants. Absent means none — never "inherit some"; there is nothing to inherit from. */
  readonly permissions?: readonly string[] | undefined;
  readonly facts?: ActorFactMap | undefined;
  /** For a session that already recorded an impersonation; `impersonate()` sets it otherwise. */
  readonly onBehalfOf?: ActorOrigin | undefined;
  /** Saved preferences — see `Actor.locale`. */
  readonly locale?: string | undefined;
  readonly tz?: string | undefined;
  /** The sign-in session — see `Actor.sessionId`. */
  readonly sessionId?: string | undefined;
}

const NO_FACTS: ActorFactMap = Object.freeze({});

/** Every fact map with a withheld fact in it: these cross to a new actor unread, never by a spread. */
const WITHHELD = new WeakSet<object>();

/**
 * Facts an actor HAS and this process was not handed: a queue carries their names, never their
 * values. Reading one calls `onRead`, through `actorFact()` and `actor.facts` alike, and `onRead`
 * throws to refuse it, so a rule never takes "not carried" for "not set". One that returns answers
 * `undefined` in the fact's place: only for a read that decides nothing, and the caller's to know
 * (`@ultimat3/admin` lets the app's services be built that way, then refuses). Building an actor from
 * the map, and `withFacts` on that actor, read nothing; a fact resolved again there replaces this one.
 */
export function withheldFacts(
  names: readonly string[],
  onRead: (fact: string) => undefined,
): ActorFactMap {
  // Enumerable, so a copy of the map is refused too: one that lost the fact would say "not set".
  const facts = Object.fromEntries(
    names.map((name) => [name, { get: () => onRead(name), enumerable: true }]),
  );
  return withheld(Object.defineProperties({}, facts));
}

const withheld = (facts: object): ActorFactMap => {
  WITHHELD.add(facts);
  return Object.freeze(facts);
};

/** Whether reading this fact is refused. Never on the barrel: a rule reads the fact, and is told. */
export const isWithheldFact = (facts: ActorFactMap, name: string): boolean =>
  WITHHELD.has(facts) && Object.getOwnPropertyDescriptor(facts, name)?.get !== undefined;

/**
 * The names of the facts an actor holds, one that holds `undefined` and a withheld one included: a rule
 * may ask whether the fact is there. Reads none. A fact under a symbol has no name, and is not here:
 * `Object.getOwnPropertySymbols(actor.facts ?? {})` says whether there is one.
 */
export function factNames(
  actor: { readonly facts?: ActorFactMap | undefined } | null | undefined,
): readonly string[] {
  return Object.getOwnPropertyNames(actor?.facts ?? NO_FACTS);
}

/** One frozen map out of two, a later fact winning. */
function joinFacts(base: ActorFactMap = NO_FACTS, later: ActorFactMap = NO_FACTS): ActorFactMap {
  const crosses = (facts: ActorFactMap): boolean => WITHHELD.has(facts);
  if (!crosses(base) && !crosses(later)) return Object.freeze({ ...base, ...later });
  const own = (facts: ActorFactMap) =>
    Object.getOwnPropertyDescriptors(crosses(facts) ? facts : { ...facts });
  return withheld(Object.defineProperties({}, { ...own(base), ...own(later) }));
}

const ANONYMOUS: Actor = Object.freeze({
  kind: 'anonymous',
  id: 'anonymous',
  roles: Object.freeze([]),
  scopes: Object.freeze([]),
  permissions: Object.freeze([]),
  facts: NO_FACTS,
});

function build(kind: ActorKind, init: ActorInit): Actor {
  return Object.freeze({
    kind,
    id: init.id,
    orgId: init.orgId,
    roles: Object.freeze([...(init.roles ?? [])]),
    scopes: Object.freeze([...(init.scopes ?? [])]),
    // Copied and frozen like the two above, and for the sharper reason: this list IS the actor's
    // authz. Handing back the caller's array would let whoever still holds it `push` a grant into
    // a decision already made about a frozen actor.
    permissions: Object.freeze([...(init.permissions ?? [])]),
    facts: joinFacts(init.facts),
    onBehalfOf: init.onBehalfOf === undefined ? undefined : Object.freeze({ ...init.onBehalfOf }),
    // Absent keys, not `undefined` ones: an actor is compared and serialised in tests and logs.
    ...(init.locale === undefined ? {} : { locale: init.locale }),
    ...(init.tz === undefined ? {} : { tz: init.tz }),
    ...(init.sessionId === undefined ? {} : { sessionId: init.sessionId }),
  });
}

export function userActor(init: ActorInit): Actor {
  return build('user', init);
}

export function serviceActor(init: ActorInit): Actor {
  return build('service', init);
}

/** An MCP or LLM caller. `orgId` and `scopes` are mandatory in practice — authz is identical. */
export function agentActor(init: ActorInit): Actor {
  return build('agent', init);
}

export function anonymousActor(): Actor {
  return ANONYMOUS;
}

export function isActorKind(value: unknown): value is ActorKind {
  return typeof value === 'string' && (ACTOR_KINDS as readonly string[]).includes(value);
}

export function isAnonymous(actor: Actor): boolean {
  return actor.kind === 'anonymous';
}

/**
 * The context's actor as a policy reads it: core models "nobody" as the anonymous actor, policy as
 * `null` — the value that turns a missing session into `X_UNAUTHENTICATED` instead of a bare
 * denial. Declared here, once, so action, query, MCP and a page all map it the same way.
 */
export function actorOf(ctx: { readonly actor: Actor }): Actor | null {
  return isAnonymous(ctx.actor) ? null : ctx.actor;
}

export function hasRole(actor: Actor, role: string): boolean {
  return actor.roles.includes(role);
}

export function hasScope(actor: Actor, scope: string): boolean {
  return actor.scopes.includes(scope);
}

/**
 * Whether one permission grant reaches `wanted`: `*` reaches everything, `<prefix>:*` every name
 * beginning `<prefix>:` (any depth), anything else only itself. The PREFIX, never the first
 * segment: `billing:invoice:*` read as "all of `billing`" granted refunds to an invoice clerk.
 * Here, at tier 0, because `@ultimat3/policy` (`can()`) and `@ultimat3/auth` (an API key's cut
 * to its owner) are one tier and may not share a copy — two copies were how it drifted.
 */
export function grantCovers(grant: string, wanted: string): boolean {
  if (grant === '*' || grant === wanted) return true;
  return grant.endsWith(':*') && wanted.startsWith(grant.slice(0, -1));
}

/**
 * Attach resolved facts to an actor, once, at the request boundary — the one place that already
 * awaited the database. Returns a new frozen actor, so the actor a predicate reads later cannot
 * be edited under it; later facts win over earlier ones for the same key.
 */
export function withFacts(actor: Actor, facts: ActorFactMap): Actor {
  return Object.freeze({ ...actor, facts: joinFacts(actor.facts, facts) });
}

/**
 * The one way to read a declared fact. Takes `Actor | null` because that is exactly what a policy
 * predicate is handed, and returns `undefined` for an anonymous, absent or unresolved actor —
 * which is what makes "absent fact" a denial by construction rather than by review.
 */
export function actorFact<K extends ActorFactKey>(
  actor: Actor | null | undefined,
  key: K,
): ActorFacts[K] | undefined {
  return actor?.facts?.[key];
}

/** The origin tuple for an actor, for stamping onto whoever they go on to impersonate. */
export function actorOrigin(actor: Actor): ActorOrigin {
  return Object.freeze({ actorId: actor.id, actorKind: actor.kind });
}

/**
 * Log/trace-safe identity — no email, no token, stable across surfaces. Under impersonation it
 * renders `service:eng-7→user:cust-99@org-3`: the real actor, an arrow, the effective one. One
 * string, so no reader of a log line, a span or an audit row can see the second half alone.
 */
export function actorLabel(actor: Actor): string {
  const base =
    actor.orgId === undefined
      ? `${actor.kind}:${actor.id}`
      : `${actor.kind}:${actor.id}@${actor.orgId}`;
  return actor.onBehalfOf === undefined
    ? base
    : `${actor.onBehalfOf.actorKind}:${actor.onBehalfOf.actorId}→${base}`;
}
