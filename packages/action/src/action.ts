/**
 * The `action` primitive: one server-authoritative mutation, declared once.
 * Every projection in this package (route, OpenAPI, client, job handle, contract
 * tests) reads this declaration — none of them re-declare it. The MCP tool is
 * `@ultimat3/mcp`'s projection (`toolFrom`), one tier up, of the same declaration.
 */

import type { CacheTag } from '@ultimat3/cache';
import { tagKeys } from '@ultimat3/cache';
import type { Actor, Ctx, Deprecation, McpExposureDeclaration } from '@ultimat3/core';
import { isMcpExposed } from '@ultimat3/core';
import type { RateLimitDecision } from '@ultimat3/http';
import { policyCapability, policyPermissions } from '@ultimat3/policy';
import type { InferInput, InferOutput, StandardSchemaV1 } from '@ultimat3/schema';
import type { ActionDecision } from './action-decide';
import type { DecidingActionDef, DecidingStreamActionDef } from './action-decide-def';
import { streamingDef } from './action-stream';
import type { ClientMethod, ClientOptions, StreamClientMethod } from './client';
import type { ContractTest, ContractTestOptions } from './contract-test';
import { facadeFor } from './facade';
import type { OpenApiOperation } from './http';
import type { ActionHttp, ActionHttpMethod } from './http-path';
import { methodOfHttp, routeFor } from './http-path';
import type { IdempotencyStore } from './idempotency';
import type { IdempotencyRelease } from './idempotency-preflight';
import { normalizeActionRefusals } from './idempotency-preflight';
import { actionName, defOf, hasDef, invoke, stashDef } from './invoke';
import type { ActionJobHandle } from './job-handle';
import type { JsonSchemaObject } from './json-schema';
import { jsonSchemaOf } from './json-schema';
import type { ActionMeter, ActionMeterFact, ResolvedLimit } from './meter';
import { assertMeterDeclaration, meterFact } from './meter';
import type { AnyNativeAnswer, NativeAnswer } from './native-answer';
import type { ActionPolicy, Surface } from './policy-gate';
import { fixedRateLimit } from './rate-limit-gate';

export interface ActionCache {
  /** Tags dropped from every cache tier after the handler settles. */
  readonly invalidates: readonly CacheTag[];
}

/**
 * An action's `mcp` block: core's ONE `McpExposureDeclaration`, minus the list whitelist an action
 * has no list to compose over. Derived, never restated — `type-pins.ts` holds it to core's.
 */
export type ActionMcp = Omit<McpExposureDeclaration, 'listParams'>;

export interface ActionRateLimit {
  /** The burst, or one resolved per call from `ctx` (`({ ctx }) => planOf(ctx).perMinute`). */
  readonly limit: ResolvedLimit;
  readonly windowMs: number;
}

/** A rate limit as data: the fixed pair a contract can diff. */
export interface ActionRateLimitFact {
  readonly limit: number;
  readonly windowMs: number;
}

export interface ActionHandlerArgs<TInput extends StandardSchemaV1> {
  readonly input: InferOutput<TInput>;
  readonly ctx: Ctx;
}

/** What a row loader gets: the parsed input and the context, never the request. */
export interface ActionRowArgs<TInput extends StandardSchemaV1> {
  readonly input: InferOutput<TInput>;
  readonly ctx: Ctx;
}

export interface ActionDef<
  TInput extends StandardSchemaV1,
  TOutput extends StandardSchemaV1,
  TRow = unknown,
