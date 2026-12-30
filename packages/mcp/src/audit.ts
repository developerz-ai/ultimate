// One structured line per `tools/call` and per `resources/read`, whatever the outcome — including
// the outcomes that deliberately tell the caller nothing.
//
// The three-outcome model works by giving a prober no signal. That is a property of the
// ANSWER, not of the system: enumeration is a pattern across many requests, so the refusal
// that reveals nothing to the caller still has to be visible to whoever reads the logs.
// Hence ToolNotFound is audited at `warn` — a run of them is the detectable shape of a name
// walk. Fields carry the decision, never the data it was made about.

import type { LogFields, Logger } from '@ultimat3/core';
import { logger } from '@ultimat3/core';
import type { Thrown } from './failure-report';
import { callerLeft, causeFields, refusedOnPurpose } from './failure-report';
import type { McpCaller } from './registry';

/** What happened to one `tools/call`. The three security outcomes, plus the two that are not. */
export type McpOutcome =
  /** Ran, and the tool answered. */
  | 'ok'
  /** OUTCOME 1: absent, or hidden from this caller's role. Answered ToolNotFound. */
  | 'hidden'
  /** OUTCOME 2: visible, but the connection's token lacks the tool's scope. */
  | 'scope-denied'
  /**
   * Refused before dispatch by a gate that is not the tool's policy: a tenant-scoped tool called
   * without its tenant arg (`X_MCP_TENANT_REQUIRED`), or a tenant the app's `tenant.resolve` refused
   * with a 4xx of its own. The answer names the reason, so it is not a probe signal — but a string
   * of them is still an agent misusing the surface: `warn`.
   */
  | 'refused'
  /** OUTCOME 3: ran, and the tool's own policy refused this input. */
  | 'policy-denied'
  /** Arguments failed the schema the agent was handed. Not an authz outcome. */
  | 'invalid-args'
  /**
   * Did not run because no live human approval exists for this exact call: one is pending, or the
   * one there was expired. Expected — `mcpConfirmations` answers it by design — so `info`.
   */
  | 'unconfirmed'
  /**
   * `delete_resource` without `live: true`: resolved and admitted, and answered with a preview of
   * the call instead of running it. Its own outcome so "previewed" never reads as "committed".
   */
  | 'previewed'
  /**
   * The handler threw something that is not an authz denial: a non-authz framework refusal
   * (`db.migrate` aimed at prod), or a bug. Both want a human — a projected action rejecting
   * input MCP already validated means the JSON Schema and the real schema have drifted.
   */
  | 'failed';

/**
 * Codes that mean authz said no, wherever in the stack it decided. `X_POLICY_DENIED` used to sit
 * here and matched nothing: `@ultimat3/policy` owns the denial and throws `X_FORBIDDEN`, so the
 * entry classified a code no build can produce — and every real denial that reached it still had
 * to be recognised by one of the other two.
 */
const DENIAL_CODES: ReadonlySet<string> = new Set([
  'X_ADMIN_DENIED',
  'X_FORBIDDEN',
  'X_MCP_CONFIRMATION_REJECTED',
  // A quorum vote whose signed evidence does not verify: a refusal, in the denial bucket.
  'X_MCP_CONFIRMATION_EVIDENCE_INVALID',
  'X_UNAUTHENTICATED',
]);

/**
 * Codes that mean the CALLER got the arguments wrong, in a way the published JSON Schema could
 * not have refused. `X_ADMIN_INVALID` is the case: `@ultimat3/admin` publishes a `type` per field
 * and nothing else, so an entity's own rules are the first thing a value meets, and a mistyped
 * `admin.create` is a client misreading a schema — `invalid-args`, at `info`. `X_MCP_WRONG_TOOL`
 * is the same kind of slip one level up: the right action on the wrong `meta-split` dispatcher.
 *
 * `X_INPUT_INVALID` deliberately stays OUT: a projected action publishes its whole schema, so
 * input this server already validated failing inside the action means the two have drifted, and
 * that wants a human.
 */
const ARGUMENT_CODES: ReadonlySet<string> = new Set(['X_ADMIN_INVALID', 'X_MCP_WRONG_TOOL']);

