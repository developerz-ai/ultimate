### Added

- `@ultimat3/mcp`: `docsTool: { miss: 'closest' }` answers a `docs({ uri })` miss with `No doc at that URI.` and a `docs({ name })` miss with `No doc named "<name>".`, then, when any recipe is visible to the caller, `Closest:` and up to three of their URIs, then `Full list: docs({})`. The default stays `X_MCP_TOOL_UNKNOWN`. A caller's own recipe (`extraRecipes`) may set `label`, shown as `(<label>)` in place of `(yours)` and as `label` on the JSON row (#1586).
