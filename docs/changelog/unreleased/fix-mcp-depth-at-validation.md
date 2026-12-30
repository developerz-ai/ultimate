### Highlights

- **The refusal of a tool call nested more than 256 levels deep is audited like any other invalid argument**, with the tenant's actor and the name called.

### Fixed

- `@ultimat3/mcp`: a `tools/call` whose arguments nest more than 256 levels deep is refused where arguments are checked, so an unknown tool, a tenant the caller is not in and a missing scope read their own answer again. The audit event of the refusal names what was called and the tenant's actor. In 33.4.1 it named `tools/call` and the person, so an app that keeps its audit per tenant had nowhere to put it.