/**
 * Refused by a gate that is not the tool's policy, before dispatch: a call on a `tenant` server that
 * named no tenant. The answer names the miss (so it leaks nothing), but a run of them is an agent
 * misusing the surface, not a client misreading a schema — `refused`, at `warn`.
 */
const GATE_CODES: ReadonlySet<string> = new Set(['X_MCP_TENANT_REQUIRED']);

/**
 * `mcpConfirmations`' answers for a call no live approval covers. A rejection is NOT here: a human
 * saying no is a denial, and it belongs in the bucket the denial alert reads.
 */
const UNCONFIRMED_CODES: ReadonlySet<string> = new Set([
  'X_MCP_CONFIRMATION_PENDING',
  'X_MCP_CONFIRMATION_EXPIRED',
  // Approved by fewer people than the quorum asks: still waiting, as a pending one is.
  'X_MCP_CONFIRMATION_QUORUM_PENDING',
  'X_MCP_USER_CONFIRMATION_REQUIRED',
]);

/** Classify a code a tool threw. Denials are outcome 3; everything else wants a human. */
export function outcomeForCode(code: string): McpOutcome {
  if (DENIAL_CODES.has(code)) return 'policy-denied';
  if (UNCONFIRMED_CODES.has(code)) return 'unconfirmed';
  if (GATE_CODES.has(code)) return 'refused';
  return ARGUMENT_CODES.has(code) ? 'invalid-args' : 'failed';
}

/**
 * Classify a result a tool RENDERED rather than threw.
 *
 * A tool may answer `isError` itself — `@ultimat3/admin` does, so the model reads code/cause/fix
 * instead of a transport failure — and that answer used to be audited `policy-denied` at `warn`
 * whatever it refused for. So a malformed `admin.create` landed in the bucket this file exists to
 * make alertable: every refusal a prober can drive. A result that NAMES its code goes through
 * `outcomeForCode`, the same classifier a thrown one goes through; one that names none keeps the
 * conservative reading, because a tool cannot be assumed to have refused for a benign reason.
 */
export function outcomeForResult(result: {
  readonly isError?: boolean;
  readonly code?: string;
}): McpOutcome {
  if (result.isError !== true) return 'ok';
  return result.code === undefined ? 'policy-denied' : outcomeForCode(result.code);
}

export interface McpAuditEntry {
  readonly tool: string;
  readonly outcome: McpOutcome;
  readonly caller: McpCaller;
  /** The scope the call needed, on a `scope-denied` outcome. */
  readonly scope?: string;
  /** The `X_*` code the outcome carried, when it carried one. */
  readonly code?: string;
}

/** The same entry for the DOCUMENT surface, addressed by URI rather than by tool name. */
export interface McpResourceAuditEntry {
  readonly uri: string;
  readonly outcome: McpOutcome;
  readonly caller: McpCaller;
  readonly scope?: string;
  readonly code?: string;
}

/** Core's code for a request its own caller ended, as HTTP answers one (499). */
const CALLER_LEFT = 'X_ABORTED';

/** The entry of a call its caller hung up on: an uncoded throw, named, so it reads as no bug. */
export const asCallerLeft = <E extends { readonly code?: string }>(entry: E): E => ({
  ...entry,
  code: CALLER_LEFT,
});

/**
 * Severity per outcome. Every refusal a prober can drive is `warn` so one alert rule covers
 * the whole enumeration surface; `invalid-args` is a well-behaved client misreading a schema,
 * and an unexpected throw is the only `error` because it is the only one that is a bug. A `failed`
 * call the app refused on purpose is `warn` (`refusedOnPurpose`): the throw says so, not the outcome.
 */
const LEVEL: ReadonlyMap<McpOutcome, 'info' | 'warn' | 'error'> = new Map([
  ['ok', 'info'],
  ['hidden', 'warn'],
  ['scope-denied', 'warn'],
  ['refused', 'warn'],
  ['policy-denied', 'warn'],
  ['invalid-args', 'info'],
  ['unconfirmed', 'info'],
  ['previewed', 'info'],
  ['failed', 'error'],
]);
// An outcome is a closed union, so the `Map` is total; `?? 'error'` is the type's witness, not a
// reachable branch — a `Map` rather than a literal because the key is data (`proto-index`).
const levelOf = (
  { outcome, code }: { readonly outcome: McpOutcome; readonly code?: string },
  thrown: Thrown | undefined,
): 'info' | 'warn' | 'error' => {
  const level = LEVEL.get(outcome) ?? 'error';
  if (thrown === undefined) return level;
  // The caller hung up: nothing failed here, so no alert is owed. Read off the throw and never off
  // `X_ABORTED`: a tool past a deadline of its own carries that code too, and did fail.
  if (callerLeft(thrown.error)) return 'info';
  return outcome === 'failed' && refusedOnPurpose(thrown.error, code) ? 'warn' : level;
};

