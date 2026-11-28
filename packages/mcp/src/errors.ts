// The X_* codes owned by @ultimat3/mcp. Each carries the exact next command, because the
// caller reading it is usually an agent with no human to ask.

import { registerErrorCodes, renderFixShellArg, UltimateError } from '@ultimat3/core';

export const MCP_ERROR_CODES = [
  'X_MCP_TOOL_UNKNOWN',
  'X_MCP_SCOPE_DENIED',
  'X_MCP_ARGS_INVALID',
  'X_MCP_PROTOCOL',
  'X_MCP_QUERY_REJECTED',
  'X_MCP_NOT_BRANCH_DB',
  'X_MCP_TOOL_UNSAFE',
  'X_MCP_TOOL_UNDECLARED',
  'X_MCP_TOOL_DUPLICATE',
  'X_MCP_RESOURCE_DUPLICATE',
  'X_MCP_SCOPE_UNKNOWN',
  'X_MCP_SCOPE_CONFLICT',
  'X_MCP_RATE_LIMITED',
  'X_MCP_APP_UNMOUNTED',
  'X_MCP_BODY_TOO_LARGE',
  'X_MCP_GROUP_UNKNOWN',
  'X_MCP_GROUP_CONFLICT',
  'X_MCP_SURFACE_INVALID',
  'X_MCP_LIST_PARAMS_INVALID',
  'X_MCP_OAUTH_INVALID',
  'X_MCP_IDEMPOTENCY_KEY_SHADOWED',
  'X_MCP_SURFACE_OVER_BUDGET',
  'X_MCP_PATH_DUPLICATE',
  'X_MCP_SCOPE_UNCOVERED',
  'X_MCP_CONFIRMATION_PENDING',
  'X_MCP_CONFIRMATION_EXPIRED',
  'X_MCP_CONFIRMATION_REJECTED',
  'X_MCP_CONFIRMATION_DECIDED',
  'X_MCP_CONFIRMATION_UNKNOWN',
  'X_MCP_CONFIRMATION_TOOL_UNKNOWN',
  'X_MCP_CONFIRMATION_CONTESTED',
  'X_MCP_CONFIRMATION_ARGUMENTS_MISMATCH',
  'X_MCP_EFFECT_UNDECLARED',
  'X_MCP_EFFECT_CONFLICT',
  'X_MCP_WRONG_TOOL',
  'X_MCP_USER_CONFIRMATION_REQUIRED',
  'X_MCP_PROTOCOL_UNSUPPORTED',
  'X_MCP_HEADER_MISMATCH',
  'X_MCP_ORIGIN_REFUSED',
  'X_MCP_HOST_REFUSED',
  'X_MCP_REMOTE_TOOL_CHANGED',
  'X_MCP_REMOTE_REFUSED',
  'X_MCP_JOB_TOOL_INVALID',
  'X_MCP_RECIPE_TOOL_UNKNOWN',
  'X_MCP_RECIPE_EXAMPLE_INVALID',
  'X_MCP_RECIPE_UNKNOWN',
  'X_MCP_RECIPE_URI_RESERVED',
  'X_MCP_REMOTE_AUTH_REQUIRED',
  'X_MCP_RECIPE_LINK_DANGLING',
  'X_MCP_CONFIRMATION_QUORUM_PENDING',
  'X_MCP_CONFIRMATION_EVIDENCE_INVALID',
  'X_MCP_CONFIRMATION_QUORUM_INVALID',
  'X_MCP_CATALOG_TOOL_DUPLICATE',
  'X_MCP_CATALOG_UNRESOLVED',
  'X_MCP_TENANT_REQUIRED',
  'X_MCP_TENANT_UNRESOLVED',
  'X_MCP_TENANT_INVALID',
  'X_MCP_INCLUDE_EARLY',
  'X_MCP_SPLIT_INVALID',
  'X_MCP_ELICITATION_URL_INVALID',
] as const;

export type McpErrorCode = (typeof MCP_ERROR_CODES)[number];

