### Changed

- `@ultimat3/mcp`: `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` on an answer of `/mcp` are what is left to that caller. They were what was left to its whole network. On a 401 they are what is left of the failed tokens of its address.
- `@ultimat3/mcp`: a request that is refused before it is read as a call, because it is no JSON, too long, or its headers say something else than its body, counts as one read of its caller. So does one with the token of a person and no agent. An app's own pipeline counted those, by network.

### Fixed

- `@ultimat3/cli`: people behind one address no longer refuse each other on `/mcp`. Each call was counted twice, once for its caller and once for its network, 120 and then 2 a second for everybody in an office or behind one hosted client such as Claude. A caller is held to its own limits now, `defineAppMcp({ rateLimits })`.
- `@ultimat3/mcp`: a token that has worked from an address is not refused because others there sent wrong ones, and one that runs out is no longer counted as a wrong one by the call that finds it out. An address with 20 failures in a minute is still refused before any other token is looked at, a right one included.
- `@ultimat3/cli`: wrong tokens on `/mcp` from a connection that is closed at once are counted too, as of one address.
- `@ultimat3/db`: a transaction that the database took no connection for within `acquireTimeoutMs` is an outage as well: 503 and `Retry-After: 5` over HTTP, and "send the same request again" for an agent. It was a 500, where a full pool was a 503 already.
