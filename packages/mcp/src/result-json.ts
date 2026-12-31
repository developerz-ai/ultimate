// Keep MCP result rendering total, with distinct failures before and after tool execution.

import type { ContentBlock, McpToolResult } from './registry';

/** Convenience constructor for a one-block text result. */
export function textResult(text: string, isError = false): McpToolResult {
  const content: readonly ContentBlock[] = [{ type: 'text', text }];
  // exactOptionalPropertyTypes: attach `isError` only when it is true.
  return isError ? { content, isError: true } : { content };
}

/**
 * A result's blocks as MCP spells them. A `resource` block names a URI and carries no contents,
 * which is a `resource_link`; an embedded `resource` with none is a frame a validating client
 * refuses whole. `name` is required on a link, and the URI is the only name the block has.
 */
export function wireContent(blocks: readonly ContentBlock[]): readonly unknown[] {
  return blocks.map((block) =>
    block.type === 'resource' ? { ...block, type: 'resource_link', name: block.uri } : block,
  );
}

/**
 * Compact JSON saves caller context on every result. An app's return value can be undefined or
 * throw during serialization, neither of which may escape as an invalid MCP frame.
 */
export function jsonResult(value: unknown): McpToolResult {
  const text = serialize(value);
  return text === undefined ? UNSERIALIZABLE : textResult(text);
}

/**
 * `jsonResult` plus `structuredContent`, for a tool that publishes an `outputSchema`. The structured
 * copy is the SERIALIZED value read back, never the value itself, so a `Date` is the string the
 * text block carries and a class instance is its JSON, exactly what a client validating against the
 * schema is handed. `wrap` names the key an array answer is published under (`rows` for a query),
 * because MCP's `structuredContent` is an object.
 *
 * An answer whose JSON is not an object (after `wrap`) gets no structured copy: the schema said
 * object, and a structured copy that contradicts its schema is refused by a validating client.
 */
export function structuredResult(value: unknown, wrap?: string): McpToolResult {
  const text = serialize(value);
  if (text === undefined) return UNSERIALIZABLE;
  const parsed: unknown = JSON.parse(text);
  const structured = wrap === undefined ? parsed : { [wrap]: parsed };
  if (typeof structured !== 'object' || structured === null || Array.isArray(structured)) {
    return textResult(text);
  }
  return {
    content: [{ type: 'text', text }],
    structuredContent: structured as Record<string, unknown>,
  };
}

/** Only for a framework preview that does not dispatch the tool. */
export function previewResult(value: unknown): McpToolResult {
  const text = serialize(value);
  return text === undefined ? UNSERIALIZABLE_PREVIEW : textResult(text);
}

const UNSERIALIZABLE: McpToolResult = textResult(
  'the tool ran, but its result is not JSON (a bigint, a cycle, or a toJSON that threw) — the tool has to return a JSON-serialisable value',
  true,
);

const UNSERIALIZABLE_PREVIEW: McpToolResult = textResult(
  'the preview could not be written because its parameters are not JSON; the tool did not run',
  true,
);

/** Compact JSON, `'null'` for a value with no JSON form, `undefined` when serializing threw. */
function serialize(value: unknown): string | undefined {
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    return undefined;
  }
}