export const MCP_ERROR_TITLES: Readonly<Record<McpErrorCode, string>> = {
  X_MCP_TOOL_UNKNOWN: 'no such tool for this caller',
  X_MCP_SCOPE_DENIED: "the connection's token does not carry the tool's scope",
  X_MCP_ARGS_INVALID: 'tool arguments failed the input schema',
  X_MCP_PROTOCOL: 'the MCP handshake or auth is wrong',
  X_MCP_QUERY_REJECTED: 'db.query was not given one read-only statement',
  X_MCP_NOT_BRANCH_DB: 'db.migrate was aimed at a database that is not a branch',
  X_MCP_TOOL_UNSAFE: 'an MCP tool declares no policy',
  X_MCP_TOOL_UNDECLARED: 'defineAppMcp lists a primitive that declares no MCP exposure',
  X_MCP_TOOL_DUPLICATE: 'two primitives project to one MCP tool name',
  X_MCP_RESOURCE_DUPLICATE: 'two resources claim one MCP resource URI',
  X_MCP_SCOPE_UNKNOWN: 'defineAppMcp scopes a tool this server does not project',
  X_MCP_SCOPE_CONFLICT: 'two scopes claim one MCP tool',
  X_MCP_RATE_LIMITED: "the caller has spent its allowance for this request's class",
  X_MCP_APP_UNMOUNTED: "the app's MCP endpoint is exposed in config and nothing can be mounted",
  X_MCP_BODY_TOO_LARGE: 'one MCP message is larger than the transport holds',
  X_MCP_GROUP_UNKNOWN: 'defineAppMcp groups a tool this server does not project',
  X_MCP_GROUP_CONFLICT: 'two resource groups claim one MCP tool',
  X_MCP_SURFACE_INVALID: 'the MCP meta surface is declared inconsistently',
  X_MCP_LIST_PARAMS_INVALID: "a tool's listParams names a key its own input does not accept",
  X_MCP_OAUTH_INVALID: 'the MCP oauth block cannot be published as protected-resource metadata',
  X_MCP_IDEMPOTENCY_KEY_SHADOWED:
    "an idempotent action's input declares idempotencyKey, the MCP argument reserved for the idempotency key",
  X_MCP_SURFACE_OVER_BUDGET: "an MCP surface an agent reads is larger than the app's budget for it",
  X_MCP_PATH_DUPLICATE: 'two MCP endpoints claim one path',
  X_MCP_SCOPE_UNCOVERED: 'an MCP tool is covered by no scope in the scopes map',
  X_MCP_CONFIRMATION_PENDING: 'a gated MCP tool call waits for a person to approve it',
  X_MCP_CONFIRMATION_EXPIRED: 'an MCP confirmation expired before it was used or decided',
  X_MCP_CONFIRMATION_REJECTED: 'a person rejected this MCP tool call',
  X_MCP_CONFIRMATION_DECIDED: 'an MCP confirmation was already decided',
  X_MCP_CONFIRMATION_UNKNOWN: 'no MCP confirmation has that id',
  X_MCP_CONFIRMATION_TOOL_UNKNOWN: 'mcpConfirmations gates a tool this server does not project',
  X_MCP_CONFIRMATION_CONTESTED: 'identical concurrent MCP calls kept racing one confirmation',
  X_MCP_CONFIRMATION_ARGUMENTS_MISMATCH:
    'an MCP confirmation approval did not carry the arguments the agent sent',
  X_MCP_EFFECT_UNDECLARED: 'an MCP tool on a meta-split surface declares no effect',
  X_MCP_EFFECT_CONFLICT: 'a read-only MCP tool declares an effect',
  X_MCP_WRONG_TOOL: 'a meta-split action was called through the wrong dispatcher',
  X_MCP_USER_CONFIRMATION_REQUIRED:
    'a delete_resource commit did not carry confirmed_by_user: true',
  X_MCP_PROTOCOL_UNSUPPORTED:
    'the request names an MCP protocol version this server does not serve',
  X_MCP_HEADER_MISMATCH: 'an MCP request header is absent or disagrees with the body',
  X_MCP_ORIGIN_REFUSED: 'an MCP request came from a browser page on another origin',
  X_MCP_HOST_REFUSED: 'an MCP request named a Host that is not this machine',
  X_MCP_REMOTE_TOOL_CHANGED: "a remote MCP server's tool no longer matches tools.lock.json",
  X_MCP_REMOTE_REFUSED: 'a remote MCP server failed or refused the call',
  X_MCP_JOB_TOOL_INVALID: 'jobTool() was declared with something it cannot run',
  X_MCP_RECIPE_TOOL_UNKNOWN: 'an MCP recipe step names a tool this server does not project',
  X_MCP_RECIPE_EXAMPLE_INVALID: "an MCP recipe step's example fails its tool's input",
  X_MCP_RECIPE_UNKNOWN: 'an error links to a docs://recipes/ URI no recipe serves',
  X_MCP_RECIPE_URI_RESERVED: 'docs://recipes/ is owned by recipes:',
  X_MCP_REMOTE_AUTH_REQUIRED: 'a remote MCP server needs authorization this app does not hold',
  X_MCP_RECIPE_LINK_DANGLING:
    "a recipe links to a docs://<section>/ URI no recipe serves, or replay's caller cannot read",
  X_MCP_CONFIRMATION_QUORUM_PENDING:
    'an MCP confirmation needs more approvers before the call runs',
  X_MCP_CONFIRMATION_EVIDENCE_INVALID:
    'an MCP confirmation approval carries no valid signed evidence',
  X_MCP_CONFIRMATION_QUORUM_INVALID:
    'mcpConfirmations approvers resolved a quorum no approver set can meet',
  X_MCP_CATALOG_TOOL_DUPLICATE: 'a per-caller MCP catalog names one tool twice',
  X_MCP_CATALOG_UNRESOLVED: 'a per-caller MCP catalog could not be resolved',
  X_MCP_TENANT_REQUIRED: 'an MCP call names no tenant',
  X_MCP_TENANT_UNRESOLVED: 'the tenant of an MCP call could not be resolved',
  X_MCP_TENANT_INVALID: 'defineAppMcp declares its tenant argument inconsistently',
  X_MCP_INCLUDE_EARLY:
    "include: 'exposed' projected before the scan registered every exposed primitive",
  X_MCP_SPLIT_INVALID: 'defineAppMcp declares its meta-split options inconsistently',
  X_MCP_ELICITATION_URL_INVALID: 'a tool asked for a URL prompt no client may be shown',
};

