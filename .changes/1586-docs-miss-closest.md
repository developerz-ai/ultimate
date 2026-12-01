### Changed

- `@ultimat3/mcp`: a `docs({ uri })` or `docs({ name })` miss answers `No doc at that URI. Closest:` with up to three URIs the caller can read, then `Full list: docs({})`, instead of `X_MCP_TOOL_UNKNOWN`. A caller's own recipe (`extraRecipes`) may set `label`, shown as `(<label>)` in place of `(yours)` and as `label` on the JSON row (#1586).