> {
  readonly input: TInput;
  readonly output: TOutput;
  readonly policy: ActionPolicy<TRow>;
  readonly cache?: ActionCache;
  readonly mcp?: ActionMcp;
  readonly rateLimit?: ActionRateLimit;
  /**
   * A durable per-period allowance, drawn once per call on EVERY surface — HTTP, MCP, a job, an
   * in-process call — after the policy admits it and before `handle` starts. Spent, the call is
   * `X_METER_EXCEEDED`. A replayed idempotent call draws nothing. Periods are UTC (`meter.ts`).
   */
  readonly meter?: ActionMeter;
  /**
   * The HTTP projection's one per-action knob: `http: { path }` pins the URL whatever the app's
   * `pathStyle` derives — for a path a caller holds and cannot be told to change (a signed upload).
   * Everything else about the route (the method, the policy, the body) stays the framework's. An
   * inbound WEBHOOK is not this door: it is `webhookReceiver()` from `@ultimat3/jobs`, whose route
   * verifies the vendor's bytes before anything parses them.
   */
  readonly http?: ActionHttp;
  /**
   * On its way out. Declared here and projected everywhere at once: `Deprecation` and `Sunset`
   * response headers (RFC 9745 / RFC 8594), a `rel="successor-version"` link when `replacedBy`
   * names one, `deprecated: true` in the OpenAPI operation, and a
   * `deprecated_calls_total{name}` counter — which is the only way to answer "is anyone
   * still calling it?" before deleting it.
   *
   * **Versioning is deliberately NOT here.** Running `v1` and `v2` of one action side by side is
   * two deployments behind one ingress, which is axiom 7's answer and costs this package no
   * router feature; see the README. What ships is the compat WINDOW: a date, a successor, and a
   * number.
   */
  readonly deprecated?: Deprecation;
  /** Marks the action safe to retry with an `Idempotency-Key`. */
  readonly idempotent?: boolean;
  /** A read-only check whose listed refusals let the caller retry with the same key. */
  readonly idempotencyRelease?: IdempotencyRelease<TInput>;
  /**
   * The refusals a caller may branch on: each a registered 4xx code (`defineError` first), listed
   * once — else `X_ACTION_ERRORS_INVALID` here. Declared, the list is CLOSED: a 4xx code thrown out
   * of `handle` or `row` that it does not name is `X_ERROR_UNDECLARED` in a test or dev run
   * (production answers it unchanged, warns and counts), and `.contract()` scans the handler's own
   * source for one. The OpenAPI operation and the MCP tool publish it. Absent: today's open contract.
   */
  readonly errors?: readonly string[];
  /**
   * The page a browser's own `<form method="post">` lands on: a 303 to `success(output)`, or to
   * `refusal(refusal)` (else the form's page) with the code and field issues in a one-read flash
   * (`useActionAnswer`). Read by the HTTP projection for a form POST alone (`native-answer.ts`).
   */
  readonly native?: NativeAnswer<InferOutput<TOutput>>;
  /**
   * Record every attempt at this action through the installed `AuditSink` — allowed, denied and
   * failed alike. Opt-in per declaration and never a global switch: a login and a price change
   * are not the same event, and the framework is not the thing that knows which of them an app
   * has to keep. `true` with no sink installed is `X_AUDIT_SINK_MISSING`, refused before the
   * input parse.
   *
   * What the sink DOES with the record — which fields survive, how long, hash-chained or not,
   * indexed by subject or not — is the app's, and this package ships none of it.
   */
  readonly audit?: boolean;
  /**
   * Loads the row a row-level `policy` decides about, once per invocation, after the
   * input parse and before the guard. This is the async half authz is not allowed to
   * have: a predicate stays synchronous — a live query re-evaluates one per subscriber
   * on every change, so an `await` inside it would be a database round trip per row per
   * connected client. The caller loads what the rule needs and passes it in; here, the
   * caller is the framework.
   *
   * Omitted means the rule decides on input alone and `row` reaches it as `null`. A rule
   * that reads `row` must therefore fail closed on `null`, because "no loader declared"
   * and "row not found" are the same value and neither is evidence of permission.
   */
  row?(args: ActionRowArgs<TInput>): TRow | null | Promise<TRow | null>;
  handle(args: ActionHandlerArgs<TInput>): Promise<InferOutput<TOutput>> | InferOutput<TOutput>;
}