// Titles must be registered for `format()` to render the contract's first line. Every code above is
// owned here and none is borrowed, so the call is unconditional: a second package claiming one has
// to fail as X_ERROR_CODE_DUPLICATE, not quietly keep whichever title was registered first.
registerErrorCodes(
  Object.fromEntries(Object.entries(MCP_ERROR_TITLES).map(([code, title]) => [code, { title }])),
  { owner: 'framework' },
);

// No `docs:` on the subclasses below: `UltimateError` fills it from `describeErrorCode(code).docs`,
// core's one `errorDocsUrl` — the docs site serves one page per code. The
// per-code links this file built until 9.x answered 404; restating one here would drift again.

/**
 * The one instruction that is SAFE on both of outcome 1's branches. `server.ts` appends it to the
 * wire message for a hidden tool and for an absent one alike, and `McpToolUnknownError` is its
 * in-process twin — one constant, so the sentence an agent reads over `-32601` and the one it
 * reads from a thrown error cannot drift. It names `tools/list` and nothing about the name it was
 * given: whether that name exists is exactly what the answer must not say.
 */
export const TOOL_UNKNOWN_FIX = 'call tools/list to read the catalog this caller may use';

/**
 * OUTCOME 1 of three: a tool name reached the dispatcher that no VISIBLE tool answers to —
 * the tool is absent, or it exists and this caller's role may never invoke it. One error for
 * both, on purpose. Thrown by in-process callers; over the wire the same condition is
 * `-32601` with the same message, so a role-hidden tool is indistinguishable from an absent
 * one even for a caller holding every scope in the system.
 */
