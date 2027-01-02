### Fixed

- `@ultimat3/jobs`: the daily repair of stranded step records no longer reads all of `x_job_steps`. It reads the old end of the primary key, which is where they are, since a run id holds its time. With a million records: 9 ms instead of 215. It runs once a day in each process, so also after each release. No migration.
- `@ultimat3/http`: outside dev, a 404 (`X_ROUTE_NOT_FOUND`) and a 405 (`X_METHOD_NOT_ALLOWED`) tell the caller what the caller can do. Their `fix` was a command for the app's author, `x routes --json`. A 404 says the same for a path that is hidden from the caller as for one that is not there. In dev nothing changed.
