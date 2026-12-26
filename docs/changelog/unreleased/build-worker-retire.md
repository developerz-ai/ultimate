### Fixed

- `@ultimat3/cli`: a worker container that is retired with SIGUSR2 while a health check is on the wire keeps the time it was given to finish its jobs. A late "unhealthy" answer restarted the child on the short bound and killed it, with its jobs still leased.
