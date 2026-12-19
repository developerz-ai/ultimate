### Changed

- A worker's database pool defaults to its job slots + 3 (11, was 8), so its announce, heartbeat and outbox claim never wait behind busy jobs.
  - A pool the framework sized grows to that figure at start (`client.grow`), counting queues only a registered job names. One pool only: a primary/replica pair or PGlite keeps its size.
  - A `DATABASE_POOL_MAX` below it logs `X_DB_POOL_BELOW_CONCURRENCY`; a supervised child's warning names the container's total.
- `x verify` sizes each test suite's deadline from its file count and last timings (capped at 45 min); an explicit `x.verify.json` deadline still wins. It skips test files under git-ignored paths.
- `roadmap` is no longer an app step: an app's skip reason for it is a warning to delete.
- A CDN purge driver is selected by `CLOUDFLARE_ZONE_ID` / `FASTLY_SERVICE_ID`. A lone API token (often another tool's) no longer refuses boot; it logs `X_CACHE_PURGE_PARTIAL` once.
- Every `fix:` in `cli` and `mail` opens with the command to run or the line to paste.
- The Resend inbound signature check runs through `standardWebhooks`, which now reads custom header names and a millisecond window. Behaviour is unchanged.