/**
 * An action that answers in pieces before it answers: `stream` is the schema every yielded chunk
 * is parsed by, and `handle` an async generator whose RETURN value is the output. An ordinary call
 * (MCP, `.job()`, `.as()`, a JSON request) drains it and answers the output alone; a request with
 * `accept: text/event-stream` is sent each chunk as it is yielded (`http-stream.ts`).
 */
export interface StreamActionDef<
  TInput extends StandardSchemaV1,
  TOutput extends StandardSchemaV1,
  TChunk extends StandardSchemaV1,
  TRow = unknown,
> extends Omit<ActionDef<TInput, TOutput, TRow>, 'handle'> {
  readonly stream: TChunk;
  handle(
    args: ActionHandlerArgs<TInput>,
  ): AsyncGenerator<InferInput<TChunk>, InferOutput<TOutput>, undefined>;
}

export interface InvokeOptions {
  /** Explicit context. Omitted means "take the ambient request context". */
  readonly ctx?: Ctx;
  /**
   * Run as someone else. Omitted keeps the context's own actor; `null` is the
   * signed-out caller. The rest of the context is untouched, so impersonation
   * stays on the one execution path instead of forking a second one.
   */
  readonly actor?: Actor | null;
  readonly surface?: Surface;
  readonly idempotencyKey?: string | null;
  readonly store?: IdempotencyStore;
  readonly onReplay?: () => void;
  /**
   * The caller's connection address, which is the only rate-limit subject an anonymous caller has
   * (`actor > org > address`). The HTTP projection passes the request's; a surface with none
   * leaves it out, and every anonymous caller there shares one bucket — refused together rather
   * than unlimited.
   */
  readonly clientAddress?: string | null;
  /**
   * Hands over the `rateLimit:` decision before a refusal is thrown — how the HTTP projection
   * answers with `RateLimit-*` and `Retry-After`. Called only for a declared limit on a surface
   * that spends one.
   */
  readonly onRateLimit?: (decision: RateLimitDecision) => void;
}

export interface McpDescriptorMeta {
  readonly expose: boolean;
  readonly tool: string;
  readonly description: string | null;
}

export interface ActionDescriptor {
  readonly kind: 'action';
  /**
   * Built by `mutator()`. `kind` cannot carry this: `describeActions()` hands back
   * `ActionDescriptor`, whose `kind` is the literal `'action'` for a mutator too — so every
   * reader downstream (`x.manifest.json`'s mutator count included) sees zero without it.
   */
  readonly mutator: boolean;
  readonly name: string;
  readonly verb: string;
  readonly resource: string;
  /** The verb the route answers: `http.method` on a pin, `POST` otherwise (`methodOfHttp`). */
  readonly method: ActionHttpMethod;
  readonly path: string;
  /** The policy's DISPLAY label. A composite renders as `and(a:b, c:d)` — never a permission. */
  readonly capability: string;
  /**
   * Every permission the policy tree references, flattened. This is the field a compliance
   * report matches a grant against: `capability` is a label, so `x policy list` reported every
   * composite-guarded action's permissions as unenforced — real grants shown as dead.
   */
  readonly permissions: readonly string[];
  readonly input: JsonSchemaObject;
  readonly output: JsonSchemaObject;
  readonly invalidates: readonly string[];
  readonly idempotent: boolean;
  /**
   * Whether every attempt reaches the audit sink. Published here for the same reason
   * `idempotent` is: "which of these writes leave a trail" is a question an agent asks of
   * `x actions list --json`, and a fact nothing publishes is a fact nobody can check.
   */
  readonly audited: boolean;
  readonly mcp: McpDescriptorMeta;
  /** The FIXED pair; `null` when none is declared or the limit is resolved per call. */
  readonly rateLimit: ActionRateLimitFact | null;
  /** The window of a rate limit resolved per call, which has no static number to publish. */
  readonly rateLimitPerCall: { readonly windowMs: number } | null;
  readonly meter: ActionMeterFact | null;
  /** Published so `x actions list --json` can answer "what is retiring, and when". */
  readonly deprecated: Deprecation | null;
  /** The declared refusals, sorted; `null` for an action that declares none (an open contract). */
  readonly errors: readonly string[] | null;
}

