// The boot-time refusals of the META surface (`surface: 'meta'` + `groups:` in `defineAppMcp`).
// Codes and titles are registered in `errors.ts` with the rest of the package's; these classes
// sit apart only so that file stays under the size ceiling.

import { isRedactedKey, isSecret, UltimateError } from '@ultimat3/core';

/**
 * The one instruction safe on both branches of outcome 1 for a META caller — the twin of
 * `TOOL_UNKNOWN_FIX`. Every not-found a meta caller receives carries THIS sentence, grouped name or
 * flat, absent or hidden: a second wording for one branch would be the oracle outcome 1 removes.
 */
export const META_UNKNOWN_FIX =
  'call tools/list and list_resources to read the catalog this caller may use';

/** `groups:` names a tool no projected or hand-written tool answers to. */
export class McpGroupUnknownError extends UltimateError {
  readonly projected: readonly string[];

  constructor(input: { group: string; name: string; projected: readonly string[] }) {
    const projected = input.projected.length > 0 ? input.projected.join(', ') : 'nothing';
    super({
      code: 'X_MCP_GROUP_UNKNOWN',
      cause: `groups["${input.group}"] names "${input.name}", which this server does not project (projected: ${projected})`,
      fix: `groups: { '${input.group}': { description, tools: ['<a projected name>'] } }   // in defineAppMcp: spell "${input.name}" as one of the projected names above — or drop it`,
    });
    this.projected = input.projected;
  }
}

/**
 * One tool claimed by two groups. `manage_resource` addresses a tool as `{ resource, action }`, so
 * a tool in two resources has two addresses — and which one `list_resources` shows would be
 * decided by object key order.
 */
export class McpGroupConflictError extends UltimateError {
  readonly groups: readonly [string, string];

  constructor(input: { name: string; groups: readonly [string, string] }) {
    super({
      code: 'X_MCP_GROUP_CONFLICT',
      cause: `tool "${input.name}" is listed in two groups ("${input.groups[0]}" and "${input.groups[1]}"); a tool belongs to one resource`,
      fix: `groups: { '${input.groups[0]}': { description, tools: ['${input.name}'] } }   // in defineAppMcp: the one group an agent should find "${input.name}" under — remove it from '${input.groups[1]}', or keep it there and remove this entry`,
    });
    this.groups = input.groups;
  }
}

/** A `listParams` key the tool's own input does not declare — a promise the query never keeps. */
export class McpListParamsInvalidError extends UltimateError {
  constructor(input: { name: string; key: string }) {
    super({
      code: 'X_MCP_LIST_PARAMS_INVALID',
      cause: `tool "${input.name}" whitelists "${input.key}" in listParams, and its input schema does not declare "${input.key}" — the query would never read it`,
      fix: `add "${input.key}" to the input of "${input.name}" (the query implements it), or drop it from mcp.listParams`,
    });
  }
}

/** `surface` and `groups` disagree: a meta surface with nothing behind it, or groups nobody sees. */
export class McpSurfaceInvalidError extends UltimateError {
  constructor(input: { cause: string }) {
    super({
      code: 'X_MCP_SURFACE_INVALID',
      cause: input.cause,
      fix: "surface: 'meta', groups: { posts: { description, tools: [...] } }   // together in defineAppMcp (or surface: (caller) => 'meta' | 'flat') — or drop both",
    });
  }
}

/** A grouped write on a `'meta-split'` surface that names no effect: no dispatcher can run it. */
export class McpEffectUndeclaredError extends UltimateError {
  readonly names: readonly string[];

  constructor(input: { names: readonly string[] }) {
    const names = input.names.join(', ');
    super({
      code: 'X_MCP_EFFECT_UNDECLARED',
      cause: `surface can be 'meta-split', and ${input.names.length} grouped write(s) declare no effect (${names}), so neither write_resource nor delete_resource can be picked for them`,
      fix: `mcp: { expose: true, effect: 'write' }   # on ${names} — 'delete' for an archive, a cancel, a send or a spend; a hand-written tool takes tools: { <name>: { effect } }`,
    });
    this.names = input.names;
  }
}

