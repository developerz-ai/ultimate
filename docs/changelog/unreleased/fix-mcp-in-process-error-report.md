### Fixed

- `@ultimat3/mcp`: local routes can adopt `toolErrorOf(answer)` before rethrowing a tool failure, preserving one MCP `tools/call` error report with the original tool stack instead of a second route-stack report. Caller-audience extraction preserves redaction, including when HTTP renders the rethrow in development mode. Errors rebuilt from JSON remain separate failures.