/**
 * Audit one call. `log` is a parameter so a test can read the line it produced; production
 * callers pass nothing and get the process logger, which is the only sink — there is no
 * switch that turns auditing off.
 *
 * Deliberately NOT logged: the call's arguments and anything the tool loaded. A denial reason
 * that names `post p_42 in org o_9` is a row leak wearing an audit line's clothes.
 *
 * `thrown` is the one exception, and only on a `failed` outcome: the caller was answered with a
 * fixed sentence that says the details are in this log, so this line is where they are.
 */
export function auditToolCall(
  entry: McpAuditEntry,
  log: Logger = logger,
  thrown?: Thrown | undefined,
): void {
  // `<subsystem>.<event>.<outcome>`, matching every other structured line in the framework,
  // so `x logs --json | grep mcp.tool-call.hidden` is the whole enumeration alert.
  log[levelOf(entry, thrown)](`mcp.tool-call.${entry.outcome}`, {
    tool: entry.tool,
    ...(entry.outcome === 'failed' ? causeFields(thrown) : {}),
    ...callerFields(entry),
  });
}

/**
 * Audit one `resources/read`, on the same three outcomes and at the same levels.
 *
 * The document surface owed this and emitted nothing at all: a URI walk over the four documents an
 * app publishes — the manifest, the OpenAPI document, the route table and the entity schema, which
 * together are its whole policy and data map — left no trace anywhere, while the identical walk
 * over tool NAMES was one `warn` per attempt. The refusal that tells the caller nothing is exactly
 * the one that has to reach whoever reads the logs.
 *
 * A separate EVENT rather than a `tool:` field holding a URI: an alert rule that buckets a
 * document read as a tool call cannot tell the two walks apart, and a field named `tool` carrying
 * `ultimate://manifest` is a lie a query has to work around forever.
 *
 * `resources/list` is deliberately NOT audited, exactly as `tools/list` is not — it is answered
 * pre-filtered, so it reveals only what the caller could already see.
 */
export function auditResourceRead(
  entry: McpResourceAuditEntry,
  log: Logger = logger,
  thrown?: Thrown | undefined,
): void {
  log[levelOf(entry, thrown)](`mcp.resource-read.${entry.outcome}`, {
    resource: entry.uri,
    ...(entry.outcome === 'failed' ? causeFields(thrown) : {}),
    ...callerFields(entry),
  });
}

/** What every audit line carries whatever it is about. Fields carry the DECISION, never the data. */
function callerFields(entry: McpResourceAuditEntry | McpAuditEntry): LogFields {
  return {
    surface: 'mcp',
    outcome: entry.outcome,
    actor: entry.caller.actor.id,
    actorKind: entry.caller.actor.kind,
    // Which org the call ran for — the scoped identity, whatever rebuilt it. On a per-call
    // tenant option this is the one field that makes a mixed-tenant log sortable by renter.
    // Spread-gated like `role`: an actor with no org carries no field, not a null one.
    ...(entry.caller.actor.orgId === undefined ? {} : { orgId: entry.caller.actor.orgId }),
    ...(entry.caller.role === undefined ? {} : { role: entry.caller.role }),
    // The tenant a `tenant` server resolved for this call — the decision's subject, not an argument.
    ...(entry.caller.tenant === undefined ? {} : { tenant: entry.caller.tenant }),
    // The dispatcher a 'meta-split' call came through — its name alone: a field is an argument.
    ...(entry.caller.door === undefined ? {} : { door: entry.caller.door.tool }),
    ...(entry.scope === undefined ? {} : { scope: entry.scope }),
    ...(entry.code === undefined ? {} : { code: entry.code }),
  };
}