export class McpToolUnknownError extends UltimateError {
  constructor(input: { name: string; visible: readonly string[] }) {
    super({
      code: 'X_MCP_TOOL_UNKNOWN',
      cause: `no MCP tool named "${input.name}" is visible to this caller (visible: ${
        input.visible.length > 0 ? input.visible.join(', ') : 'none'
      })`,
      fix: TOOL_UNKNOWN_FIX,
    });
  }
}

/**
 * OUTCOME 2 of three: the caller may SEE the tool, but the connection's token does not carry
 * its scope. Named out loud rather than hidden — the caller can legitimately fix this, and
 * hiding it would strand a well-behaved client. Scope belongs to the token, not to the
 * actor's permissions: granting it takes effect on the next connection, not this one.
 */
export class McpScopeDeniedError extends UltimateError {
  readonly scope: string;

  /**
   * `subject` names WHICH surface refused, because the two are declared in different places: a
   * tool's scope comes from `defineAppMcp({ scopes })`, a resource's is a field on the resource.
   * A fix line naming the wrong declaration is an instruction that cannot be followed.
   */
  constructor(input: { name: string; scope: string; subject?: 'tool' | 'resource' }) {
    const subject = input.subject ?? 'tool';
    super({
      code: 'X_MCP_SCOPE_DENIED',
      cause: `${subject} "${input.name}" requires scope "${input.scope}", which this connection's token does not carry`,
      fix:
        subject === 'tool'
          ? `{ actor, scopes: new Set(['${input.scope}']) }   // what the app's resolveToken(token) returns, then reconnect: scopes are fixed for the life of a connection — or drop "${input.scope}" from defineAppMcp({ scopes })`
          : `{ actor, scopes: new Set(['${input.scope}']) }   // what the app's resolveToken(token) returns, then reconnect: scopes are fixed for the life of a connection — or drop scope: '${input.scope}' from the resource declaring "${input.name}"`,
      // The agent's half: it cannot edit `defineAppMcp`, and its token is what it can change.
      callerFix: `this token was not granted scope "${input.scope}": ask the account owner for a token that includes it, then reconnect — scopes are fixed for the life of a connection, so retrying on this one is refused the same way`,
    });
    this.scope = input.scope;
  }
}

/** Arguments failed the tool's declared JSON Schema — the schema the agent was handed. */
export class McpArgsInvalidError extends UltimateError {
  constructor(input: { name: string; issues: readonly string[] }) {
    super({
      code: 'X_MCP_ARGS_INVALID',
      cause: `arguments for "${input.name}" are invalid: ${input.issues.join('; ')}`,
      fix: `{ jsonrpc: '2.0', id, method: 'tools/list' }   // re-read the inputSchema of "${input.name}", then resend tools/call with arguments it accepts`,
    });
  }
}

/**
 * A hand-written tool reached `defineAppMcp` with no policy. Boot-time, because a server that
 * starts and then refuses every call is indistinguishable from one that is merely broken —
 * and a tool that starts and then allows every call is a second door into the data.
 */
export class McpToolUnsafeError extends UltimateError {
  constructor(input: { name: string }) {
    super({
      code: 'X_MCP_TOOL_UNSAFE',
      cause: `tool "${input.name}" declares no policy; an unguarded tool is a second door into the data`,
      fix: `policy: '<resource>:<verb>'   // on the tool, reusing the permission its action uses`,
    });
  }
}

