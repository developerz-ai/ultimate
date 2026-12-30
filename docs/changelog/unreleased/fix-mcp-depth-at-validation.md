### Fixed

- `@ultimat3/mcp`: a `tools/call` whose arguments nest more than 256 levels deep is refused as any other invalid argument, after the tenant, visibility and scope. Its audit event now names the tool called and the tenant's actor. In 33.4.1 it named `tools/call` and the person, so an app that keeps its audit per tenant had nowhere to put it.