/**
 * Schema-erased view of a definition, held only by `invoke.ts`'s private store —
 * never reachable from an action. Members stay method-syntax on purpose:
 * bivariant parameters are what make the erasure assignable.
 */
export interface AnyActionDef {
  readonly input: StandardSchemaV1;
  readonly output: StandardSchemaV1;
  readonly policy: ActionPolicy;
  readonly cache?: ActionCache;
  readonly mcp?: ActionMcp;
  readonly rateLimit?: ActionRateLimit;
  readonly meter?: ActionMeter;
  readonly http?: ActionHttp;
  readonly deprecated?: Deprecation;
  readonly idempotent?: boolean;
  readonly idempotencyRelease?: IdempotencyRelease<StandardSchemaV1>;
  readonly errors?: readonly string[];
  readonly native?: AnyNativeAnswer;
  readonly audit?: boolean;
  readonly stream?: StandardSchemaV1;
  row?(args: { readonly input: unknown; readonly ctx: Ctx }): unknown;
  handle(args: {
    readonly input: unknown;
    readonly ctx: Ctx;
    decide(rows: readonly unknown[]): ActionDecision<unknown>;
    readonly idempotencyKey: string | null;
  }): unknown;
}

export interface AnyAction {
  readonly kind: 'action';
  readonly name: string;
  /** The declaration, minus `handle`: readable, and never a way to run it. */
  readonly input: StandardSchemaV1;
  readonly output: StandardSchemaV1;
  readonly policy: ActionPolicy;
  readonly mcp?: ActionMcp;
  /** The declared refusals, checked and sorted; absent for an open contract. */
  readonly errors?: readonly string[];
  describe(): ActionDescriptor;
  /** A twin under another name. Registration uses `nameAction`, which names in place. */
  named(name: string): AnyAction;
  /** Run as this actor. Same `invoke` core, only the context's actor changes. */
  as(actor: Actor | null, input: unknown, options?: InvokeOptions): Promise<unknown>;
  openapi(): OpenApiOperation;
  /**
   * The durable-work shape, erased. `listActions()` and `getAction(name)` hand back this view
   * and nothing else, so leaving `job()` off it meant the registry could project an action to
   * every surface except the queue — `getAction('publishPost')?.job()` was a type error against
   * an object that has had the method since `facadeFor` bound it.
   *
   * It erases where `client()` cannot: `ActionJobHandle`'s members are method-syntax, so their
   * parameters stay bivariant, and its output erases to `unknown`. `ClientMethod` is a function
   * type — contravariant input — and `(input: unknown) => …` is a supertype of nothing.
   * `type-pins.ts` holds both halves of that as build errors.
   */
  job(): ActionJobHandle;
  contract(options?: ContractTestOptions): readonly ContractTest[];
}

export interface Action<
  TInput extends StandardSchemaV1 = StandardSchemaV1,
  TOutput extends StandardSchemaV1 = StandardSchemaV1,
> extends AnyAction {
  /** Callable server-side with the same types the client and MCP tool see. */
  (input: InferInput<TInput>, opts?: InvokeOptions): Promise<InferOutput<TOutput>>;
  readonly input: TInput;
  readonly output: TOutput;
  named(name: string): Action<TInput, TOutput>;
  as(
    actor: Actor | null,
    input: InferInput<TInput>,
    options?: InvokeOptions,
  ): Promise<InferOutput<TOutput>>;
  /**
   * Typed against this action's schemas, which is the whole point of it — and the reason
   * `client()` lives here alone: its input sits in a contravariant position, so no erased
   * spelling of it is assignable from a concrete one. `job()` is the narrowing of the erased
   * view's, not a second declaration of it.
   */
  client(options: ClientOptions): ClientMethod<TInput, TOutput>;
  job(): ActionJobHandle<TInput, TOutput>;
}

