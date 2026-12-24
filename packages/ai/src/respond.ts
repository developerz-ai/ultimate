// The `respond` tool an `llm()` / `agent()` answers through, and the reader that gets the answer
// back out of a turn: the tool call's arguments, or the prose parsed as JSON. One file so the
// envelope a non-object `output` is wrapped in and its unwrapping cannot drift apart.

import type { StandardSchemaV1 } from '@ultimat3/schema';
import { toJsonSchema, toWireSchema } from '@ultimat3/schema';
import type { GenerateResult } from './provider';
import type { LlmTool } from './tools';

/**
 * The tool the model answers through. One name, so the reader never has to guess — and shared
 * with `agent()`, which offers the app's tools alongside it and needs the same name to tell an
 * answer from a tool call.
 */
export const RESPOND = 'respond';

/** The one property a non-object `output` travels under. */
const ENVELOPE = 'value';

/** The tool for one `output`, and the reader that undoes whatever the tool did to it. */
export interface Respond {
  readonly tool: LlmTool;
  /** The answer in `result`, unwrapped — or `undefined` when there is none to validate. */
  read(result: GenerateResult): unknown;
}

/**
 * The output schema as the only tool the model may answer through — the spec's "structured
 * output drives tool use". `toWireSchema` is the projection an MCP client is served, so a model
 * and an agent are shown one shape, and a schema it cannot express throws HERE, at declaration
 * time.
 *
 * A tool's `input_schema` must be an OBJECT, so any other `output` (`t.string`, `t.number`, an
 * array) is wrapped in `{ value }` and unwrapped on the way back — never refused: `.stream()` is
 * documented for `output: t.string`, and the same declaration must work called plainly.
 */
export function respondFor(output: StandardSchemaV1): Respond {
  const schema = toWireSchema(output);
  const wrapped = schema.type !== 'object';
  return {
    tool: {
      name: RESPOND,
      description: 'Return the result. Call this exactly once; do not answer in prose.',
      input_schema: wrapped
        ? {
            type: 'object',
            properties: { [ENVELOPE]: schema },
            required: [ENVELOPE],
            additionalProperties: false,
          }
        : schema,
      strict: true,
    },
    read(result) {
      const call = result.toolCalls.find((c) => c.name === RESPOND);
      if (call !== undefined) return wrapped ? call.input[ENVELOPE] : call.input;
      // A model that answers in prose is a schema failure, not a crash, so it flows into the
      // repair turn. For a wrapped output the prose itself may BE the answer (`t.string`), the
      // rule `.stream()` already applies.
      const parsed = proseValue(output, result.text);
      return parsed === undefined && wrapped && result.text !== '' ? result.text : parsed;
    },
  };
}

/**
 * What a prose answer holds for `output`. For a free string that is the text itself — unquoted when
 * the WHOLE of it is one JSON string — because prose that merely shows a fenced `"hello"` was
 * answered as `hello`. Anything else is the JSON in it, a string of a declared form (an enum, a
 * uuid) included: prose around one is never the answer.
 */
export function proseValue(output: StandardSchemaV1, text: string): unknown {
  if (!isFreeString(output)) return parseJsonish(text);
  const whole = parsedJson(text);
  return typeof whole === 'string' ? whole : text;
}

/** Read off the full projection: the wire one drops `format`, and a uuid would read as free text. */
function isFreeString(output: StandardSchemaV1): boolean {
  const { type, enum: values, const: only, pattern, format } = toJsonSchema(output);
  return type === 'string' && [values, only, pattern, format].every((rule) => rule === undefined);
}

const FENCE = '```';
const TAG = 'json';

/**
 * The JSON in a prose answer. The whole text first: a fence inside a JSON string is part of the
 * value, and cutting there refused every answer that holds Markdown. Then the first fence to the
 * LAST one, for the same document wrapped in a block of its own; then the first closed pair.
 * `indexOf` scans, never a backtracking pattern: the regex this replaced re-scanned the tail from
 * every whitespace position after an unterminated fence — quadratic on model output.
 */
export function parseJsonish(text: string): unknown {
  const whole = parsedJson(text);
  if (whole !== undefined) return whole;
  const open = text.indexOf(FENCE);
  const close = open === -1 ? -1 : text.indexOf(FENCE, open + FENCE.length);
  if (close === -1) return undefined;
  const last = text.lastIndexOf(FENCE);
  const outer = parsedJson(untagged(text.slice(open + FENCE.length, last)));
  if (outer !== undefined || last === close) return outer;
  return parsedJson(untagged(text.slice(open + FENCE.length, close)));
}

const untagged = (block: string): string =>
  block.slice(0, TAG.length).toLowerCase() === TAG ? block.slice(TAG.length) : block;

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text.trim());
  } catch {
    return undefined;
  }
}
