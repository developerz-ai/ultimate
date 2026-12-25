# Unreleased

### Changed

- `@ultimat3/cli`, `@ultimat3/http`: a script, a stylesheet or an icon of the build is served without asking who wants it. Each one read the session and wrote the shared rate limit, for a file already in memory, and answered 500 when either failed: its island stayed dead. The `assets` limit is counted in each process's memory now, by address and no longer by signed-in person. Behind a proxy, set `TRUSTED_PROXY_HOPS`, or all visitors share one allowance. A route of yours that reads nothing can say `rateLimitScope: 'process'` too (#1934).