/**
 * An action that declared `stream`: the same action, whose typed client also carries
 * `.stream(input)` yielding `TChunk`. The chunk schema is not lifted onto the action — `llm()`'s
 * server-side `.stream()` method owns that member name — so `TChunk` lives in `client()`'s type.
 */
export interface StreamAction<
  TInput extends StandardSchemaV1 = StandardSchemaV1,
  TOutput extends StandardSchemaV1 = StandardSchemaV1,
  TChunk extends StandardSchemaV1 = StandardSchemaV1,
> extends Action<TInput, TOutput> {
  named(name: string): StreamAction<TInput, TOutput, TChunk>;
  client(options: ClientOptions): StreamClientMethod<TInput, TOutput, TChunk>;
}

/** The fluent half of an action: lifted declaration plus one method per projection. */
export type ActionFacade<TInput extends StandardSchemaV1, TOutput extends StandardSchemaV1> = Pick<
  Action<TInput, TOutput>,
  'input' | 'output' | 'policy' | 'mcp' | 'as' | 'openapi' | 'client' | 'job' | 'contract'
>;

// The `Deciding*` pair FIRST: tsc fixes a handler's parameter types on the first overload it
// tries, so a `({ decide })` handler must meet them before the `ActionDef` pair. That pair resolves
// nothing an earlier one does not — every `ActionDef` is a `DecidingActionDef` — and stays only
// because the 31.x public-API lock records `action` by these two signatures (`scripts/public-api.ts`).
export function action<
  TInput extends StandardSchemaV1,
  TOutput extends StandardSchemaV1,
  TChunk extends StandardSchemaV1 = StandardSchemaV1,
  TRow = unknown,
>(
  def: DecidingStreamActionDef<TInput, TOutput, TChunk, TRow>,
): StreamAction<TInput, TOutput, TChunk>;
export function action<
  TInput extends StandardSchemaV1,
  TOutput extends StandardSchemaV1,
  TRow = unknown,
>(def: DecidingActionDef<TInput, TOutput, TRow>): Action<TInput, TOutput>;
export function action<
  TInput extends StandardSchemaV1,
  TOutput extends StandardSchemaV1,
  TChunk extends StandardSchemaV1 = StandardSchemaV1,
  TRow = unknown,
>(def: StreamActionDef<TInput, TOutput, TChunk, TRow>): StreamAction<TInput, TOutput, TChunk>;
export function action<
  TInput extends StandardSchemaV1,
  TOutput extends StandardSchemaV1,
  TRow = unknown,
>(def: ActionDef<TInput, TOutput, TRow>): Action<TInput, TOutput>;
export function action<
  TInput extends StandardSchemaV1,
  TOutput extends StandardSchemaV1,
  TRow = unknown,
>(def: DecidingActionDef<TInput, TOutput, TRow>): Action<TInput, TOutput> {
  const normalized = normalizeActionRefusals(def);
  if (def.meter !== undefined) assertMeterDeclaration(def.meter);
  return build(normalized, '');
}

/**
 * Structural, not nominal: an object only counts as an action if `action()` built
 * it, because only then does a declaration exist for `invoke` to run. A look-alike
 * with `kind: 'action'` never reaches the registry or a projection.
 */
export function isAction(value: unknown): value is AnyAction {
  return (
    typeof value === 'function' && (value as { kind?: unknown }).kind === 'action' && hasDef(value)
  );
}

/**
 * Stamp the export name onto the action the app declared, rather than handing back a
 * differently-named copy of it. `import { publishPost } from './actions'` is then the
 * action that projects — `publishPost.openapi()` after boot, with nothing to remember.
 * Naming twice is the one case that still needs a twin: one object, one name, forever.
 */
