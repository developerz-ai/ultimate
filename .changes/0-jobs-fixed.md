### Fixed

- `@ultimat3/jobs`: a `compensates: true` run is undone however it ends: a `timeout` between steps, a `stepTimeout`, a last try that fails before it is back at a completed step, a cancel, a crash during the undo. It could be dead-lettered as compensated with the charge standing.
- `@ultimat3/jobs`: a compensator runs as the job's tenant and on a live signal.
- `@ultimat3/jobs`: a completed step whose write lost its answer is not run again, and a run that lost its lease no longer gives back the slot of the claim that replaced it.
- `@ultimat3/jobs`: `expiresAt` never buries a run that already started, and a job its `limiter` refused past `expiresAt` expires instead of running late.
- `@ultimat3/jobs`: a debounce that lands on a waiting retry starts a new run instead of replaying the old input's steps. With `compensates: true` it waits until that run has finished or been undone.
- `@ultimat3/jobs`: a `limiter()` start that lost a race for a slot retries, put off one second at most, never the whole window.
- `@ultimat3/jobs`: `timeout` and `stepTimeout` end a run whose `withLimiter` call ignores its signal: the job settles, retries and gives the slot back.
- `@ultimat3/jobs`: the `fix:` lines of a refused `limiter()` name, `hmacSignature`, `X_OUTBOX_NO_TX` and `X_WEBHOOK_EVENT_UNKNOWN` run as pasted.
- `@ultimat3/time`: a scheduled run in the hour a spring clock change skips is found from any moment of that day, and never replaces a run that exists.
- `@ultimat3/notify`: `if`, `unless` and the preference gate are decided once per entry, inside the step that sends: a channel skipped now no longer fires when a later channel's `wait` ends.
- `@ultimat3/notify`: a digest retry after an opt-out no longer loses another recipient's digest, and a late first event no longer drops the events that joined its window.
- `@ultimat3/jobs`: an enqueue sent after a cancel runs once the cancelled run has been undone, and a cancel that lands as its row is claimed is no longer ignored.
- `@ultimat3/jobs`: a limiter whose store fails no longer spends an attempt or the expiry of a job that never ran.
- `@ultimat3/jobs`: `x jobs retry` answers `X_JOB_DUPLICATE` when an enqueue takes the key first.
- `@ultimat3/testing`: `simulateJobs` and `crashProof` move the pause before an unanswered step write by their own clock.
- `@ultimat3/jobs`: a job whose `timeout` passes while its `limiter` is still being asked has not started: no attempt is spent, `expiresAt` stands, and a slot that comes late starts nothing.
- `@ultimat3/jobs`: a `limiter()` whose store stays down is asked less and less often, from 1 second up to 60, and each wait is logged. It was asked every second for ever.
- `@ultimat3/jobs`: the Redis driver hands out lapsed leases by `runAt`, as Postgres and memory do.
