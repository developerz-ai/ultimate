### Fixed

- `@ultimat3/mcp`: `mcpClient()` and `mcpTools()` take a server's answer as soon as it is in the event stream. Before, they read the stream to its end, so a server that left it open after the answer was waited for until the deadline and then called "not reachable", for a call that had run.
- `@ultimat3/mcp`: a remote call that got no answer before its deadline says so, and that it may have run. It said "not reachable", as for a server that was never reached.
