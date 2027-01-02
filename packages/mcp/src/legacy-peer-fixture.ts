// What the official TypeScript SDK does with a request's `mcp-protocol-version`, for a test that
// stands in for a legacy server: one that answered `initialize` and never looked at the header again
// hid that no server on an SDK older than 2025-11-25 could be listed or called.

/** What SDK 1.23 and older know; asked for a newer one, they answer `initialize` with the first. */
export const OLDER_SDK_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'] as const;

/**
 * The 400 for a request that names a version not in `known`, as `validateProtocolVersion` answers it:
 * code -32000, `id: null`. `undefined` where it is known, or none is named.
 */
export function versionRefusal(
  init: RequestInit,
  known: readonly string[] = OLDER_SDK_VERSIONS,
): Response | undefined {
  const named = new Headers(init.headers).get('mcp-protocol-version');
  if (named === null || known.includes(named)) return undefined;
  const message = `Bad Request: Unsupported protocol version (supported versions: ${known.join(', ')})`;
  return Response.json(
    { jsonrpc: '2.0', error: { code: -32000, message }, id: null },
    { status: 400 },
  );
}
