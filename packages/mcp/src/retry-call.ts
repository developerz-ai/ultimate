// The call a refusal tells its caller to make, built once and said twice: as text in `fix` and
// `callerFix`, as data in `meta`. Both are read off ONE list of arguments, so an argument cannot be
// in one half and missing from the other (#1875).

import { isRedactedKey, isSecret } from '@ultimat3/core';

export interface RetryCall {
  /** `tool({ project: "acme/app", resource: "crm", action: "remove", params, live: true })`. */
  readonly text: string;
  /** The same arguments as data. One the framework will not echo is absent here, named in `text`. */
  readonly args: Readonly<Record<string, unknown>>;
}

/** One argument of the call. Without `echo` only its name is said, and the caller resends its value. */
interface Argument {
  readonly name: string;
  readonly text: string;
  readonly echo?: { readonly value: unknown };
}

/** The arguments a dispatcher envelope owns: the call says these itself, whatever else came in. */
const ENVELOPE = new Set(['resource', 'action', 'params', 'live', 'confirmed_by_user']);

/**
 * The most bytes of the caller's own input a refusal echoes. A problem document is a refusal, not a
 * payload (`MAX_PROBLEM_META_BYTES` drops a whole `meta` over 4 KiB), so an echo past this is left
 * out and the rest of the call is still carried.
 */
const MAX_ECHO_BYTES = 2048;
const MAX_ECHO_DEPTH = 8;
/** The longest the text says of one param the app asks for: a hint, and the app's own to keep short. */
const MAX_HINT_CHARS = 200;

const bytesOf = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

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
 * The caller's own params with what the call still `needs`, if they are fit to hand back together,
 * else `undefined` (the call then names them and the caller resends its own). Fit means ALL of: plain JSON, nested no deeper than
 * `MAX_ECHO_DEPTH` levels, at most `MAX_ECHO_BYTES` UTF-8 bytes, and no field NAME the framework
 * redacts (`isRedactedKey`, the one answer logs and audit rows ask) at any depth.
 *
 * What this guarantees, exactly: the echo is built from the call's own params and the words the app
 * gave for the missing ones, so no server-side value can enter it, and a field the framework would redact by name never rides a
 * document that is logged, stored in a transcript or relayed by an HTTP door. What it does NOT
 * claim: it reads names and shapes, never free-text VALUES, so a credential the caller typed into a
 * field that is not named like one (a `note`) is echoed back to that same caller, as the preview
 * (`params: resolved.args`) already returns it. Where that is not acceptable, an app names the
 * field like a credential, or an action declares nothing it should not take as input.
 */
function echoedParams(
  params: unknown,
  needs: Readonly<Record<string, string>> = {},
): Readonly<Record<string, unknown>> | undefined {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return undefined;
  if (!cleanEcho(params, 0) || !cleanEcho(needs, 0)) return undefined;
  // A tool that DECLARES `live` or `confirmed_by_user` keeps them in its params, and the dispatcher
  // reads a nested one before the top-level one (a nested `false` beside a top-level `true` is a
  // refusal). The echo is the call that runs, so the approval is said where it is read: left as the
  // caller sent it, a nested `false` would refuse the retry again, every time.
  const echo: Record<string, unknown> = { ...(params as Record<string, unknown>), ...needs };
  for (const flag of ['live', 'confirmed_by_user']) {
    if (Object.hasOwn(echo, flag)) echo[flag] = true;
  }
  return echo;
}

const PLAIN_NAME = /^[A-Za-z_$][\w$]*$/;

/** A property name as source text: `change-ticket` is one only in quotes. */
const keyText = (name: string): string => (PLAIN_NAME.test(name) ? name : JSON.stringify(name));

const hintText = (words: string): string =>
  JSON.stringify(words.length > MAX_HINT_CHARS ? `${words.slice(0, MAX_HINT_CHARS)}…` : words);

