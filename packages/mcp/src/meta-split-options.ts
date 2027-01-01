// `split:` — what an app adds to the `'meta-split'` dispatchers: string fields of its own on their
// envelopes (a `reason`), and hooks: `stricter` sends one call to `delete_resource` by its arguments,
// `previewing` refuses it before it is rehearsed, `commitParams` says what its commit still needs,
// `miss` answers a call locating nothing.
//
// A field belongs to the CALL, never to the action: it is validated on the envelope and handed on
// as `caller.door.fields`, so no action input ever carries it. Boot check and the published
// entries here; the dispatch is `meta-split-call.ts`.

import { asCallerContext } from '@ultimat3/action';
import { renderCauseValue } from '@ultimat3/core';
import { withSignal } from './from-action';
import { McpSplitInvalidError } from './meta-errors';
import type { McpEffectClass } from './meta-split';
import { SPLIT_DISPATCHERS, SPLIT_TOOL_ENTRIES } from './meta-split';
import type { McpCaller, ToolArgs, ToolListEntry } from './registry';
import type { JsonSchema } from './wire';

/** One of `read_resource`, `write_resource`, `delete_resource`. */
export type McpSplitDispatcher = 'read_resource' | 'write_resource' | 'delete_resource';

/** One app-declared string field of a dispatcher envelope. */
export interface McpSplitField {
  /** What the field is for. Published by `tools/list`; an agent reads only this. */
  readonly description: string;
  /** The dispatchers that take it. Absent: all three. */
  readonly tools?: readonly McpSplitDispatcher[];
  /** A call through those dispatchers without it is refused as invalid arguments. Default `false`. */
  readonly required?: boolean;
  /** The longest value accepted. */
  readonly maxLength?: number;
}

/** One call, as `stricter` and `previewing` are asked about it: located, in scope, valid, admitted. */
export interface McpSplitCall {
  readonly caller: McpCaller;
  /** The dispatcher the call came through. */
  readonly tool: string;
  readonly resource: string;
  readonly action: string;
  /** What the action is: a read, or its declared effect. */
  readonly effect: McpEffectClass;
  /** The action's parameters, validated against its schema. */
  readonly params: ToolArgs;
  /** The declared envelope fields this call carried. */
  readonly fields: Readonly<Record<string, string>>;
}

/** One call, as the `miss` hook is asked about it: its `{ resource, action }` located nothing. */
export interface McpSplitMiss {
  /** The tenant actor on a `tenant` server: the tenant step ran before the call was located. */
  readonly caller: McpCaller;
  /** The dispatcher the call came through. */
  readonly tool: string;
  readonly resource: string;
  readonly action: string;
  /** The envelope's `params` object as sent, UNVALIDATED: no tool, no schema. `{}` when absent. */
  readonly params: Readonly<Record<string, unknown>>;
}

export interface McpSplitOptions {
  /** Field name → its declaration. A name the envelope already owns is refused at boot. */
  readonly fields?: Readonly<Record<string, McpSplitField>>;
  /**
   * Whether THIS call must come through `delete_resource`, where it previews unless `live: true`
   * and commits only with `confirmed_by_user: true`. Asked for a read on `read_resource` and a
   * write on `write_resource` — demanded there, the call is refused `X_MCP_WRONG_TOOL` naming
   * `delete_resource` and nothing runs — and for a read on `delete_resource`, which runs there
   * only when demanded. Fail-closed: anything but the literal `false` demands it, and a throw
   * fails the call. A write may always come through `delete_resource`; nothing widens
   * `write_resource` or `read_resource`.
   */
  readonly stricter?: (call: McpSplitCall) => boolean | Promise<boolean>;
  /**
   * Asked before `delete_resource` answers in the tool's place: the framework's own preview, or the
   * confirmation prompt of a `live: true` call without `confirmed_by_user: true`. A throw is the
   * call's answer instead, rendered and audited exactly as the same throw from the tool: nothing is
   * previewed, and no user is asked to approve a call that never runs. Returning (any value)
   * changes nothing, byte for byte; `params` and the fields are copies.
   *
   * Throw what the tool itself would throw, from the one function both call: a confirmed call is
   * decided by the tool alone, and this hook is not asked again. Nor is it asked for an action whose
   * input declares `live`: that one refuses in its own preview.
   */
  readonly previewing?: (call: McpSplitCall) => void | Promise<void>;
  /**
   * What the commit of this call needs in its `params` and the caller did not send: param name → the
   * words to put there, a `"<why, in one sentence>"`. Asked where `delete_resource` tells the caller
   * how to commit, and said in both of those answers: `commit_with.params` of the framework's preview
   * and `retry_with.params` of the confirmation prompt, each the caller's params and these together,
   * so the call as given is the one that runs.
   *
   * `retry_with` has no `params` where those two together are over 2,048 bytes, nested past 8 levels
   * or hold a name the framework redacts (`api_token`): sent as it is, that object is not the whole
   * call. Its `fix` then says `params: { ...params, _reason: "…" }`: the caller's own params, and
   * these added. There a hint is cut at 200 characters, and past 2,048 together the rest are counted
   * and not said, so keep each to one sentence.
   *
   * The caller is told these words as they are: nothing in them that it may not read.
   *
   * Without the hook a commit your tool refuses for a missing reason is the one the
   * framework told the agent to send. `undefined` or `{}`: both answers are what they were.
   *
   * It names a param and grants nothing: `live` and `confirmed_by_user` are left out, and the tool
   * still decides the commit. A throw is the call's answer, as a throw of `previewing` is.
   */
  readonly commitParams?: (
    call: McpSplitCall,
  ) =>
    | Readonly<Record<string, string>>
    | undefined
    | Promise<Readonly<Record<string, string>> | undefined>;
  /**
   * Asked when a dispatcher's `{ resource, action }` locates no tool THIS caller can see — after
   * the tenant step, so `caller` is the tenant actor. Returning (any value) keeps the hidden
   * answer, byte for byte the not-found of a tool that does not exist. A throw is the call's
   * answer instead, rendered and audited as a thrown refusal: a coded error's status, meta, fix
   * (its `callerFix` under `errorAudience: 'caller'`) and docs, on MCP and on any door that
   * forwards a `tools/call`.
   *
   * Decide ONLY from what this caller may already see plus public data. An answer that depends on
   * another tenant's rows, or on a tool this caller cannot see, turns the refusal into an oracle
   * across tenants: never reveal that a hidden tool exists.
   */
  readonly miss?: (call: McpSplitMiss) => void | Promise<void>;
}

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** What the envelopes already mean by these names. */
const OWNED: readonly string[] = [
  'resource',
  'action',
  'params',
  'live',
  'confirmed_by_user',
  // A plain name by the pattern, and never a key: assigning it sets a prototype.
  '__proto__',
];

