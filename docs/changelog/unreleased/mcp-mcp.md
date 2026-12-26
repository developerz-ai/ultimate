### Added

- `@ultimat3/mcp`: `split.previewing` on a `'meta-split'` surface refuses a call before anyone is asked about it. `delete_resource` answered a clean preview for a call its tool always refuses, the user said yes, and only the commit failed. The hook is asked before the preview, and before the confirmation prompt of a `live: true` call without `confirmed_by_user: true`, with what `stricter` gets. A throw is the answer, rendered and audited as the same throw from the tool; returning changes nothing. A confirmed call is still decided by the tool alone. An action whose input declares `live` is never asked about, so its `live: true` call without the confirmation still prompts: it refuses in its own preview (#1957).
- `@ultimat3/mcp`: the hooks of `split` (`stricter`, `miss` and the new `previewing`) run as the caller they are asked about, and hear that call being cancelled, as a tool does: `useContext().actor` in them was the actor of the request around the call, on a `tenant` server not the tenant's.

### Fixed

- `@ultimat3/mcp`: a per-caller catalog that fails is reported to the monitor when a client asks for `tools/list`, as it was for `tools/call`. It was a log line only, so a server that listed no tools for anyone raised no alarm.
- `@ultimat3/mcp`: a `split` hook that writes into the envelope fields it is handed, on the call or on its caller, writes into a copy. The tool and the audit named the added field as if the caller had sent it.
