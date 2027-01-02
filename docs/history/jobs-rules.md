# jobs: rule text moved out of `packages/jobs/CLAUDE.md`

`As of 2026-11-10`. Plan 101 wave G cut the package file toward a 20 KB working target (the
enforced ceiling is 24,576 B, `bun run scripts/claude-md-size.ts`). Each section below is a bullet
as it stood, verbatim; the package file keeps a one-line rule marked `†`. Where the two disagree,
`packages/jobs/CLAUDE.md` wins. The older long form is [`jobs.md`](jobs.md).

## `enqueueMany`

- **`enqueueMany` is one statement per `ENQUEUE_CHUNK` (1,000)** (`job-enqueue-many.ts`;
  `SQL_ENQUEUE_MANY`: `SQL_ENQUEUE`'s conflict target and id fence, one wake per queue); skipped rows
  are answered by ONE `SQL_ENQUEUE_MANY_RESOLVE`, a row neither answers goes back through `enqueue`.
  **`JobDriver.enqueueMany` is REQUIRED** and opens with `assertEnqueueMany` (no `onConflict:
  'error'` in a batch, `X_INVARIANT`); Redis's `REDIS_ENQUEUE_MANY` shares `enqueue_one` with
  `REDIS_ENQUEUE`. `OutboxStore.stageMany`/`markPublishedMany` are OPTIONAL: absent, a loop. Every
  refusal precedes the first write; `refuseAbandoned()` before every direct chunk. `runAt` crosses
  as `numeric` then `bigint`: a fractional ms rounds, never a `22P02`.
- **`enqueueMany(requests, along)` puts one step in the write that adds the rows** (33.6, `StepAlong`;
  `SQL_ENQUEUE_MANY_RECORDED`, `REDIS_ENQUEUE_MANY_RECORDED`), under the sender's claim: gone, nothing is
  enqueued. What `jobBatch` sends by. In two writes a worker died in between, and a child that had ended and
  been deleted by the retry was sent again. Put only where EVERY request is queued under its own id, a row or
  behind a run a cancel is undoing (`RECORD_BEHIND` on Postgres): whose job another met is known from the read
  behind, so `recorded` is not called and the batch puts the step itself. On Postgres that read may find nobody,
  or a run a cancel turned round or ended meanwhile: the request goes again by itself, its two writes under
  the sender's claim as well (`SQL_ENQUEUE_HELD`, `SQL_ENQUEUE_AFTER_CANCEL_HELD`), and its step is the batch's to
  put there too. In memory the batch is one
  turn of the loop: awaited one by one, a claim that went in between left jobs without their step. An argument and
  not a method: a wrapper that forwards one argument still works, and nothing goes round it.
- **The record of a step whose send failed is left alone** (`steps-draft.ts`): the failure's own would put the
  list from before the send over the one that is there, and children whose rows are gone were sent again. The
  store was asked first, for a while: a statement whose connection was reset landed behind that look. The step
  stays `started`, its error on the job's row.
- **A child another caller holds is `held` on the list and never sent.** Sent under that id, it ran again
  where the holder's row was gone by the send. `job-batch-kill.live.test.ts` kills the worker at ten points.

## Drivers and `redisJobDriver`

- Drivers: the `JobDriver` methods plus optional `introspect`, `backfills`, `leases`; new
  capabilities go behind the interface. **`redisJobDriver`** (`@ultimat3/jobs/redis`, off the
  barrel) is one Lua script per operation: a semantic change lands in memory, pg AND the scripts.
  Its client is core's `redisClient()`, never `Bun.redis`; `ERR_REDIS_CONNECTION_CLOSED` is
  `X_DRIVER_UNAVAILABLE` at once (`typedRefusals`), never a wait.
- **Redis instants are the SERVER's, `As of 2026-11-19`.** With no `clock` injected, the driver binds
  `''` as "now" and the scripts' `NOW_OF` reads `redis.call('TIME')` — claim, heartbeat (it adds the
  visibility to the server's now), ack, nack (runAt = server now + delay, as pg's `now() + $4`),
  stats, demand, settle take. Each pod's own clock decided leases before, so two pods skewed past
  the renewal slack both held one row. An injected `clock` is still the one clock (the test seam);
  enqueue `runAt` / `expiresAt` stay the caller's, as on pg. `driver-redis-clock.live.test.ts`.