/** Boot: the options can be served, and every field is a plain name the envelope does not own. */
export function assertSplit(split: McpSplitOptions, canSplit: boolean): void {
  const refuse = (cause: string): never => {
    throw new McpSplitInvalidError({ cause });
  };
  if (!canSplit) {
    refuse(
      "split: is declared, and surface is never 'meta-split', so no caller is served a dispatcher",
    );
  }
  const stricter: unknown = split.stricter;
  if (stricter !== undefined && typeof stricter !== 'function') {
    refuse(`split.stricter is ${renderCauseValue(stricter)}, and it has to be a function`);
  }
  const previewing: unknown = split.previewing;
  if (previewing !== undefined && typeof previewing !== 'function') {
    refuse(`split.previewing is ${renderCauseValue(previewing)}, and it has to be a function`);
  }
  const commitParams: unknown = split.commitParams;
  if (commitParams !== undefined && typeof commitParams !== 'function') {
    refuse(`split.commitParams is ${renderCauseValue(commitParams)}, and it has to be a function`);
  }
  const miss: unknown = split.miss;
  if (miss !== undefined && typeof miss !== 'function') {
    refuse(`split.miss is ${renderCauseValue(miss)}, and it has to be a function`);
  }
  for (const [name, field] of Object.entries(split.fields ?? {})) {
    const shown = renderCauseValue(name);
    if (!FIELD_NAME.test(name) || OWNED.includes(name)) {
      refuse(
        `split.fields names ${shown}, which is not a plain argument name, or is one the dispatcher envelope already owns`,
      );
    }
    const declared: Partial<McpSplitField> = field ?? {};
    if (typeof declared.description !== 'string' || declared.description.trim() === '') {
      refuse(`split.fields[${shown}] has no description, and an agent reads only that`);
    }
    const tools: unknown = declared.tools ?? SPLIT_DISPATCHERS;
    if (!Array.isArray(tools)) {
      refuse(`split.fields[${shown}].tools is ${renderCauseValue(tools)}, and it has to be a list`);
    }
    for (const tool of tools as readonly unknown[]) {
      if (typeof tool !== 'string' || !SPLIT_DISPATCHERS.includes(tool)) {
        refuse(
          `split.fields[${shown}].tools names ${renderCauseValue(tool)}, which is not a dispatcher`,
        );
      }
    }
    const max: unknown = declared.maxLength;
    if (max !== undefined && (typeof max !== 'number' || !Number.isInteger(max) || max < 1)) {
      refuse(
        `split.fields[${shown}].maxLength is ${renderCauseValue(max)}, and it has to be a positive integer`,
      );
    }
  }
}

/** The fields `dispatcher` takes, in declaration order. */
function fieldsFor(
  split: McpSplitOptions,
  dispatcher: string,
): readonly (readonly [string, McpSplitField])[] {
  return Object.entries(split.fields ?? {}).filter(
    ([, field]) => field.tools === undefined || field.tools.some((tool) => tool === dispatcher),
  );
}

