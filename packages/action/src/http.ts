/**
 * Projections 1 and 2: an action becomes `POST /api/<resource>/<verb>` plus the
 * OpenAPI operation describing it. Policy enforcement, input validation,
 * idempotency and cache invalidation are wired here and are not optional —
 * there is no way to mount an action without them.
 */

import { tagKeys } from '@ultimat3/cache';
import type { Deprecation } from '@ultimat3/core';
import {
  IDEMPOTENCY_HEADER,
  isMcpExposed,
  mergePathParams,
  RECORDS_OPENAPI_HEADER,
  REPLAYED_HEADER,
  recordDeprecatedCall,
  recordEnvelopeSchema,
  renderDeprecation,
  templateParams,
  useContext,
  withWriteOrigin,
  writeDigest,
} from '@ultimat3/core';
import type { Route, RouteMeta, UltimateRequest } from '@ultimat3/http';
import { publishRateLimit, redirect, takeRedirect } from '@ultimat3/http';
import { admitsAnonymous, policyCapability, policyPermissions } from '@ultimat3/policy';
import { coerceQuery } from '@ultimat3/schema';
import type { ActionRateLimit, AnyAction } from './action';
import { withChunkSink } from './action-stream';
import { ActionDeprecationInvalidError, IdempotencyReplayedFailureError } from './errors';
import { ActionDeprecationSuccessorInvalidError } from './errors-http';
import { acceptOnce } from './form-gate';
import { formRecordKey, withoutFormKey } from './form-key';
import { actionPathStyle, methodOfHttp, pathParametersOf, servedActionRoute } from './http-path';
import { EVENT_STREAM, streamAnswer, wantsEventStream } from './http-stream';
import { actionName, defOf, invoke } from './invoke';
import type { ActionMeter } from './meter';
import { meterFact } from './meter';
import {
  inputSchemaName,
  outputSchemaName,
  PROBLEM_SCHEMA_NAME,
  schemaRef,
  toOperationId,
} from './naming';
import { answerNatively, isNativeFormPost, landAgain } from './native-answer';
import { withDeclaredErrors } from './openapi-errors';
import { assertActionRateLimit, fixedRateLimit } from './rate-limit-gate';
import { carriesRecords, plainResponse, recordResponse } from './record-wire';
import { assertReplayPrincipal, REPLAY_REFUSAL } from './replay-scope';

/** The digest a request's idempotency key names its write by; none for a missing or blank one. */
async function writeOriginOf(req: UltimateRequest): Promise<string | undefined> {
  const key = req.header(IDEMPOTENCY_HEADER);
  return key === null || key === '' ? undefined : await writeDigest(key);
}

/**
 * `publishPost` -> `POST /api/posts/publish`. Derivation: the first camelCase word
 * is the verb, the rest is the resource with its last word pluralized and
 * kebab-cased (`updateUserProfile` -> `/api/user-profiles/update`). See `naming.ts`.
 */
export function toRoute(target: AnyAction): Route {
  // The handle's OWN pin first: an action projected before (or without) being seated under its
  // name still has the path it declared. Reading only the seated registry answered the style's
  // derived path for an unseated pinned action — right by coincidence under `resource`, wrong
  // under `readable` (a shared test worker whose app declared it, 22.7).
  const http = defOf(target).http;
  const path = http?.path ?? servedActionRoute(actionName(target)).path;
  const owner = `action "${actionName(target)}"`;
  // A `:param` pin's values come from the router's DECODED params and join the body before
  // `invoke` parses it: one input for the schema, the policy, the row loader and the handler. A
  // body naming the same key differently is refused (`X_HTTP_PATH_INPUT_CONFLICT`), never overridden.
  // A form's fields are text: coerced toward the input as a query route's are (`bodyCoerced`).
  const body = (req: UltimateRequest): Promise<unknown> => req.bodyCoerced(target.input);
  const readInput =
    templateParams(path).length === 0
      ? body
      : async (req: UltimateRequest) =>
          mergePathParams({ owner, template: path, params: req.params, raw: await body(req) });
  return projectRoute(target, path, readInput, methodOfHttp(http));
}