/**
 * A primitive was NAMED in `defineAppMcp`'s `actions`/`queries` but never declared
 * `mcp: { expose: true }`. Naming it there is the request to expose it, so the only two honest
 * answers are "project it" and "refuse": filtering it out silently ships a catalog missing a tool
 * its author believes is in it, and nothing fails until an agent asks for a tool that is not
 * there. Boot-time, with every offender named at once so one edit closes all of them.
 *
 * `include: 'exposed'` sweeps the registries and therefore DOES filter — that list is every
 * primitive the app registered, not a list anyone wrote out.
 */
export class McpToolUndeclaredError extends UltimateError {
  /** The offending primitive names, so a caller can report them without re-parsing `cause`. */
  readonly names: readonly string[];

  constructor(input: { names: readonly string[] }) {
    const names = input.names.join(', ');
    super({
      code: 'X_MCP_TOOL_UNDECLARED',
      cause: `listed in defineAppMcp but never declared mcp.expose: ${names}`,
      fix: "mcp: { expose: true, description: '<what it does>' }   // beside the policy on each — or drop it from the list and let include: 'exposed' project what opted in",
    });
    this.names = input.names;
  }
}

/**
 * `config.ai.mcp.expose` is `true` — the DEFAULT — and the web role found nothing to mount at
 * any `defineAppMcp` path. Two causes, one code: no `apps/<app>/mcp.ts` exports an `mcp`, or the one
 * that does was built without `resolveToken`, so `defineAppMcp` built no `route` (a token resolver
 * is what turns a bearer header into an actor, and an endpoint with no way to name its caller is
 * not one the framework will serve). Logged once per boot by the web role, never thrown: an app
 * with no agent surface yet is a working app, and this line is the instruction for the day it
 * wants one.
 */
export class McpAppUnmountedError extends UltimateError {
  readonly reason: 'missing' | 'no-route';
  constructor(input: {
    reason: 'missing' | 'no-route';
    path: string;
    file: string;
    /** Index in an `mcp` array export; absent for a single export or the first endpoint. */
    endpoint?: number;
  }) {
    const where =
      input.endpoint === undefined ? input.file : `${input.file} (mcp[${input.endpoint}])`;
    const route = input.endpoint === undefined ? `POST ${input.path}` : 'its endpoint';
    super({
      code: 'X_MCP_APP_UNMOUNTED',
      cause:
        input.reason === 'missing'
          ? `ai.mcp.expose is true and no ${input.file} exports mcp, so POST ${input.path} answers 404`
          : `${where} exports mcp with no route — defineAppMcp was given no resolveToken — so ${route} answers 404`,
      fix:
        input.reason === 'missing'
          ? `export const mcp = defineAppMcp({ include: 'exposed', resolveToken: (token) => resolveAgentToken(token) })   // in ${input.file} — or ai: { mcp: { expose: false } } in app.config.ts`
          : `resolveToken: (token) => resolveAgentToken(token)   // in the defineAppMcp({ ... }) at ${where} — the route is only built with one`,
    });
    this.reason = input.reason;
  }
}

/**
 * Two primitives project to one tool name. Refused at boot, not at first call: the agent would
 * reach whichever copy won — a call that succeeds against the wrong handler and reports nothing.
 */
export class McpToolDuplicateError extends UltimateError {
  /**
   * Which declaration each copy came from, when the projector knows — carried the way
   * `McpScopeUnknownError` carries `projected`, so a caller can show it without re-parsing
   * `cause`.
   */
  readonly declaredBy: readonly string[];

  constructor(input: { name: string; declaredBy?: readonly string[] | undefined }) {
    // Where the projector knows the sources the fix names THEM: on `@ultimat3/admin`'s path the
    // colliding string is an `AdminAction.name`, neither an export name nor a `tools` key.
    const sites = input.declaredBy ?? [];
    const from = sites.length > 0 ? ` (declared by ${sites.join(' and ')})` : '';
    super({
      code: 'X_MCP_TOOL_DUPLICATE',
      cause: `two primitives project to the MCP tool "${input.name}"${from}`,
      fix:
        sites.length > 0
          ? `rename one — "${input.name}" is projected by ${sites.join(' and ')}; change the name at one of them`
          : "rename one: the tool name is the primitive's export name, the `tools` record key, or an admin action's `name`",
    });
    this.declaredBy = sites;
  }
}

