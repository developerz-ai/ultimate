### Fixed

- `@ultimat3/mcp`: `mcpClient()` and `mcpTools()` work with a server that speaks an older legacy revision, such as one on the official TypeScript SDK 1.23 or older. The client named `2025-11-25` in `mcp-protocol-version` whatever the server had answered to `initialize`, and such a server refuses that with a 400, so nothing could be listed or called. It now names the revision that was answered. One it does not speak ends the handshake as `X_MCP_REMOTE_REFUSED`, and the cause names it.