/**
 * The same action, bound to a PAGE's URL for `POST` (`defineRoute({ post: 'unsubscribe' })`): the
 * URL's query members merged OVER the body's, so an RFC 8058 one-click `POST /baja?t=…` with
 * `List-Unsubscribe=One-Click` reaches the action as `{ t, 'List-Unsubscribe': 'One-Click' }`. A URL
 * is text whatever the body's type, so its values are coerced toward the input on their own.
 * The query wins a name both carry — it is the URL the server minted. Everything else is
 * `toRoute`'s: the policy, the idempotency, the redirect a handler asks for, the problem document.
 */
export function toPostBinding(target: AnyAction, path: string): Route {
  return projectRoute(
    target,
    path,
    async (req) => {
      const body = await req.bodyCoerced(target.input);
      const fields = typeof body === 'object' && body !== null && !Array.isArray(body) ? body : {};
      return { ...fields, ...coerceQuery(target.input, req.queryRaw()) };
    },
    'POST',
  );
}

function projectRoute(
  target: AnyAction,
  path: string,
  readInput: (req: UltimateRequest) => Promise<unknown>,
  method: Route['method'],
): Route {
  const name = actionName(target);
  const def = defOf(target);
  // Rendered ONCE, at projection: a date that cannot become a header is a mount-time refusal,
  // not a surprise on the first request — the same rule `toBucket` follows for a rate limit.
  const sunsetting = deprecationHeadersFor(name, def.deprecated);
  // Same rule, for a limit the limiter could not run on: refused at mount (`X_RATE_LIMIT_INVALID`),
  // never on the first request that tries to spend it.
  if (def.rateLimit !== undefined) assertActionRateLimit(name, def.rateLimit);
  const enveloped = carriesRecords(target.output);
  const streams = def.stream !== undefined;

  const handler = async (req: UltimateRequest): Promise<Response> => {
    if (sunsetting !== undefined) {
      recordDeprecatedCall('action', name);
      // On the CONTEXT, before anything can fail: the pipeline's `response` stage merges
      // `ctx.headers` into whatever answers — this handler's 200 and the `error-map` stage's
      // problem or error page alike. A client polling a deprecated endpoint that is currently
      // 403ing still has to learn the endpoint is going away.
      for (const [header, value] of Object.entries(sunsetting)) req.ctx.headers.set(header, value);
    }
    // First, before the body is read: a replay under the wrong session is not this caller's write.
    assertReplayPrincipal(req, name);
    // No `catch`: an error — framework or not — takes the path every route's error takes. This
    // used to answer `problem(error)` itself, so the `error-map` stage never saw it: no
    // `onError`/`reportError` on a 5xx, no HTML error page or sign-in redirect for a browser, no
    // `requestId`, no `Retry-After`.
    //
    // The pipeline already parsed and size-capped the body; parsing it again here
    // would be a second, differently-behaved parser for the same bytes.
    const raw = withoutFormKey(await readInput(req));
    const key = def.idempotent === true ? req.header(IDEMPOTENCY_HEADER) : null;
    let replayed = false;
    // The header NAMES the write whatever the declaration, idempotent or not: a page sends one
    // with every mutation, and the `records` frames its rows produce carry the digest so that
    // page can tell its own echo from somebody else's change (`@ultimat3/core`'s write origin).
    const origin = await writeOriginOf(req);
    const call = (): Promise<unknown> =>
      withWriteOrigin(origin, () =>
        invoke(target, raw, {
          surface: 'http',
          idempotencyKey: key,
          onReplay: () => {
            replayed = true;
          },
          clientAddress: req.ctx.ip,
          onRateLimit: (decision) =>
            publishRateLimit(req.ctx, decision, useContext().now().getTime()),
        }),
      ).catch((error: unknown) => {
        // A recorded failure is as final as a recorded answer, and only this says so: the code is the
        // first attempt's own. A queue that sends the write again would else do so for a day.
        if (key !== null && error instanceof IdempotencyReplayedFailureError) {
          replayed = true;
          req.ctx.headers.set(REPLAYED_HEADER, '1');
        }
        throw error;
      });
    // The same invocation, its chunks sent as they are yielded: one route, chosen by `accept`.
    if (streams && wantsEventStream(req.header('accept'))) {
      return streamAnswer(def, (sink) => withChunkSink(sink, call));
    }
    // A browser's own form, to an action that declared where it lands: a 303 and a flash, the
    // refusal included. Everything above — the policy, the idempotency, the write — is the same.
    const { native } = def;
    if (native !== undefined && isNativeFormPost(req)) {
      const run = () => answerNatively(req, name, native, call, raw);
      // The form's own key, unless the caller sent the header: one post, one key.
      const form = key === null ? await formRecordKey(req, name) : undefined;
      if (form !== undefined) {
        const { ctx } = req;
        return acceptOnce({
          key: form,
          signal: ctx.signal,
          org: ctx.actor.orgId ?? null,
          orgNow: async () => (await (ctx.readActor?.() ?? ctx.actor)).orgId ?? null,
          run,
          again: (landing) => landAgain(name, landing),
        });
      }
      const { response: answered } = await run();
      if (key !== null) answered.headers.set(REPLAYED_HEADER, replayed ? '1' : '0');
      return answered;
    }
    const result = await call();
    // The one thing an action's return value cannot say. `setRedirect()` inside the handler
    // is how a `<form method="post">` gets an answer a browser follows — a `Location` on the
    // 200 this used to always return is a header browsers ignore, so a JS-less form left the
    // reader staring at `{"ok":true}`. Only this projection honours it: a redirect is an HTTP
    // fact, and the MCP tool and the job handle share none of it.
    const to = takeRedirect(req.ctx);
    const response =
      to !== undefined
        ? redirect(to.location, to.status)
        : enveloped
          ? recordResponse(target.output, result)
          : plainResponse(result);
    if (key !== null) response.headers.set(REPLAYED_HEADER, replayed ? '1' : '0');
    return response;
  };

  const meta: RouteMeta = {
    name,
    // Derived from a WALK of the policy tree, never from the root combinator alone. A saying that
    // "`allow(...)` is the only way an action is public" is true of the leaf and was false of the
    // read: `policy.kind === 'allow'` answered `required` for `or(allow(), can('x:y'))`, so the
    // pipeline 401'd an anonymous caller the policy itself allows — while the MCP tool and the job
    // handle let the same caller through the same object. `public` here is not "unguarded":
    // `enforcedBy: 'handler'` below means `invoke` still evaluates the policy for every call.
    auth: admitsAnonymous(def.policy) ? 'public' : 'required',
    policy: policyCapability(def.policy),
    // Named so the pipeline's authz stage stands down: `invoke` is this route's one
    // evaluation, and it is the only one that has run `row` by the time it decides. A
    // stage deciding first would decide from `row: null` — a denial for the row's own
    // author, from an authz system that never saw the row.
    enforcedBy: 'handler',
    // Which primitive this is, for `@ultimat3/http`'s bucket check: a `rateLimit.buckets.<name>`
    // named after an action limits nothing since 25.0.0, and is refused rather than ignored.
    primitive: 'action',
    // `input` stays ABSENT, deliberately, exactly as `@ultimat3/query`'s `toQueryRoute` leaves it.
    // Setting it hands the action's schema to the pipeline's `body` stage, which throws
    // `bodyInvalid` — so this route answered `422 X_BODY_INVALID` for every malformed body while
    // the operation two hundred lines down published `400 X_INPUT_INVALID`, and the SAME action
    // called over MCP, over the typed client or directly answered `X_INPUT_INVALID`. One action,
    // one input schema, two codes, decided by the surface the call arrived through.
    //
    // `invoke`'s own `parseActionInput` is the one parser now, and nothing is lost by dropping this:
    // `bodyRaw()` still parses by content-type, caches, and enforces the size cap — the body stage
    // only ever added SCHEMA validation on top. `X_BODY_INVALID` keeps its job, which is a body
    // failing a plain `route.ts`'s own schema, where no primitive owns the input.
    cache: { mode: 'no-store', tags: tagKeys(def.cache?.invalidates ?? []) },
    tags: [operationTagOf(target)],
    // `invoke` spends the declared bucket for every surface, so the stage spends no caller bucket
    // for this route — not the action's (that was the second, HTTP-only enforcement point MCP,
    // the agent tool and `.job()` never reached) and not `default` (a ceiling an action declaring
    // more than it never had). The tenant allowance is still the stage's.
    ...(def.rateLimit === undefined ? {} : { rateLimitedBy: 'handler' as const }),
    ...(def.mcp?.description === undefined ? {} : { description: def.mcp.description }),
  };

  return { method, path, handler, meta };
}