/** The three dispatchers as THIS server publishes them: the constant entries plus its fields. */
export function splitEntries(split: McpSplitOptions | undefined): readonly ToolListEntry[] {
  if (split?.fields === undefined) return SPLIT_TOOL_ENTRIES;
  return SPLIT_TOOL_ENTRIES.map((entry) => {
    const fields = fieldsFor(split, entry.name);
    if (fields.length === 0) return entry;
    const properties: Record<string, JsonSchema> = { ...entry.inputSchema.properties };
    for (const [name, field] of fields) {
      const value: JsonSchema = {
        type: 'string',
        description: field.description,
        ...(field.maxLength === undefined ? {} : { maxLength: field.maxLength }),
      };
      Object.defineProperty(properties, name, { value, enumerable: true });
    }
    const required = fields.filter(([, field]) => field.required === true).map(([name]) => name);
    return {
      ...entry,
      inputSchema: {
        ...entry.inputSchema,
        properties,
        required: [...(entry.inputSchema.required ?? []), ...required],
      },
    };
  });
}

/** The declared fields one validated envelope carried — what `caller.door.fields` holds. */
export function fieldsOf(
  split: McpSplitOptions | undefined,
  dispatcher: string,
  args: ToolArgs,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  if (split === undefined) return out;
  for (const [name] of fieldsFor(split, dispatcher)) {
    const value = Object.hasOwn(args, name) ? args[name] : undefined;
    if (typeof value === 'string') Object.defineProperty(out, name, { value, enumerable: true });
  }
  return out;
}

/** What each hook runs in: the caller it is asked about, and the cancellation of their call. */
const asked = <T>(caller: McpCaller, signal: AbortSignal | undefined, hook: () => T): T =>
  asCallerContext(caller.actor, () => withSignal(signal, hook));

/**
 * `call` with envelope fields of its own, on it and on its caller: that caller goes on to the tool and
 * into the audit, which name the fields as they were sent, whatever a hook writes into them.
 */
const own = <C extends McpSplitCall | McpSplitMiss>(call: C): C => {
  const { door } = call.caller;
  const fields = { ...door?.fields };
  const caller = door === undefined ? call.caller : { ...call.caller, door: { ...door, fields } };
  return { ...call, caller, ...('fields' in call ? { fields: { ...call.fields } } : {}) };
};

/**
 * Ask the hook, as the caller it is about: it may ask `useContext()`, as the tool does that runs in
 * their name, and the request around both can be somebody else's. Anything but the literal `false`
 * demands the stricter door: a hook that forgets to answer must not be the one that lets a call
 * through the lighter one.
 */
export async function demandsStricter(
  split: McpSplitOptions | undefined,
  call: McpSplitCall,
  signal?: AbortSignal,
): Promise<boolean> {
  if (split?.stricter === undefined) return false;
  // Asked of `split`, as the other two hooks are: an app may write its own as a method.
  return (await asked(call.caller, signal, () => split.stricter?.(own(call)))) !== false;
}

/** What a hook threw, boxed: a thrown `undefined` is still a refusal, never "it returned". */
export interface HookRefusal {
  readonly thrown: unknown;
}

async function refusalOf(
  ask: () => void | Promise<void> | undefined,
): Promise<HookRefusal | undefined> {
  try {
    await ask();
    return undefined;
  } catch (thrown) {
    return { thrown };
  }
}

/** Ask the `miss` hook. `undefined`: keep the hidden not-found. */
export async function missRefusal(
  split: McpSplitOptions | undefined,
  call: McpSplitMiss,
  signal?: AbortSignal,
): Promise<HookRefusal | undefined> {
  if (split?.miss === undefined) return undefined;
  return refusalOf(() => asked(call.caller, signal, () => split.miss?.(own(call))));
}

/**
 * Ask the `previewing` hook. `undefined`: preview, or prompt, as without it. It is handed a copy of
 * the params too, so a hook that edits them cannot change the answer it let through.
 */
export async function previewRefusal(
  split: McpSplitOptions | undefined,
  call: McpSplitCall,
  signal?: AbortSignal,
): Promise<HookRefusal | undefined> {
  if (split?.previewing === undefined) return undefined;
  return refusalOf(() =>
    asked(call.caller, signal, () =>
      split.previewing?.({ ...own(call), params: structuredClone(call.params) }),
    ),
  );
}

/** What the dispatcher decides itself, so no hook may say it. */
const DECIDED: readonly string[] = ['live', 'confirmed_by_user'];

/** Ask the `commitParams` hook: what the commit still needs in its params, `{}` for nothing. */
export async function commitParamsOf(
  split: McpSplitOptions | undefined,
  call: McpSplitCall,
  signal?: AbortSignal,
): Promise<Readonly<Record<string, string>>> {
  if (split?.commitParams === undefined) return {};
  const added = await asked(call.caller, signal, () =>
    split.commitParams?.({ ...own(call), params: structuredClone(call.params) }),
  );
  return Object.fromEntries(
    Object.entries(added ?? {}).filter(([name]) => !DECIDED.includes(name)),
  );
}
