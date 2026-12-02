### Fixed

- `defineAppMcp` catalog errors keep a colliding runtime name as data in the error's `cause` and no longer build it into the code-shaped `fix` snippet. The `X_MCP_CATALOG_TOOL_DUPLICATE` fix is now a static, pasteable remedy with a `<unique-name>` placeholder, so neither the catalog name nor its kind can change the code an agent is told to run. The error code, title, cause and fix contract are unchanged.