/**
 * Two resources claim one `ultimate://` URI. The twin of `McpToolDuplicateError`, and refused for
 * the same reason: a URI is quoted in AGENTS.md files, so `resources/read` reaching whichever copy
 * was wired last is a read that succeeds against the wrong document and reports nothing. Silent
 * replacement also made the answer depend on registration order, which is not a contract.
 */
export class McpResourceDuplicateError extends UltimateError {
  constructor(input: { uri: string }) {
    super({
      code: 'X_MCP_RESOURCE_DUPLICATE',
      cause: `two resources are registered at "${input.uri}"; a URI addresses one document`,
      fix: `register({ uri: '${input.uri}-<what-it-is>', … })   // one of the two at its own URI — or drop the duplicate registration`,
    });
  }
}

/**
 * `defineAppMcp`'s `scopes:` names a tool the server does not project. Boot-time and loud:
 * the alternative is a scope entry that quietly covers nothing, leaving the tool the author
 * meant to gate reachable by every connection — a gate that reads as declared and never runs.
 * The projected names travel with it, because the usual cause is a rename or a typo.
 */
export class McpScopeUnknownError extends UltimateError {
  /** The catalog as projected, so a caller can show it without re-parsing `cause`. */
  readonly projected: readonly string[];

  constructor(input: { scope: string; name: string; projected: readonly string[] }) {
    const projected = input.projected.length > 0 ? input.projected.join(', ') : 'nothing';
    super({
      code: 'X_MCP_SCOPE_UNKNOWN',
      cause: `scopes["${input.scope}"] names "${input.name}", which this server does not project (projected: ${projected})`,
      fix: `scopes: { '${input.scope}': ['<a projected name>'] }   // in defineAppMcp: spell "${input.name}" as one of the projected names above — or drop it`,
    });
    this.projected = input.projected;
  }
}

/**
 * Two scopes claim one tool. A tool carries ONE scope, so the second claim would either
 * overwrite the first or be dropped — decided by object key order, which is not a security
 * model. Refused at boot rather than resolved, because either resolution is a guess about
 * which capability the author meant a token to need.
 *
 * The two claimants travel with it, as `McpScopeUnknownError` carries the projected catalog: the
 * reader is usually an agent holding `--json`, and a sentence is not a field.
 */
export class McpScopeConflictError extends UltimateError {
  /** The two scopes that claimed the tool, in the order the map declared them. */
  readonly scopes: readonly [string, string];

  constructor(input: { name: string; scopes: readonly [string, string] }) {
    super({
      code: 'X_MCP_SCOPE_CONFLICT',
      cause: `tool "${input.name}" is claimed by two scopes ("${input.scopes[0]}" and "${input.scopes[1]}"); a tool carries one`,
      fix: `scopes: { '${input.scopes[0]}': ['${input.name}'] }   // in defineAppMcp: the single scope a token must hold for "${input.name}" — remove it from '${input.scopes[1]}', or keep it there and remove this entry`,
    });
    this.scopes = input.scopes;
  }
}

/** `scopes:` names none of these tools, so every token ran them — while a bearer mount over the
 * same map serves them to nobody. Refused at boot, every offender at once. */
export class McpScopeUncoveredError extends UltimateError {
  readonly uncovered: readonly string[];
  constructor(input: { uncovered: readonly string[] }) {
    const names = input.uncovered.map((name) => `"${name}"`).join(', ');
    super({
      code: 'X_MCP_SCOPE_UNCOVERED',
      cause: `defineAppMcp was given a scopes map that names no scope for ${names}, so no token scope gates them`,
      fix: `[${input.uncovered.map((name) => `'${name}'`).join(', ')}] — append each to the list of the scope a token must hold for it, in the scopes map passed to defineAppMcp; or drop it from include/actions/queries/tools`,
    });
    this.uncovered = input.uncovered;
  }
}