/** A grouped READ that declares an effect: a read is `read_resource`'s, whatever it says. */
export class McpEffectConflictError extends UltimateError {
  constructor(input: { name: string; effect: string }) {
    super({
      code: 'X_MCP_EFFECT_CONFLICT',
      cause: `"${input.name}" is a read (a query, or destructive: false) and declares effect: '${input.effect}'; on a meta-split surface a read is always run by read_resource`,
      fix: `mcp: { expose: true }   # on "${input.name}", without effect — or, if it changes state, make it an action (or a tool with destructive: true) and keep effect: '${input.effect}'`,
    });
  }
}

/** `split:` cannot be served as declared — see `meta-split-options.ts`. */
export class McpSplitInvalidError extends UltimateError {
  constructor(input: { cause: string }) {
    super({
      code: 'X_MCP_SPLIT_INVALID',
      cause: input.cause,
      fix: "defineAppMcp({ surface: 'meta-split', split: { fields: { reason: { description: 'Why this call is made.' } }, stricter: (call) => false } }) — the cause names the entry to fix; a field is a plain name other than resource, action, params, live and confirmed_by_user",
    });
  }
}

/**
 * The right action, the wrong dispatcher. Names the dispatcher that runs it; nothing ran.
 * `demanded`: the app's `stricter` hook sent THIS call to the stricter door, by its arguments.
 * `fields`: the caller's envelope fields the right door takes (a tenant `project`), carried into
 * the call the fix names — without them following it literally is refused by that door's schema.
 */
export class McpWrongToolError extends UltimateError {
  readonly useTool: string;

  constructor(input: {
    resource: string;
    action: string;
    called: string;
    useTool: string;
    demanded?: boolean;
    fields?: Readonly<Record<string, string>>;
  }) {
    const call = `${input.useTool}({ ${fieldsText(input.fields ?? {})}resource: "${input.resource}", action: "${input.action}", params })`;
    const subject =
      input.demanded === true
        ? `this call of ${input.resource}.${input.action}`
        : `${input.resource}.${input.action}`;
    super({
      code: 'X_MCP_WRONG_TOOL',
      cause: `${subject} is not run by ${input.called}; it is run by ${input.useTool} (wrong_tool_for_action). Nothing ran`,
      fix: `${call}   # the same params, on ${input.useTool}`,
      callerFix: `call ${call} with the same params`,
      meta: {
        resource: input.resource,
        action: input.action,
        called: input.called,
        use_tool: input.useTool,
      },
    });
    this.useTool = input.useTool;
  }
}

/**
 * The most bytes of the caller's own params a `retry_with` echoes. A problem document is a refusal,
 * not a payload (`MAX_PROBLEM_META_BYTES` drops a whole `meta` over 4 KiB), so an echo past this is
 * left out and the rest of the call is still carried.
 */
const MAX_ECHO_BYTES = 2048;
const MAX_ECHO_DEPTH = 8;

/** Whether `value` is plain JSON with no credential-shaped field at any depth. */
function cleanEcho(value: unknown, depth: number): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || depth > MAX_ECHO_DEPTH || isSecret(value)) return false;
  if (Array.isArray(value)) return value.every((item) => cleanEcho(item, depth + 1));
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.entries(value).every(
    ([key, item]) => !isRedactedKey(key) && cleanEcho(item, depth + 1),
  );
}

/**
 * The caller's own params, if they are fit to hand back, else `undefined` (`retry_with` then names
 * the call without them, and the fix text says to resend the same params). Fit means ALL of: plain
 * JSON, nested no deeper than `MAX_ECHO_DEPTH` levels, at most `MAX_ECHO_BYTES` UTF-8 bytes, and no
 * field NAME the framework redacts (`isRedactedKey`, the one answer logs and audit rows ask) at
 * any depth.
 *
 * What this guarantees, exactly: the echo is built from the call's own params and nothing else, so
 * no server-side value can enter it, and a field the framework would redact by name never rides a
 * document that is logged, stored in a transcript or relayed by an HTTP door. What it does NOT
 * claim: it reads names and shapes, never free-text VALUES, so a credential the caller typed into a
 * field that is not named like one (a `note`) is echoed back to that same caller, as the preview
 * (`params: resolved.args`) already returns it. Where that is not acceptable, an app names the
 * field like a credential, or an action declares nothing it should not take as input.
 */
