/**
 * A read's input parse — `@ultimat3/action`'s `validate.ts` twin. Bounded by `@ultimat3/schema`'s
 * `MAX_ISSUES` (`validateAsync` stops collecting there), and the refusal carries the list a form
 * binds to plus `issuesTruncated`, so a hostile 10k-item input costs a hundred rejections.
 */

import type { StandardSchemaV1 } from '@ultimat3/schema';
import { formatIssues, MAX_ISSUES, toValidationIssues, validateAsync } from '@ultimat3/schema';
import { QueryInputInvalidError } from './errors';
import { unknownKeyRefusal } from './validate-unknown-keys';

/**
 * `toValidationIssues`, never the raw `result.issues`: a conforming library's issue may carry the
 * rejected VALUE, and this list reaches the HTTP problem document.
 *
 * #1281: a key the schema does not declare is refused, never dropped — on every build, the
 * `unenforced` one and a live window's key included, so no surface keeps the old silence. Walked on
 * `raw` (the parsed value no longer carries the key) and beside a failed parse too.
 */
export async function parseQueryInput(
  schema: StandardSchemaV1,
  raw: unknown,
  name: string,
): Promise<unknown> {
  const result = await validateAsync(schema, raw);
  const parsed = result.issues === undefined ? [] : toValidationIssues(result.issues);
  // Within the room the parse left: a parse that filled the list earns no walk at all.
  const unknown = unknownKeyRefusal(schema, raw, MAX_ISSUES - parsed.length);
  if (result.issues === undefined && unknown.issues.length === 0) return result.value;
  const issues = [...parsed, ...unknown.issues].slice(0, MAX_ISSUES);
  throw new QueryInputInvalidError(
    name,
    formatIssues(issues).join('; '),
    issues,
    (result.issues !== undefined && result.issuesTruncated === true) ||
      unknown.truncated ||
      parsed.length + unknown.issues.length > MAX_ISSUES,
    unknown.rename,
  );
}

/** The parse without the refusal — only for the record of a read already refused on other grounds. */
export async function parsedOrNothing(schema: StandardSchemaV1, raw: unknown): Promise<unknown> {
  const result = await validateAsync(schema, raw);
  return result.issues === undefined ? result.value : undefined;
}
