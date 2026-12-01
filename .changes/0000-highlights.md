### Highlights

- **An app's own statement can carry the session:** `verifySessionWithUser` takes the app's read, so the session, its user and the app's own rows (the memberships an actor is built from) arrive in one statement; `SESSION_WITH_USER_COLUMNS` and `sessionWithUserOf` are the select list and mapper the builtin adapter uses.
- **A confirmation refusal carries the call to retry, on every wire:** `retry_with` on `X_MCP_USER_CONFIRMATION_REQUIRED` is now the complete `delete_resource` call, envelope fields such as `project` included, and reaches both the HTTP problem and the MCP `structuredContent`.
- **An MCP client's first call to a missing tool answers `rpc`:** a fresh client gets `failure: 'rpc'` with `rpcCode: -32602`, not `malformed`.