/**
 * The operation's one tag. Under `'resource'` it is the derived resource, as it always was. Under
 * `'readable'` the path no longer names a resource, and guessing one from the words after the verb
 * is the defect the style exists to end (`signIn` → `in`) — so the tag is the resource the POLICY
 * names (`can('cases:create')` → `cases`): whose operation it is, which is what a reader groups by.
 */
export function operationTagOf(target: AnyAction): string {
  const name = actionName(target);
  if (actionPathStyle() === 'resource') return servedActionRoute(name).resource;
  const policy = defOf(target).policy;
  // A grant first; an `allow('x:y')` names its resource in the label alone.
  const named = policyPermissions(policy)[0] ?? policyCapability(policy);
  const resource = /^([a-z0-9][a-z0-9_-]*):/i.exec(named)?.[1];
  return resource === undefined ? 'api' : resource.toLowerCase();
}

export interface OpenApiOperation {
  readonly operationId: string;
  readonly tags: readonly string[];
  readonly summary: string;
  /** OpenAPI's own flag. Absent — not `false` — when nothing is deprecated, so the spec bytes
   * of an app that deprecates nothing are unchanged and `x verify`'s contract diff stays quiet. */
  readonly deprecated?: boolean;
  readonly parameters: readonly Record<string, unknown>[];
  readonly requestBody: Record<string, unknown>;
  readonly responses: Record<string, unknown>;
  readonly 'x-ultimate': Record<string, unknown>;
}

