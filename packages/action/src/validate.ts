/**
 * Schema validation for every surface. One code path covers HTTP, MCP, jobs and
 * direct server calls, so all four reject the same payload with the same code
 * and the same issue text — on the way in and on the way out.
 */

import type { InferOutput, StandardSchemaV1 } from '@ultimat3/schema';
import { formatIssues, MAX_ISSUES, toValidationIssues, validateAsync } from '@ultimat3/schema';
import { InputInvalidError, OutputInvalidError } from './errors';
import { unknownKeyRefusal } from './validate-unknown-keys';

/**
 * The refusal carries the issue list as well as the line, and the two are ONE value rendered twice:
 * `formatIssues` reads `path` and `message`, which is exactly what `toValidationIssues` copied out
 * of the library's own issues, so the string is byte-identical to the one this threw before.
 *
 * `toValidationIssues`, never the raw `result.issues`: a conforming library's issue object may
 * carry members Ultimate's shape does not — including the rejected VALUE — and this list is
 * handed to an HTTP surface that returns it to the caller. Four members travel, and
 * `describeValue` is what keeps a value out of the fifth.
 */
export async function parseActionInput<S extends StandardSchemaV1>(
  schema: S,
  raw: unknown,
  actionName: string,
): Promise<InferOutput<S>> {
  const result = await validateAsync(schema, raw);
  // #1281: a key the schema does not declare is refused, never dropped — the published
  // `additionalProperties: false` is what the parse does. Walked on `raw` (the parsed value no
  // longer carries the key) and beside a failed parse too, so one answer names every mistake —
  // within the room the parse left: a parse that filled the list earns no walk at all.
  const parsed = result.issues === undefined ? [] : toValidationIssues(result.issues);
  const unknown = unknownKeyRefusal(schema, raw, MAX_ISSUES - parsed.length);
  if (result.issues === undefined && unknown.issues.length === 0) return result.value;
  const issues = [...parsed, ...unknown.issues].slice(0, MAX_ISSUES);
  // `issuesTruncated`: validation stopped at `MAX_ISSUES`, and the refusal must say the list is
  // a prefix rather than let a client render 100 rejections as the whole answer.
  throw new InputInvalidError(
    actionName,
    formatIssues(issues).join('; '),
    issues,
    'action',
    (result.issues !== undefined && result.issuesTruncated === true) ||
      unknown.truncated ||
      parsed.length + unknown.issues.length > MAX_ISSUES,
    unknown.rename,
  );
}

/**
 * The parse without the refusal: the value, or `undefined` when it does not parse. Only for a
 * record of an attempt already refused on other grounds (`invoke`'s audit of a before-input
 * denial) — never on a path that goes on to run anything.
 */
export async function parsedOrNothing(schema: StandardSchemaV1, raw: unknown): Promise<unknown> {
  const result = await validateAsync(schema, raw);
  return result.issues === undefined ? result.value : undefined;
}

/**
 * The handler's return value is data too. Parsing it is what makes the OpenAPI
 * response schema, the typed client and the MCP `outputSchema` true rather than
 * documentation — a handler that drifts from `output` fails on its own call.
 */
export async function validateOutput<S extends StandardSchemaV1>(
  schema: S,
  produced: unknown,
  actionName: string,
): Promise<InferOutput<S>> {
  const result = await validateAsync(schema, produced);
  if (result.issues !== undefined) {
    throw new OutputInvalidError(actionName, formatIssues(result.issues).join('; '));
  }
  return result.value;
}

/**
 * A REPLAYED answer's parse. JSON has no `undefined`, so a store that keeps the answer as JSON (the
 * Postgres store) hands back `null` for a handler that returned nothing — and an output schema
 * that accepted `undefined` refused its own replay. A stored `null` the schema refuses is read as
 * the `undefined` it stood for, when the schema takes that; any other refusal is the first one.
 */
export async function validateReplayedOutput<S extends StandardSchemaV1>(
  schema: S,
  stored: unknown,
  actionName: string,
): Promise<InferOutput<S>> {
  const result = await validateAsync(schema, stored);
  if (result.issues === undefined) return result.value;
  if (stored === null) {
    const absent = await validateAsync(schema, undefined);
    if (absent.issues === undefined) return absent.value;
  }
  throw new OutputInvalidError(actionName, formatIssues(result.issues).join('; '));
}