- **Redis ended rows EXPIRE, `As of 2026-11-19`**: `deadTtlMs` (default
  `JOBS_DEAD_RETENTION_MS_DEFAULT`, 90 days, pg's `jobs.deadRetentionMs`; `0` keeps forever) is the
  PEXPIRE on a failed/dead/expired row's hash, steps and fence; `failed:`/`dead:` set members past
  it are trimmed lazily, on the next burial into that set and on `stats()` — no sweeper. A debounce
  fence is one STRING key per debounced key (`{ns}:debounce:<key>`), since a HASH field cannot
  expire and the old `:debounce` hash grew one field per key forever; the old hash is still read and
  a field moves out when its row ends. `driver-redis-retention.live.test.ts`.
- **The heartbeat's window starts at the CLAIM, not at the run** (`heartbeat.ts`'s `claimedAt`,
  stamped before `driver.claim`): a job admitted an interval late renews at once; one admitted past
  its whole window throws the lease loss before `started` and never runs its body.

## Settlement is fenced

- **`ack`, `nack`, `heartbeat` and `recordProgress` are FENCED on `state = 'running'` AND the
  CLAIM** — `{ workerId, claim }`, `claimOf(claimed)`; `x_jobs.claims` is moved by the claim and
  never reset. `heartbeat` answers a boolean, read as `held === false` (never `!held`).

## The claim buries an exhausted lease

- **The claim BURIES a lease that lapsed on the final attempt** (`attempt >= max_attempts`): `dead`
  in `SQL_CLAIM` — `failed` for a name in `ClaimOptions.dropExhausted` (`retry.deadLetter: false`)
  — counted, never returned; the worker's round hears `onExhausted` and calls `announceExhausted`.

## `whenBusy: 'fail'`

- **`whenBusy: 'fail'` refuses only on EVIDENCE another run holds the key** (`LeaseStore.holders`,
  required): a run meets its own leftover slot. The refusal is `nack({ fail, countsAsAttempt:
  false })` → `failed`, outcome `refused` (`worker-key-busy.ts`), never `executeJob`.

## A deploy lets a running job finish

- **A deploy lets a running job FINISH**: SIGTERM only stops claiming. `drainSignal` aborts
  (`X_DRAINING`) at `deadlineAt − margin` (`worker-drain-cutoff.ts`), then held claims go back
  uncounted (`worker-held.ts`). Settles **`interrupted`**; `docs/history/jobs.md`, "Drain, 2026-10".

## Fleet slots

- **A fleet slot is taken INSIDE a `try`, released AWAITED, and HELD, not owned**: `false`, or a TTL
  with no renewal landing, CANCELS the run (`X_JOB_SLOT_LOST`); held per job id as a LIST.

## Leases

- **A lease is HELD, not owned** (`heartbeat.ts`): one failed renewal warns; a whole window without
  one landing is `jobs.lease.lost`, on this process's clock, asked both sides of the call.

## Abandon, never release

- **A lease for a run that never STARTED is `abandon()`ed, never `release()`d** — the rate stamp
  goes with it (`worker-admit.ts`). **A failed pass re-arms at the floor** (`worker-loop.ts`
  catch); `timers` is the test seam.

## `step.run` hydration

- **`step.run` hydrates the run's steps from ONE `store.list(runId)`**; `sleep` and `waitForEvent`
  record replays through `trace()`. **`claimName` reads a Set**; `usedNames()` keeps
  `MAX_TRACE_NAMES` (200).

## `step.waitForEvent` on a bus that is not stored

- **`step.waitForEvent` on a bus with `stored === false` is REFUSED outside development and
  test** (`steps-wait.ts` reads `bus?.stored === false && !isLocal({ fallback: 'production' })`) with `X_DRIVER_UNAVAILABLE`:
  the aging cohort parks to its 24 h timeout and resolves `undefined`, silently, nothing being
  written before the timeout. The mirror that got it right is `eventPrompt()`
  (`@ultimat3/scraping` `src/event-prompt.ts`).