function echoedParams(params: unknown): Readonly<Record<string, unknown>> | undefined {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return undefined;
  if (!cleanEcho(params, 0)) return undefined;
  if (bytesOf(params) > MAX_ECHO_BYTES) return undefined;
  // A tool that DECLARES `live` or `confirmed_by_user` keeps them in its params, and the dispatcher
  // reads a nested one before the top-level one (a nested `false` beside a top-level `true` is a
  // refusal). The echo is the call that runs, so the approval is said where it is read: left as the
  // caller sent it, a nested `false` would refuse the retry again, every time.
  const echo: Record<string, unknown> = { ...(params as Record<string, unknown>) };
  for (const flag of ['live', 'confirmed_by_user']) {
    if (Object.hasOwn(echo, flag)) echo[flag] = true;
  }
  return echo;
}

/** The arguments the dispatcher envelope owns: the echo says these itself, whatever else came in. */
const ENVELOPE = new Set(['resource', 'action', 'params', 'live', 'confirmed_by_user']);

const bytesOf = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

/**
 * The call's OTHER top-level arguments: the envelope fields an app's dispatcher declares (a
 * required `ticket`, a `project`). Without them the echoed call is refused by the dispatcher's own
 * schema, so they are part of the call to retry. Each entry is screened as the params are, by name,
 * shape and depth, and one that fails (a field named like a credential) is left out alone.
 */
function echoedEnvelope(extra: unknown): Readonly<Record<string, unknown>> {
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) return {};
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (ENVELOPE.has(key) || isRedactedKey(key) || !cleanEcho(value, 1)) continue;
    Object.defineProperty(kept, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return bytesOf(kept) > MAX_ECHO_BYTES ? {} : kept;
}

/**
 * `retry_with`: the complete `delete_resource` call that runs. Every top-level argument the caller
 * sent (the envelope's declared fields too), its params, `live: true` and the approval. The same
 * screens apply to the whole echo: a field the framework redacts by name, a value JSON cannot
 * carry, nesting past `MAX_ECHO_DEPTH`, and `MAX_ECHO_BYTES` over the envelope fields and params
 * TOGETHER. What fails is left out and the rest of the call stays: params are the first to go when
 * the whole is too large, since the refusal's text already says to resend them.
 */
function retryWith(input: {
  resource: string;
  action: string;
  params?: unknown;
  extra?: unknown;
}): Readonly<Record<string, unknown>> {
  const envelope = echoedEnvelope(input.extra);
  let params = echoedParams(input.params);
  // The budget is the params' own bytes plus the envelope fields' own bytes: no structure of its
  // own, so with no envelope field the cap is on the params alone, as it always was.
  const spent = Object.keys(envelope).length === 0 ? 0 : bytesOf(envelope);
  if (params !== undefined && spent + bytesOf(params) > MAX_ECHO_BYTES) params = undefined;
  return {
    ...envelope,
    resource: input.resource,
    action: input.action,
    ...(params === undefined ? {} : { params }),
    live: true,
    confirmed_by_user: true,
  };
}

/**
 * Envelope fields as the start of a call's argument list: each echoed as the caller sent it, or by
 * its name alone (shorthand for the same value) where `echoedEnvelope` keeps the value out — a
 * name the framework redacts, or fields too large to hand back.
 */
function fieldsText(fields: Readonly<Record<string, string>>): string {
  const echoed = echoedEnvelope(fields);
  return Object.keys(fields)
    .map((name) =>
      Object.hasOwn(echoed, name) ? `${name}: ${JSON.stringify(echoed[name])}, ` : `${name}, `,
    )
    .join('');
}

/** A `delete_resource` commit (`live: true`) without the user's approval. Nothing ran. */
export class McpUserConfirmationRequiredError extends UltimateError {
  constructor(input: { resource: string; action: string; params?: unknown; extra?: unknown }) {
    const call = `delete_resource({ resource: "${input.resource}", action: "${input.action}", params, live: true, confirmed_by_user: true })`;
    super({
      code: 'X_MCP_USER_CONFIRMATION_REQUIRED',
      cause: `${input.resource}.${input.action} commits only with confirmed_by_user: true; nothing ran`,
      fix: `${call}   # once the user approved this change, directly or by authorizing the task that includes it; live: false previews it without running`,
      callerFix: `ask the user to approve ${input.resource}.${input.action}, then call ${call} with the same params`,
      // `retry_with` is the `delete_resource` call that runs: what the caller sent, plus the
      // approval. Published through the reviewed row in `@ultimat3/http`'s `FRAMEWORK_PROBLEM_META`.
      meta: {
        resource: input.resource,
        action: input.action,
        retry_with: retryWith(input),
      },
    });
  }
}