/** The operation object for this action. `openapi.ts` assembles them into a document. */
export function toOpenApiOperation(target: AnyAction): OpenApiOperation {
  const name = actionName(target);
  const def = defOf(target);
  const idempotent = def.idempotent === true;
  const deprecation = deprecationMetaFor(name, def.deprecated);
  const outputRef = schemaRef(outputSchemaName(name));
  const enveloped = carriesRecords(target.output);
  // A `:param` pin's values are path parameters; an unpinned operation's bytes are unchanged.
  const inPath = pathParametersOf(def.http?.path ?? '', target.input);
  return {
    operationId: toOperationId(name),
    tags: [operationTagOf(target)],
    summary: def.mcp?.description ?? name,
    ...(deprecation === undefined ? {} : { deprecated: true }),
    parameters: [...inPath, ...(idempotent ? [IDEMPOTENCY_PARAMETER] : [])],
    requestBody: {
      required: true,
      content: { 'application/json': { schema: { $ref: schemaRef(inputSchemaName(name)) } } },
    },
    // The declared refusals join the framework's own, per status (`openapi-errors.ts`). The replay
    // refusal is every action's: any of them may be a queued write replayed under another session.
    responses: withDeclaredErrors([...new Set([...(def.errors ?? []), REPLAY_REFUSAL])], {
      // Only an output that references an entity row changes shape: every other operation's
      // bytes are the ones `x verify`'s contract diff already holds.
      '200': enveloped
        ? {
            description: 'ok',
            headers: RECORDS_OPENAPI_HEADER,
            content: { 'application/json': { schema: recordEnvelopeSchema({ $ref: outputRef }) } },
          }
        : {
            description: 'ok',
            content: {
              'application/json': { schema: { $ref: outputRef } },
              // A stream-declaring action answers the same route as SSE when asked for it.
              ...(def.stream === undefined ? {} : { [EVENT_STREAM]: STREAM_CONTENT }),
            },
          },
      // BOTH, because they are two different failures and this operation published only one of
      // them while the route answered only the other. `X_INPUT_INVALID` is the body that parsed
      // and failed THIS action's declared schema — the primitive's own code, identical over MCP,
      // the typed client and a direct call. `X_BODY_INVALID` is the bytes never becoming a body
      // at all: malformed JSON, over `bodyLimitBytes`, an unreadable content type. That one is
      // HTTP-only, because only HTTP has bytes, and it is raised in `bodyRaw()` before any schema
      // exists to fail.
      '400': problemResponse(
        inPath.length === 0 ? 'X_INPUT_INVALID' : 'X_INPUT_INVALID or X_HTTP_PATH_INPUT_CONFLICT',
      ),
      '422': problemResponse('X_BODY_INVALID'),
      '403': problemResponse('policy denied'),
      ...(idempotent ? { '409': problemResponse('X_IDEMPOTENCY_CONFLICT') } : {}),
    }),
    'x-ultimate': {
      capability: policyCapability(def.policy),
      idempotent,
      invalidates: tagKeys(def.cache?.invalidates ?? []),
      // The tool name an agent would call, or `null` when there is no tool. `!== false` here
      // advertised one for every action, so an agent reading the spec asked for a tool the MCP
      // catalog never listed — `isMcpExposed` is the same answer `@ultimat3/mcp` gives. The NAME was
      // the second half of the same defect: `toToolName` published `publish_post` while
      // `@ultimat3/mcp` served `publishPost`, so a spec-reading agent called a tool that does not
      // exist. Verbatim, and never derived — this is a published contract, not a label.
      mcpTool: isMcpExposed(def.mcp) ? name : null,
      rateLimit: rateLimitMeta(name, def.rateLimit),
      // Absent, not null, when undeclared: an action without a meter keeps `openapi.json`'s bytes.
      ...(def.meter === undefined ? {} : { meter: meterMeta(def.meter) }),
      // The dates as data, beside the boolean flag OpenAPI defines: `deprecated: true` says an
      // operation is going away and nothing else, so a client that wants to plan the migration
      // has to read the sunset out of prose. Absent, not null, for the same byte-stability
      // reason `deprecated` is.
      ...(deprecation === undefined ? {} : { deprecation }),
    },
  };
}

