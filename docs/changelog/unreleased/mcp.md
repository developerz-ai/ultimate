### Added

- `@ultimat3/mcp`: `split.previewing` on a `'meta-split'` surface refuses a call before anyone is asked about it. `delete_resource` answered a clean preview for a call its tool always refuses, the user said yes, and only the commit failed. The hook is asked before the preview, and before the confirmation prompt of a `live: true` call without `confirmed_by_user: true`, with what `stricter` gets. A throw is the answer, rendered and audited as the same throw from the tool; returning changes nothing. A confirmed call is still decided by the tool alone, and an action that declares `live` refuses in its own preview (#1957).
- `@ultimat3/mcp`: the hooks of `split` (`stricter`, `miss` and the new `previewing`) run as the caller they are asked about, as a tool does: `useContext().actor` in them was the actor of the request around the call, on a `tenant` server not the tenant's.

### Fixed

- `@ultimat3/mcp`: a route that asks an MCP server in its own process can keep a tool's failure one event in the monitor. It had only the JSON-RPC answer, so it raised a new error, and the same failure was counted twice, the second time with the route's stack. `mcpThrown(answer)` gives it what the tool threw: `const failed = mcpThrown(answer); if (failed !== undefined) throw failed.error;`. The answer itself is unchanged, and a client in another process gets what it always did. It gives nothing when raising the error would tell an HTTP client more than the answer said (#1993).
- `@ultimat3/mcp`: a per-caller catalog that fails is reported to the monitor when a client asks for `tools/list`, as it was for `tools/call`. It was a log line only, so a server that listed no tools for anyone raised no alarm.