/** A malformed envelope or an unsupported method — a client bug, not an authz outcome. */
export class McpProtocolError extends UltimateError {
  constructor(input: { cause: string; fix?: string }) {
    super({
      code: 'X_MCP_PROTOCOL',
      cause: input.cause,
      fix: input.fix ?? `{ jsonrpc: '2.0', id, method, params }   // a JSON-RPC 2.0 body`,
    });
  }
}

/**
 * LAYER 3 of `db.query`'s four defences: the statement is not one read-only statement, so it
 * never reaches the server. Separate from the migration refusal below because the two want
 * different next commands, and a code that covers both tells the agent neither.
 *
 * The cause is the problem ALONE — no `db.query refused:` frame. The guard has two callers on two
 * surfaces (the MCP tool, and `@ultimat3/admin`'s `/_x` DB panel), and only the caller knows which
 * reader it is talking to: the panel added its own frame and rendered `refused: db.query refused:
 * …`, naming an MCP tool to a developer in a browser who never called one. Nothing is lost —
 * `X_MCP_QUERY_REJECTED`'s TITLE already says `db.query`, and `format()` renders it above the
 * cause, so the tool is named once, by the code, wherever the error surfaces.
 */
export class McpQueryRejectedError extends UltimateError {
  constructor(input: { cause: string; fix: string }) {
    super({
      code: 'X_MCP_QUERY_REJECTED',
      cause: input.cause,
      fix: input.fix,
    });
  }
}

/**
 * `db.migrate` was pointed at a database that is not a branch. Enforced, not documented — the
 * dev server holds real credentials, and a migration is the one dev tool that cannot be undone
 * by reading the error afterwards.
 *
 * Unframed for the same reason as the refusal above, and it is the same defect even with one
 * caller today: the title says `db.migrate`, so a `db.migrate refused:` cause said it twice. Two
 * adjacent errors in one file cannot answer "who names the surface" two different ways.
 */
export class McpNotBranchDbError extends UltimateError {
  constructor(input: { cause: string; fix: string }) {
    super({
      code: 'X_MCP_NOT_BRANCH_DB',
      cause: input.cause,
      fix: input.fix,
    });
  }
}

/**
 * An idempotent action's tool carries the reserved `idempotencyKey` argument, and this action's
 * own input already names a field that. One argument cannot be both the input a handler reads and
 * the key a retry replays under, so the projection refuses at boot instead of guessing which.
 */
export class McpIdempotencyKeyShadowedError extends UltimateError {
  constructor(input: { readonly name: string; readonly argument: string }) {
    super({
      code: 'X_MCP_IDEMPOTENCY_KEY_SHADOWED',
      cause: `${input.name} is idempotent and its input declares "${input.argument}", the MCP argument reserved for the idempotency key`,
      fix: `x actions show ${renderFixShellArg(input.name, '<action>')} --json   # rename its "${input.argument}" input field — MCP clients send the Idempotency-Key as the reserved "${input.argument}" argument, and the action receives the rest`,
      meta: { action: input.name, argument: input.argument },
    });
  }
}

/**
 * `assertMcpSurfaceBudget` measured a surface over the character budget the app declared for it.
 * Every over-budget surface is named in one throw, so one edit closes all of them.
 */
export class McpSurfaceOverBudgetError extends UltimateError {
  constructor(input: {
    readonly over: readonly {
      readonly surface: string;
      readonly size: number;
      readonly budget: number;
    }[];
  }) {
    super({
      code: 'X_MCP_SURFACE_OVER_BUDGET',
      cause: `over budget: ${input.over.map((o) => `${o.surface} is ${o.size} characters, budget ${o.budget}`).join('; ')}`,
      fix: "surface: 'meta'   // in defineAppMcp: group tools behind it — or shorten the tool descriptions or instructions it names, or raise the budget with the measured size and the reason in the same diff",
      meta: { over: input.over },
    });
  }
}