## Steps still running when the body is over

- **A row goes back once the steps its body left running are recorded, or cut at their bound**
  (2026-12-25).
  `Promise.all([step.run('charge', fn), step.sleep('1h')])` rejects with the suspension while the
  charge is on the wire. Handed back at that instant, the charge's record was refused, and the next
  attempt charged again; with `once` it was dead-lettered `X_STEP_OUTCOME_UNKNOWN`, nothing having
  failed. A throw beside a running step did the same. `execute-leave.ts` waits before every settle
  that hands the row back or gives it up, never before an unwind, which has its own 5 s.
- **A park ends the body at once, and what fails beside it after that is uncounted** (2026-12-25). It was
  tried the other way for a day: a park held in the body until its neighbours had ended, so that their
  failure was the body's. That changed which step a `Promise.race` hears first (406 of 1,500 random jobs
  answered differently on a later replay, 58 before), and a sleep under a `withLock` waited for the very
  step that wanted the lock. What is left: the failure goes on the row with the park
  (`LeftBehind.unheard`) and is warned about, `jobs.step.failed-unheard`. **Known gap:** it runs again at
  the wake, 30 days on under `sleep('30d')`. Counting it needs
  to know whether a `catch` of the body's would have taken it, which a body that is over cannot say.
- **A step behind a call that is no step is refused, and named** (`jobs.step.not-started`, 2026-12-26).
  `Promise.all([step.waitForEvent('answer'), (async () => { await own(); await step.run('ask', fn) })()])`
  parks while `own()` runs, at every attempt, and `ask` never starts: 4 of 6 jobs ended without their
  answer. On 33.3.0 `ask` ran after the hand-back, its record refused: all 6 were answered, with 9 asks.
  Not repaired but said, once per job and step. A repair would keep the step's name on the run without a
  claim, wake one parked row by its id on every driver, a method `JobDriver` lacks, and hold the next
  park back until that step began: the held park above, which changed what races answer. The call in a step
  of its own is waited for as it is.
- **A step a drain cut makes the run due now** (`interrupted`): nothing of it failed, and beside
  `sleep('30d')` a deploy put it off for as long.
- **A step cut at the bound makes the run due now too, once for each sleep or wait** (2026-12-26). It is
  uncounted, so due at every cut, a step that never ends in time ran again each lease for 30 days: only an
  attempt that BEGAN one of its parks does it (`StepSuspension.begun`), and the next one finds that on the
  record. Not for a `once` step: it would not run, only fail before the sleep it races has answered.
