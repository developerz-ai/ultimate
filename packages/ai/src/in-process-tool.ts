// Single responsibility: `inProcessTool()` — a tool that exists only for an agent in this
// process. A name, a description, an input schema and an `execute`; nothing an MCP surface, an
// HTTP route, `openapi.json` or the manifest ever sees.
//
// Not a ninth primitive and not an action: it is a function the agent's own action may call, as
// code in that action's `handle` would be. The AGENT is the operation with a policy; this runs as
// `ctx.actor` inside it, and anything it reaches that needs its own authorization is an `action()`
// it calls — whose policy then decides, as always.
//
// It exists because the other way to give an agent a tool was to declare an action
// `mcp: { expose: true }` — the same flag that serves it to every external MCP client. A tool that
// must never be an MCP tool had to claim it was one.

import { InputInvalidError } from '@ultimat3/action';
import type { Actor } from '@ultimat3/core';
import type { InferOutput, StandardSchemaV1 } from '@ultimat3/schema';
import { formatIssues, toWireSchema, validateAsync } from '@ultimat3/schema';
import { Deferral } from './deferred-tool';
import { AiRequestInvalidError } from './errors';
import { RESPOND } from './respond';
import type { ProjectableAction } from './tools';

export interface InProcessToolDef<TInput extends StandardSchemaV1> {
  /** What the model calls it. Letters, digits, `_` and `-`, at most 64 — what every provider takes. */
  readonly name: string;
  /** What the model reads to decide when to call it. Required: a tool with none is never chosen well. */
  readonly description: string;
  /** Parses what the model sent before `execute` sees it; projected as the tool's input schema. */
  readonly input: TInput;
  /**
   * Runs as the request's own actor — never one the model named. Throw an `UltimateError` to refuse:
   * its code, cause and fix are what the model reads (`discloseErrors`).
   */
  execute(args: { readonly input: InferOutput<TInput>; readonly actor: Actor }): unknown;
  /** `false` withholds this tool's refusals from the model as a projected tool's are. Default `true`. */
  readonly discloseErrors?: boolean;
}

/**
 * A tool whose answer comes from OUTSIDE the run: a person's decision, a webhook, another system's
 * callback. No `execute`: a call whose arguments pass `input` ends the run as `X_AGENT_PARKED`,
 * with a signed handle (`parkedOf`), and `.continue(input, { transcript, toolResults })` answers it
 * — in this process or another, seconds or weeks later. Arguments `input` refuses are answered to
 * the model at once, as any tool's are, so what reaches a person is always well formed.
 */
export interface DeferredToolDef<TInput extends StandardSchemaV1>
  extends Omit<InProcessToolDef<TInput>, 'execute'> {
  readonly defer: true;
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** One whose answer comes later, from outside the run (`DeferredToolDef`). */
export function inProcessTool<TInput extends StandardSchemaV1>(
  def: DeferredToolDef<TInput>,
): ProjectableAction;
/** A tool for `agent({ tools })` that is this process's alone. Declared once, at module scope. */
// Last: `Parameters<typeof inProcessTool>` reads the last overload, and apps type a config by it.
export function inProcessTool<TInput extends StandardSchemaV1>(
  def: InProcessToolDef<TInput>,
): ProjectableAction;
export function inProcessTool<TInput extends StandardSchemaV1>(
  def: InProcessToolDef<TInput> | DeferredToolDef<TInput>,
): ProjectableAction {
  if (!NAME.test(def.name) || def.name === RESPOND) {
    throw new AiRequestInvalidError({
      detail: `inProcessTool() was given the name ${JSON.stringify(def.name)}; a tool name is 1 to 64 letters, digits, "_" or "-", and "${RESPOND}" is the answer tool's`,
      fix: "inProcessTool({ name: 'kbRead', … })   # letters, digits, _ and - only",
    });
  }
  if (def.description.trim() === '') {
    throw new AiRequestInvalidError({
      detail: `inProcessTool("${def.name}") has an empty description, and the description is all the model has to decide when to call it`,
      fix: `inProcessTool({ name: '${def.name}', description: 'Read one document by id.', … })`,
    });
  }
  if (isDeferred(def) && 'execute' in def) {
    // One of the two would be ignored, and either way the reader of the declaration is wrong.
    throw new AiRequestInvalidError({
      detail: `inProcessTool("${def.name}") declares both defer: true and an execute; a deferred call is answered from outside the run, so execute would never run`,
      fix: `inProcessTool({ name: '${def.name}', description, input, defer: true })   # or keep execute and drop defer`,
    });
  }
  return {
    name: def.name,
    description: def.description,
    // A schema the wire cannot express throws HERE, at declaration — as `respondFor`'s does.
    inputJsonSchema: toWireSchema(def.input),
    inProcess: true,
    ...(def.discloseErrors === undefined ? {} : { discloseErrors: def.discloseErrors }),
    parseInput: (raw) => parseToolInput(def, raw),
    async run({ input, actor }) {
      const parsed = await parseToolInput(def, input);
      return isDeferred(def) ? new Deferral(parsed) : def.execute({ input: parsed, actor });
    },
  };
}

const isDeferred = <TInput extends StandardSchemaV1>(
  def: InProcessToolDef<TInput> | DeferredToolDef<TInput>,
): def is DeferredToolDef<TInput> => 'defer' in def && def.defer === true;

/** The input parse `run` makes, alone — also what an agent eval holds this tool's double to. */
async function parseToolInput<TInput extends StandardSchemaV1>(
  def: Pick<InProcessToolDef<TInput>, 'name' | 'input'>,
  raw: unknown,
): Promise<InferOutput<TInput>> {
  const parsed = await validateAsync(def.input, raw);
  if (parsed.issues !== undefined) {
    // The line only: the structured issues are `@ultimat3/action`'s own shape, for a form.
    throw new InputInvalidError(
      def.name,
      formatIssues(parsed.issues).join('; '),
      undefined,
      'tool',
    );
  }
  return parsed.value;
}