/**
 * The call's OTHER top-level arguments: the tenant, and the envelope fields an app's dispatcher
 * declares (a required `ticket`). Without them the call is refused by the dispatcher's own schema.
 * Each is screened as the params are, by name, shape and depth, and one that fails (a field named
 * like a credential) is said by its name alone; so is every one when they are too large together.
 */
function envelopeArguments(sent: Readonly<Record<string, unknown>>): readonly Argument[] {
  const own = Object.entries(sent).filter(([name]) => !ENVELOPE.has(name));
  const clean = own.filter(([name, value]) => !isRedactedKey(name) && cleanEcho(value, 1));
  const fits = bytesOf(Object.fromEntries(clean)) <= MAX_ECHO_BYTES;
  const echoed = new Set(fits ? clean.map(([name]) => name) : []);
  return own.map(([name, value]) => (echoed.has(name) ? said(name, value) : { name, text: name }));
}

const said = (name: string, value: unknown): Argument => ({
  name,
  text: `${keyText(name)}: ${JSON.stringify(value)}`,
  echo: { value },
});

const argsOf = (parts: readonly Argument[]): Record<string, unknown> =>
  Object.fromEntries(parts.flatMap(({ name, echo }) => (echo ? [[name, echo.value]] : [])));

/** `undefined` for a key takes it out: JSON has no word for it, so it is never sent. */
const paramsText = (input: {
  readonly nestedApproval?: boolean;
  readonly leaves?: readonly string[];
  readonly needs?: Readonly<Record<string, string>>;
}): string => {
  const changed = [
    ...(input.nestedApproval === true ? ['confirmed_by_user: true'] : []),
    ...(input.leaves ?? []).map((name) => `${keyText(name)}: undefined`),
    ...Object.entries(input.needs ?? {}).map(
      ([name, words]) => `${keyText(name)}: ${hintText(words)}`,
    ),
  ];
  return changed.length === 0 ? 'params' : `params: { ...params, ${changed.join(', ')} }`;
};

/**
 * The call of `tool` that runs: every top-level argument the caller sent, its address, its params
 * and the `flags` it still lacks. `MAX_ECHO_BYTES` is over the envelope fields and the params
 * TOGETHER, and the params are the first to go: the text names them, and the caller holds them.
 */
export function retryCall(input: {
  readonly tool: string;
  /** The caller's own top-level arguments; the ones the envelope owns are said by this call. */
  readonly sent: Readonly<Record<string, unknown>>;
  readonly resource: string;
  readonly action: string;
  readonly params?: unknown;
  /** Flags the call needs, each said as `true`. */
  readonly flags?: readonly ('live' | 'confirmed_by_user')[];
  /** The caller's params carry a `confirmed_by_user` of their own, which is read first. */
  readonly nestedApproval?: boolean;
  /** What the caller put in its params and this tool refuses there: the retry leaves it out. */
  readonly leaves?: readonly string[];
  /** Params the call lacks, each with the words to put there: the app's, not the caller's input. */
  readonly needs?: Readonly<Record<string, string>>;
}): RetryCall {
  const envelope = envelopeArguments(input.sent);
  const echoed = argsOf(envelope);
  let params = echoedParams(input.params, input.needs);
  // The budget is the params' own bytes plus the envelope fields' own bytes: no structure of its
  // own, so with no envelope field the cap is on the params alone, as it always was.
  const spent = Object.keys(echoed).length === 0 ? 0 : bytesOf(echoed);
  if (params !== undefined && spent + bytesOf(params) > MAX_ECHO_BYTES) params = undefined;
  const parts: readonly Argument[] = [
    ...envelope,
    said('resource', input.resource),
    said('action', input.action),
    {
      name: 'params',
      // Always by name: the caller holds them, and a line an agent reads is no place for 2 KB.
      text: paramsText(input),
      ...(params === undefined ? {} : { echo: { value: params } }),
    },
    ...(input.flags ?? []).map((flag) => said(flag, true)),
  ];
  return {
    text: `${input.tool}({ ${parts.map((part) => part.text).join(', ')} })`,
    args: argsOf(parts),
  };
}
