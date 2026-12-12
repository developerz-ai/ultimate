### Fixed

- `@ultimat3/mcp`: on a tenant-scoped server (`defineAppMcp({ tenant })`), `X_MCP_USER_CONFIRMATION_REQUIRED`'s `meta.retry_with` names the tenant the call acted in under `tenant.arg`, as the caller sent it. The tenant step stripped the argument before the door built the echo. The echo still replays as is only where its screens kept every input: a credential-named or oversize `params` is left out, and the call is resent with the same params.