- **The bound is the job's `timeout`, counted from the attempt's start; with none, one lease**
  (`visibleAt - updatedAt`, both the claim statement's). Never none at all: a step that ends only on
  its signal would hold the slot for good. Past the bound the signal aborts BEFORE the nack.
- **A body that failed waits one lease at most, whatever its `timeout`**: its retry, its dead letter and
  its slot wait for this. The price: a step longer than that beside a failure is cut and run again.
- **Its failure is what goes back, before a drain takes the row.** The hand-back is uncounted and
  carries no error: a job of one attempt tried a wrong password once per deploy. The cut-off tells the
  run until when it has (`JobDrainedError.verdictBy`, half way to the hand-back), so that a step told to
  stop still has its chance to be recorded. An instant and no length: counted afresh by each wait, a last
  progress write of 800 ms and 500 ms for the steps came after a hand-back at 1 s. A process that is
  KILLED in the wait leaves no verdict; the row ends as a lapsed lease.
- **Nothing starts once the body failed** (`bodyFailed`, read off the attempt's scope at that instant).
  Asked only when the wait begins, a branch still started its charge during the last progress write.
- **What is held around steps goes back when they have ended** (`holdingForSteps`): a `limiter`'s place,
  `withLimiter`'s, a `withLock`. Released as the body threw, three calls were out under
  `concurrency: 1`. The attempt's end releases it whatever the step does, a completed one's too: its own
  signal never aborts, and a hung step kept the lock for the life of the process (`JobScope.over`).
  Given back, it covers nothing: a branch that waited for something of its own between two steps, under a
  body that caught the failure, started its next one beside the new holder. It is refused (`Holder.over`).
  After a function that ANSWERED too (2026-12-26): a race's loser began its next step beside the next
  holder, on 33.3.0 as well. Not for the job's own `limiter`, held around the body and not in it: a step a
  completed body left behind still runs, limiter or not.
  Kept for a hung step, it goes back with the step around the call too, when that is given up on: the
  attempt may go on for hours after it. Closed (`close`) before it is given back under a call that still runs, too: a `withLimiter` given up on with
  the `stepTimeout` around it, a `withLock` whose lease was lost. And a branch under it neither sleeps nor
  waits (`uncovered`): its park woke the run for a branch nobody awaits.
- **The wait is over once nothing could be recorded** (`StepWrites.recordable`): a cancel, a lost
  lease, a lost slot. The store knows up to a heartbeat before the signal: its first
  `X_JOB_LEASE_LOST` closes the attempt, or a body that catches it ran every step that was left.
- **No step starts under an attempt that no longer owns the run**, whatever the job, nor past the
  drain's cut-off: the row goes back within a second, and the next worker ran the same step beside
  it. One on the wire then is still recorded, and a sleep or a wait still parks.
- **A `once` step cut while `started` is on the wire is taken back**, past the attempt's own end and
  fenced by the claim (`takeBack`); `leave` does not close under it. The function is called in the same
  promise job as the question whether it may be (`begin`): a stop that landed a job or two later began it
  all the same.
  A `started` whose answer was lost is written again like a completed step's, then taken back: the function
  had not been called, and the next replay said `X_STEP_OUTCOME_UNKNOWN`. One that gets no answer at all is
  waited for 500 ms once the attempt closes, and taken back before the row goes (`recording`, `enough`). It
  may still come after that, so the store decides: under one claim a `started` with fewer `attempts` than
  what is stored is refused (`comesLate`), taken back or ended a step having one more. In the statement, on
  the row it locks, and in no new column. `jobDriverConformance` holds a driver of an app's own to it, as a
  warning until the next major; without it such a step can still end as `X_STEP_OUTCOME_UNKNOWN`.
- **Known gap: a cancel or a lost lease while a `compensate` step is on the wire.** Its record is
  refused, so nothing says an undo is owed, and the row ends `cancelled` with the charge standing.

- **The run wakes at the earliest instant any of its steps parked for**, and a wait on a waking bus is
  asked once more after the attempt has waited, and again once the row IS parked (`LeftBehind.parked`): a
  publish wakes only the runs it finds `suspended`, so one that landed beside the nack waited out the
  15 min backstop. There the run wakes itself, with the statement a commit does (`EventLookup.wake`).
  One more `find` per park on a waking bus. Its poll and its wake are the run's from the moment the wait is
  stored (`parking`): thrown only after that second `find`, a stalled one took both along, and the run slept
  as long as the sleep beside it. Several waits are asked at once (`anyYes`): one lookup that
  does not answer hid the event of the next.

## The order a replay answers in

- **Steps on the record are answered in the order they completed, one at a time** (`steps-order.ts`,
  2026-12-25). On a replay each kind of step took a number of microtasks of its own, so a
  `Promise.race([waitForEvent, sleep('3d')])` whose sleep came due later could answer differently: an
  order was shipped, then cancelled. Live answers follow the same order, or the first replay would differ
  from the attempt that wrote it: a record on its way to the store holds back the ones after it.
- **Between two answers the promise jobs run out, and never a turn of the loop** (`promisesRun`,
  `process.nextTick`). With `setImmediate` there, a refused lock, a timeout or a failed `fetch` got in
  between a winner on the record and its turn.
- **Whatever ends a body comes after every step completed before it** (`StepOrder.settled`): a step that
  fails, a park, and a `withLimiter` or `withLock` that refuses outside a step (`askingAround`; a park out of either
  goes as a park). A loser
  that failed at once on the replay, a `once` one above all, killed jobs that had passed the race: 6 of
  6 on Postgres and Redis, all done on 33.3.0. Those ends leave in the order they came. They wait 500 ms at
  most for a record on its way: past it the attempt's own bounds count, not a `timeout` spent waiting.
  A FAILURE waits on while an answer that has landed is held back by such a record: that answer wins on
  the next replay whatever the body hears now, so heard first, the failure cost an attempt, or a body
  that caught it went the other way. The steps beside it get what is left
  of the lease it has waited in, not a second one (`heldMs`). A park does not wait on, nothing acts on one,
  but it leaves behind a failure that came before it.
- **A record stands once the store takes it under the claim, and until that claim is gone a write without an
  answer may land** (2026-12-26, #2040). One rule for what an attempt may still say and do:
  - **Only a fenced write confirms** (`record`, `steps-write.ts`). The same record is written again, three times
    at most: under one claim twice is once, and it is refused where the run is somebody else's. For a day it
    was read back, without a fence: the next worker's `started` read as this one's, and both charged. A read
    says one thing, that a record is missing.
  - **No answer passes a record before it that may land** (`over`, `steps-order.ts`): not after a lease, nor on a
    drain, whose signal aborts well before the row goes back. The write landed, was first on the next replay,
    and the race flipped. After a lease the store is asked again (`inTime`). Known to be missing then, the
    later ones go on without it (`gone`): a failed attempt would run that step again. With a write still on the
    wire, or no such answer, they are refused (`unsure`), and the next attempt goes by the record.
  - Nobody waiting, a write takes as long as it takes: a body that awaits that step itself waits on, as on
    33.3.0. A verdict (`judged`) is still passed over after one lease.
- **A stored event has its place from the moment the body asks for it** (`judged`, 2026-12-26). It is parsed
  on every replay, and an async `schema` took longer than the promise jobs between two answers: a sleep
  recorded after it won. Meanwhile it counts as a record on its way, so a verdict that never comes holds the
  others for one lease, and one that refuses lets them go at once.
- **Known gap: a race won by a failure the body catches.** That step runs again on every replay, so a
  slower one on the record is answered first. 33.3.0 does the same. Replaying the failure needs what was
  thrown and that the body went on after it on the record, and a caught step would no longer be tried again.
- **`completedAt` is strictly increasing within a run** (`stamp`): `max(now, latest + 1)`. Two steps end in
  one millisecond, and the next worker's clock may be behind. No column was added: rows of an earlier
  release sort by the same instant, ties by `startedAt`, then by name.
- **`startedAt` is later than that of every step that was over** (`starts`, 33.6): `max(now, latest + 1)`, over
  the completed and the failed. `--from-step` and an undone run's retry drop what started later; told by the
  bare clock, a step of the same millisecond, or one run by a worker whose clock is behind, kept a result made
  from the one dropped. A batch retried from its send answered with its old tally. Two that run side by side
  may share one, and stay. Not a `waitForEvent`: its start is the bus's, and the search counts from it.
- **Nothing waits for a step the body has not asked for**: it may never ask. One passed over and asked for
  later is still given before the ones after it. What that leaves: a race against work that is no step,
  and a caught failure, which is no `completed` record. Holding answers back for 60 turns won 5 of 147.
- **Between two releases the order differs.** A run whose attempts alternate between workers with and
  without this can flip; a run that only moves forward to it flips less than it did before.

## Staged row ids

- **A staged row's id IS its job's id, and its `runId` is allocated at stage** (`x_outbox.run_id`):
  a staged enqueue answers real ids. `SQL_ENQUEUE` inserts nothing under an id that names a row —
  a repeated publish is `deduped`, live or finished (`outbox-run-id.test.ts`).

## Relay batches

- **The relay publishes a batch in two statements** (`publishBatch`): `driver.enqueueMany`, then
  `markPublishedMany` if the store has it; any failure drops that batch to the order-keeping row loop.
  `RELAY_BATCH_SIZE` (500) is measured in its doc comment.

## Relay drain

- **The relay drains in two phases**; `relay.stop()` JOINS the pass in flight, under a `DrainBudget`
  a later shutdown binds LATE (the worker's shape); its timer is `unref`ed.

## Backfill ledger vs registry

- **The ledger says what RAN, the registry what EXISTS, `backfill-pending.ts` is the diff.**
  `environments` is checked in `backfillPass()` and `gateBackfill()`; `requires` in `gateBackfill()`
  only; `count` after the last batch (`X_BACKFILL_STALLED`). `inspectBackfills()` is the ONE projection.

## `importRows()`

- **`importRows()`**: one step per PAGE, checkpointed at the BYTE OFFSET, no carry between steps;
  `pageBytes` > `maxRecordBytes` is refused at declaration. `handle` is AT LEAST ONCE per page. The
  error report never carries the refused value. NO cross-tenant escape.

## `webhookReceiver()`

- **`webhookReceiver()`**: a plain `Route` read under `maxBytes` (core's `readWithinLimit`, never
  `bodyBytes()`); `verify` runs before any parse and answers `{ eventId, payload }` from verified
  data; the id is bounded (`WEBHOOK_EVENT_ID_PATTERN`, 422); the enqueue is `outbox: false` before
  the ack (503 otherwise); the payload is stored `.sensitive()`, never re-verified.
  `webhookReceiverRoutes()` is what the boots mount.

## `webhook()`

- **`webhook()`**: ONE event to ONE endpoint, no steps; each attempt but a CANCELLED one recorded
  before the throw; `ledger.isDisabled` gates the socket. **The wire format is core's.** An org
  tenant reads `orgId` OFF THE INPUT; none, or not the run's org: TERMINAL `X_JOB_TENANT_MISMATCH`.

## Files rows merged: `backfill-*.ts`

| File | Owns |
|---|---|
| `backfill-pass.ts` | one pass: the batched iteration, its cursor checkpoints and its ledger row |
| `backfill-scope.ts` | which sweeps run across tenants (`tenant: 'none'` only) |
| `backfill-ledger.ts` | `x_backfills` — the contract, `BACKFILL_STATUSES`, the checksum, the verdict, the memory ledger |
| `backfill-registry.ts` | what was DECLARED: the `origin` stamp, `isBackfill`, `registeredBackfills` |
| `backfill-gate.ts` | may this sweep run here and now — environment, `requires`, already-applied |
| `backfill-pending.ts` | declared minus completed, per environment: the alarm `--pending` reads |
| `backfill-rate.ts` | the `rate` throttle: batches/sec as an interval, and the cancellable wait |
| `backfill-inspect.ts` | the ledger projected for `x db backfill`, `x jobs`, `/_x` and MCP |
| `backfill-errors.ts` | the eight `X_BACKFILL_*` classes; the codes stay declared in `error-codes.ts` |
| `backfill-definition.ts` / `-source.ts` / `-reader.ts` | the declaration types; exactly one of `source`/`pages`, the `<name>:<scope>` ledger key; reading either |

## Files rows merged: `driver-pg-*-sql.ts`

| File | Owns |
|---|---|
| `driver-pg-jobs-sql.ts` | every statement returning a whole `x_jobs` row, `JOB_ROW_COLUMNS`; via `driver-pg-sql.ts` |
| `driver-pg-operator-sql.ts` / `driver-pg-settle-sql.ts` | their statements; `SQL_ACK` / `SQL_NACK` (no counter since 31.13.0) and `SQL_COUNTER_FLUSH`, the batch `counter-batch.ts` writes |
| `driver-pg-outbox-sql.ts` | the `x_outbox` statements |
| `driver-pg-demand-sql.ts` | `QUEUE_DEMAND_ROWS` and `SQL_QUEUE_DEMAND`; the scaler fixture's `SQL_SCALER_DEMAND` reads the same predicate |

## Files rows merged: `onSettled` (2026-11-19)

| File | Owns |
|---|---|
| `settled-types.ts` / `driver-settle.ts` / `settle-redrive.ts` / `scheduler-upkeep.ts` | what `onSettled` is handed; the settle fence and the `onSettled` debt contract; the leader's re-drive of lost debts; the leader's cadence (counter fold, re-drive) |
| `driver-memory-settle.ts` / `driver-pg-settle-debt.ts` / `driver-redis-settle.ts` | the `onSettled` debt per driver: a map, `x_jobs.settle_owed`, the `owed` ZSET — held equal by `@ultimat3/testing`'s `SETTLE_DEBT_CHECKS` |