export function nameAction<A extends AnyAction>(target: A, name: string): A {
  if (target.name === name) return target;
  if (target.name.length > 0) return target.named(name) as A;
  Object.defineProperty(target, 'name', { value: name, configurable: true });
  return target;
}

/** The one member a stream-declaring definition adds, read through the erased `ActionDef`. */
interface StreamFields {
  readonly stream?: StandardSchemaV1;
}

function build<TInput extends StandardSchemaV1, TOutput extends StandardSchemaV1, TRow>(
  def: ActionDef<TInput, TOutput, TRow>,
  name: string,
): Action<TInput, TOutput> {
  const callable = (
    input: InferInput<TInput>,
    opts: InvokeOptions = {},
  ): Promise<InferOutput<TOutput>> =>
    // `invoke` is schema-erased; the output type is this action's by construction.
    invoke(self, input, opts) as Promise<InferOutput<TOutput>>;

  const self: Action<TInput, TOutput> = Object.assign(callable, {
    kind: 'action' as const,
    describe: (): ActionDescriptor => describeAction(self),
    named: (next: string): Action<TInput, TOutput> => build(def, next),
    ...facadeFor(def, () => self),
    ...(def.errors === undefined ? {} : { errors: def.errors }),
  });
  // `name` on a function is non-writable, so Object.assign cannot set it.
  Object.defineProperty(self, 'name', { value: name, configurable: true });
  // The declaration goes to `invoke.ts` and stays there: `handle` has no other reader. A
  // stream-declaring one is stored draining (`action-stream.ts`), so `invoke` stays one path.
  stashDef(
    self,
    // `self.name`, read per refusal: `nameAction` names in place after this line has run.
    streamingDef(def as ActionDef<TInput, TOutput, TRow> & StreamFields, () => self.name),
  );
  return self;
}

export function describeAction(target: AnyAction): ActionDescriptor {
  const name = actionName(target);
  const def = defOf(target);
  const path = routeFor(name, def.http?.path);
  const mcp = def.mcp;
  return {
    kind: 'action',
    // The brand `mutator()`'s `wrap` stamps on the action it lifted, read structurally.
    // Importing `isMutator` would point this module at the one that already imports it, for a
    // check that needs the brand and not the predicate — `defOf` above already proved the rest.
    mutator: (target as { readonly isMutator?: unknown }).isMutator === true,
    name,
    verb: path.verb,
    resource: path.resource,
    method: methodOfHttp(def.http),
    path: path.path,
    capability: policyCapability(def.policy),
    // The flattened list, beside the label and never instead of it: one is read, one is matched.
    permissions: policyPermissions(def.policy),
    input: jsonSchemaOf(def.input),
    output: jsonSchemaOf(def.output),
    invalidates: tagKeys(def.cache?.invalidates ?? []),
    idempotent: def.idempotent === true,
    audited: def.audit === true,
    mcp: {
      // `isMcpExposed`, not `?? true`: this fact is what the manifest publishes and what the
      // contract diff classifies, so it has to be the answer the tool projection actually gives.
      // Fail-open here published every action as a tool no surface would ever serve, which made
      // a first honest `expose: false` read as a withdrawn capability and demand a major bump.
      expose: isMcpExposed(mcp),
      // The export name verbatim, which is the only name `@ultimat3/mcp` will answer a
      // `tools/call` for. A derived one made every descriptor reader — `x actions show
      // --json`, the `actions.describe` dev tool, the `/_x` panel — name a tool no surface
      // serves. `x.manifest.json` is not among them: it copies `expose` and `description` only.
      tool: name,
      description: mcp?.description ?? null,
    },
    rateLimit: fixedRateLimit(def.rateLimit),
    rateLimitPerCall:
      def.rateLimit !== undefined && typeof def.rateLimit.limit === 'function'
        ? { windowMs: def.rateLimit.windowMs }
        : null,
    meter: meterFact(def.meter),
    deprecated: def.deprecated ?? null,
    errors: def.errors ?? null,
  };
}