/**
 * The headers this action's `deprecated:` block renders to, or nothing. The successor's URL comes
 * from `servedActionRoute` — `derivePath`'s derivation, the one the route and the client use.
 */
function deprecationHeadersFor(
  name: string,
  deprecated: Deprecation | undefined,
): Readonly<Record<string, string>> | undefined {
  if (deprecated === undefined) return undefined;
  const successor =
    deprecated.replacedBy === undefined ? undefined : servedActionRoute(deprecated.replacedBy).path;
  if (deprecated.replacedBy !== undefined && successor !== undefined) {
    if (templateParams(successor).length > 0) {
      throw new ActionDeprecationSuccessorInvalidError({
        name,
        successor: deprecated.replacedBy,
        path: successor,
      });
    }
  }
  const rendered = renderDeprecation(deprecated, successor);
  if (!rendered.ok) throw new ActionDeprecationInvalidError(name, rendered.field, rendered.value);
  return rendered.headers;
}

/** The same declaration as spec data. Validated through the same render, so the two agree. */
function deprecationMetaFor(
  name: string,
  deprecated: Deprecation | undefined,
): Readonly<Record<string, string>> | undefined {
  if (deprecated === undefined) return undefined;
  const rendered = renderDeprecation(deprecated, undefined);
  if (!rendered.ok) throw new ActionDeprecationInvalidError(name, rendered.field, rendered.value);
  return rendered.meta;
}

function rateLimitMeta(
  name: string,
  limit: ActionRateLimit | undefined,
): Record<string, number | string> | null {
  if (limit === undefined) return null;
  // Validated through the same call the route makes, so the spec cannot publish a pair the
  // limiter would have refused to run on.
  assertActionRateLimit(name, limit);
  // A limit resolved per call has no number to publish; saying so keeps the 429 documented.
  return fixedRateLimit(limit) ?? { limit: 'per-call', windowMs: limit.windowMs };
}

/** The meter as spec data: the period and its zone, and the limit when it is a fixed number. */
function meterMeta(meter: ActionMeter): Record<string, number | string> {
  const fact = meterFact(meter);
  return {
    name: meter.name,
    period: meter.period,
    timeZone: 'UTC',
    limit: fact?.limit ?? 'per-call',
  };
}

/** `accept: text/event-stream`: `chunk` frames, then one `done` (the output) or `error` (a problem). */
const STREAM_CONTENT: Record<string, unknown> = {
  schema: { type: 'string', description: 'event: chunk | done | error; data: one JSON value' },
};

const IDEMPOTENCY_PARAMETER: Record<string, unknown> = {
  name: 'Idempotency-Key',
  in: 'header',
  required: false,
  schema: { type: 'string', maxLength: 255 },
  description: 'Replays the first response for a repeated key.',
};

function problemResponse(description: string): Record<string, unknown> {
  return {
    description,
    content: {
      'application/problem+json': { schema: { $ref: schemaRef(PROBLEM_SCHEMA_NAME) } },
    },
  };
}
