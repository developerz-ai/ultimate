### Added

- `@ultimat3/mcp`: `handle(request, { addressUnknown: true })` says that the host looked and nobody can tell where the caller is. Those are counted as of one address, and `resolveToken` is told `null`, as it is without an `address`. A mounted app says it by itself.
- `@ultimat3/http`: `liveRateLimitStore`, the store the boot installed, asked at each call. For a limiter that is built before the boot has one.

### Changed

- `@ultimat3/mcp`: `defineAppMcp` counts in the store the boot installed, `runtime.rateLimitStore` or Postgres, where the app's other limits are counted. It counted in each replica's memory, so three replicas let a caller send three times `rateLimits`. A `rateLimitStore` of its own still wins. Two endpoints over one store have an allowance each.
- `@ultimat3/mcp`: `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` on an answer of `/mcp` say the allowance it was charged to: its caller's, or on a 401 and on a 429 before the look-up the failures left to its address. They were what was left to the whole network. The 401 of a token that worked before and has run out has none, because nothing is charged for it.
- `@ultimat3/mcp`: a request that is refused before it is read as a call, because it is no JSON, too long, or its headers say something else than its body, counts as one read of its caller. So does one with the token of a person and no agent, in a count of its own. An app's own pipeline counted those, by network.
- `@ultimat3/mcp`: a refused `Origin` is counted by its address, as many a minute as failed tokens and apart from them, and an address that is closed is one `throttled` event of `onAudit` until it is open again, and no longer one for each request.

### Fixed

- `@ultimat3/cli`: people behind one address no longer refuse each other on `/mcp`. Each call was counted twice, once for its caller and once for its network, 120 and then 2 a second for everybody in an office or behind one hosted client such as Claude. A caller is held to its own limits now, `defineAppMcp({ rateLimits })`.
- `@ultimat3/mcp`: wrong tokens sent at once are held as ones sent in turn are: a replica looks up no more of them than their address has failures left. Replicas charge one count and do not wait for each other's look-ups, so N of them may look up N times as many at most. Good ones that nobody has seen yet wait for a place and are served.
- `@ultimat3/mcp`: a token that has worked from an address is not refused because others there sent wrong ones, for as long as that replica remembers it, and one that runs out is no longer counted as a wrong one. An address with 20 failures in a minute is still refused before any other token is looked at, a right one included.
- `@ultimat3/mcp`: a token that is sent more than four times as often as its caller may call, on one replica, is refused before it is looked up and before its body is read.
- `@ultimat3/cli`: wrong tokens on `/mcp` from a connection that is closed at once are counted too, as of one address.
- `@ultimat3/db`: a transaction that the database took no connection for within `acquireTimeoutMs` is an outage as well: 503 and `Retry-After: 5` over HTTP, and "send the same request again" for an agent. It was a 500, where a full pool was a 503 already.
