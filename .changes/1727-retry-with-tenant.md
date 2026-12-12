### Fixed

- `@ultimat3/mcp`: on a tenant-scoped server (`defineAppMcp({ tenant })`), `X_MCP_USER_CONFIRMATION_REQUIRED`'s `meta.retry_with` names the tenant the call acted in under `tenant.arg`, so the echoed `delete_resource` call replays as it is. The tenant step stripped the argument before the door built the echo.
