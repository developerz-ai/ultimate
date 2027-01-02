# Jobs and workflows

Durable background work, optionally multi-step. Postgres queue by default. `idempotencyKey` is required by the type. Drivers swap without touching job code.

`As of 2026-08`. Stable API — semver from here ([Upgrading](Upgrading)).

Two factories return a `job` rather than a ninth primitive, so everything on this page applies to both: `backfill()` ([Migrations and backfills](Migrations-And-Backfills)) and `scrape()` ([Scraping](Scraping)).

## The canonical shape

```ts
// job
import { job } from '@ultimat3/jobs';
import { t } from '@ultimat3/action';
import { type AnyMailDefinition } from '@ultimat3/mail';

declare const welcomeEmail: AnyMailDefinition;
declare const nudgeEmail: AnyMailDefinition;

declare module '@ultimat3/core' {
  interface CtxServices {
    readonly orgs: {
      provision(id: string): Promise<{ id: string; name: string }>;
      byId(id: string): Promise<{ id: string; name: string }>;
    };
    readonly mail: { send(mail: unknown, to: unknown): Promise<void> };
  }
}

export const onboardOrg = job({
  input: t.object({ orgId: t.uuid }),
  tenant: ({ orgId }) => orgId,               // the org this run acts as
  idempotencyKey: ({ orgId }) => `onboard:${orgId}`,   // REQUIRED by the type
  retry: { attempts: 5, backoff: 'exponential' },
  async run({ input, step, ctx }) {
    const org = await step.run('provision', () => ctx.orgs.provision(input.orgId));
    await step.run('welcome-email', () => ctx.mail.send(welcomeEmail, org));
    await step.sleep('3d');
    await step.run('nudge', () => ctx.mail.send(nudgeEmail, org));
  },
});
```

## The fluent surface

Every projection is a method on the job — `onboardOrg.enqueue({ orgId })`, never `enqueueJob(onboardOrg, input)` — and every declared field is lifted onto it. A job has no `.def`.

| Member | Is | Rule |
|---|---|---|
| `onboardOrg.enqueue(input, options?)` | the enqueue | resolves the ambient jobs facade, so it **joins the caller's transaction** when the app installed the outbox. One call site works in a request handler, a job, a script and a test. Answers `{ id, runId, deduped }` — the job's own ids, allocated when the row is staged, so an action can name the run it started without leaving the transaction. `options.runId` names the run of a job this call creates instead: a lowercase uuid, or the enqueue is refused with `X_ID_INVALID` before anything is staged or queued. Name an id once: a run's completed steps are kept under it, and a later job given the same id replays them. An edit that takes a started run's place, and an enqueue after a cancel, run under an id of their own whatever they name ([Debounce and expiry](#debounce-and-expiry)) |
| `onboardOrg.enqueueMany(inputs, options?)` | many of one job, in bulk | the same facade and the same transaction, ONE round trip per 1,000 inputs on every driver — one statement on Postgres (or on the outbox, staged), one Lua script on Redis — where a loop of `enqueue` is one per input (1,000 rows: 18 ms against 1.1 s, Postgres, 2026-11-02) — and the loop is `X_N_PLUS_ONE_WRITE` in `x dev` and the `statements` fixture, whose `fix:` names this call. Answers one `{ id, runId, deduped }` per input, in input order; two inputs sharing a key are one job, the second `deduped`. One `options` for the batch, without `runId`. Every refusal comes before the first write: past `MAX_ENQUEUE_BATCH` (10,000) is `X_JOB_ENQUEUE_BATCH_TOO_LARGE` (page the source with `backfill()`), an empty key in any input refuses the call. Staged in a transaction it commits or vanishes whole; outside one it is atomic per 1,000, so wrap it in `withTransaction` for all-or-nothing |
| `.as(actor, input, options?)` | the same enqueue, on someone's behalf | fills `tenantId` from the actor's org, so per-tenant concurrency and rate limits apply. `null` — or an actor with no org — leaves `tenantId` unset: the limiter's own shared bucket, not a fake org id on the row. It **queues; it never runs inline** |
| the declared tenant is checked at enqueue | `enqueue`, `.as` and `enqueueMany` | a payload whose `tenant(input)` names org A, enqueued with `tenantId` B, by `.as(actorOfB, …)`, or under an ambient actor of org B, is `X_JOB_TENANT_MISMATCH` before anything is queued. A row already queued that way is refused at its run, terminally, before the body. An actor with no org, and `tenant: 'none'`, are never compared. The ambient check's one escape is `crossTenant('<why>', fn)` by an actor holding `tenancy:cross`; an explicit `tenantId` or `.as()` is never admitted |
| `.run(args)` | the handler itself | the worker calls it. App code does not — see below |
| `.parse(raw)` | the payload check | a raw queue payload against the declared `input` |
| `.idempotencyKeyFor(input)` | the dedupe key | whatever the declared `idempotencyKey` returned. An empty string throws `X_INVARIANT` at the call — an empty key makes every enqueue look like a duplicate of every other |
| `.concurrencyKeyFor(input)` | the concurrency key | `concurrency.key(input)` for a keyed cap, `undefined` otherwise. An empty or non-string key, or one over 200 characters, throws `X_JOB_DECLARATION_INVALID` — the enqueue asks it first, so the refusal reaches the caller |
| `.describe()` | the manifest row | `name`, `input` (JSON Schema), `queue`, `retry: { attempts, backoff }`, `steps`, `idempotent`, `concurrency: { limit, keyed, whenBusy } \| null`, `onSettled`, `limiter: { name, rate, concurrency } \| null`. Never a key: both keys are computed from an input, so they are app data |
| `.kind` `.name` `.queue` `.retry` `.concurrency` `.whenBusy` `.timeoutMs` `.stepTimeoutMs` `.eventPollMs` `.input` | the declaration, lifted | readable, and already **resolved**: `kind` is `'job'`, `queue` is `'default'` when undeclared, `retry` carries the framework defaults merged underneath, `concurrency` is the cap as a number whichever way it was declared (`whenBusy` is set exactly when it is per key), and `timeout` / `stepTimeout` / `eventPoll` are normalized to ms. `stepTimeout` is a ceiling on **one** `step.run`, distinct from `timeout`'s ceiling on the whole job; `eventPoll` is how often `step.waitForEvent` looks. Both were implemented and unreachable until 2.0.0 — a non-positive value is refused at declaration, because `<= 0` reads as "no ceiling" |

**One enqueue implementation.** `<job>.enqueue`, `<job>.as` and a [task](Scheduled-Tasks)'s own `enqueue()` all resolve the same ambient facade; the only other calls into a driver's `enqueue` are the outbox relay and the scheduler's occurrence dispatch. So "does this join the transaction?" has one answer for every enqueue an app writes, and there is no second path to forget about.

`run` is on the handle and is still not yours to call. The worker's `executeJob` is the one execution path, and it owns the attempt counter, the step store, the timeout and the lease — none of which a direct call carries. That is also why `.as()` queues: on an [action](Actions) `.as()` *runs* the mutation as that actor, on a job it *enqueues* as that actor. Same word, and the difference is the primitive's execution surface, not an inconsistency.

`describe().steps` is **empty by design**. Step names are chosen inside `run()` at execution time, so they are not statically knowable — the steps a run actually recorded come from the run itself, via `x jobs show <id> --json`. `x.manifest.json`, the `/_x` jobs panel and the MCP dev server read one list, and that list is a map over each handle's own `describe()` — so the list and a single job can never disagree. `name` is the export name, stamped by `defineApi({ jobs: [postJobs] })` — the same call that names actions and queries. A module nobody hands over keeps `job()`'s positional `anonymous-job-<n>`, on the queue row and in `x.manifest.json`. A definition carrying its own `name:` keeps it: the name is a durable queue key, so queued and dead-lettered rows survive a renamed export.

**A script that enqueues imports the app's API index first.** A script that imports one job and not `apps/web/api/index.ts` queues it as `anonymous-job-<n>`. The row is stored, and a worker finds no job by that name, parks the row for 30 s and claims it again, for good. `As of 2026-12` the enqueue logs `X_JOB_UNREGISTERED` at `warn`, once per job, with the file that declares the job and the line to add: `import '../apps/web/api/index';` in a file under `scripts/`.

| Enqueue | Warns |
|---|---|
| `enqueue`, `enqueueMany`, `.as()`, a delayed `runAt`, staged in a transaction or not | yes, once per job |
| a [task](Scheduled-Tasks)'s own `enqueue()`, and its scheduled fire | yes, once per job |
| any of them on `memoryJobDriver()`, a unit test's queue | no: the worker is this process, so the job runs. A driver says so with `stored: false` |

## Transactional outbox by default

`<job>.enqueue` inside an [action](Actions) writes the job row in the **same transaction** as the business write — the handle resolves the ambient jobs facade, the one `ctx.jobs` names. Commit *is* the enqueue.

```ts
async handle({ input, ctx }) {
  const post = await ctx.posts.publish(input.postId);              // INSERT/UPDATE
  if (input.notify) await notifySubscribers.enqueue({ postId: post.id, orgId: post.orgId });  // same tx
  return post;
}
```

| Bug class removed | How it happens without an outbox |
|---|---|
| **Ghost job** | enqueue succeeded, transaction rolled back → worker processes a post that does not exist |
| **Lost job** | transaction committed, broker `publish` failed → the email is never sent and nothing logs an error |
| **Double side effect** | retry of the whole handler re-enqueues → two welcome emails |
| **Ordering inversion** | worker reads the row before the writer's commit is visible → "record not found", then a retry storm |

Rolled back → the job never existed. Committed → durably queued. No window in between, no compensating-action code for an agent to forget.

**The relay publishes a claimed batch in two statements** — `driver.enqueueMany`, then `store.markPublishedMany`, where the row loop spends two per row: 8,564–9,505 rows/s at the default `batchSize` of 500, against 4,259–5,052 at the 100 it was (10,000 staged rows, three runs each, Postgres, 2026-11-03, a shared box). 500 because a pass is three statements whatever its size: its longest statement was 45 ms, and a dead relay strands 500 rows for its 30 s lease instead of 100. A batch that fails anywhere falls back to the row loop for that batch, which publishes in order up to the failing row and releases the rest: the order guarantee and the poison row named in `jobs.outbox.publish-failed` are unchanged. `JobDriver.enqueueMany` is required of every driver — Postgres, Redis and memory each answer a batch in one round trip; `OutboxStore.markPublishedMany` is optional, and a store without it keeps the row loop. A batch republished after a crash before its mark adds no row — every row is published under the id it was staged with.

External brokers are not exempted: the outbox table stays the transactional record and a relay moves committed rows onto the broker. At-least-once delivery is preserved; the atomicity is not negotiable.

## Durable steps

| API | Semantics |
|---|---|
| `step.run(name, fn)` | executes `fn` once ever. Result persisted under `(runId, name)`. On replay, returns the stored result without calling `fn`. **It answers what it stored, on the first run too**, and its type says so (`StepOutput<T>`, the JSON form): a `Date` is a string, so a body writes `new Date(value)` at the read; a miss stored from `undefined` is `null`, so compare `=== null`; a `bigint` or a cycle is `X_STEP_OUTPUT_UNSERIALIZABLE`, terminal. Return a cursor or a small plain view, not a page of rows: past a declared `job({ stepOutputMax })` bytes of JSON — undeclared, past 256 KiB (`STEP_OUTPUT_MAX_BYTES`): a 300 KiB output fails the job — it is `X_STEP_OUTPUT_TOO_LARGE`, terminal, nothing stored (since 32.0.0) — every attempt loads every output of its run, so persist the payload and return its key, as `exportRows()` and `backfill()` do. `fn` receives an `AbortSignal` — this step's ceiling and the run's cancellation, whichever fires first |
| `step.run(name, fn, { compensate })` | `compensate(output, { signal })` undoes the step once the run will not finish: failed **for good**, or cancelled — never on a retry, a drain or a suspension. Needs `job({ compensates: true })`, else `X_JOB_DECLARATION_INVALID`. See [Compensation](#compensation) |
| `step.run(name, fn, { once: true })` | at most once, ever: `started` is persisted **before** `fn`; a replay finding it (or `failed`) without `completed` stops with terminal `X_STEP_OUTCOME_UNKNOWN` and never calls `fn`. `x jobs resolve-step <id> <step> --ran --output '<json>'` or `--not-ran`, then `x jobs retry <id>` |
| `step.sleep(duration)` | persists a wake time, releases the worker, and the job resumes in a fresh process. No held connection, no timer in memory. `'3d'` is safe |
| `step.waitForEvent(name, event, { schema, match, timeout })` | suspends until a matching event arrives (webhook, another action, a user click) or the timeout fires. Returns the payload parsed by the required `schema`, or `undefined` on a timeout. A payload the schema refuses is `X_JOB_EVENT_INVALID`, terminal, on a hit or a replay. `publishEvent` inside a transaction commits and rolls back with it. **An event committed after the wait began is that wait's, whatever its stamp**: the wait records the database snapshot it began under and also matches every event that snapshot could not see. "After the wait began" is read off the event bus's own clock — the database's, on the stored bus — so a worker whose clock runs ahead still sees an event published a moment later. **On the Postgres bus the publish wakes its waiters in the same statement** (as booted over the app's own queue): the run resumes on the worker's next pass, and the backstop poll is 15 min (96 replays per 24 h wait, was 2,880). Any other bus polls every 30 s. **The wait needs a stored bus outside development and test:** on a bus answering `stored: false` (the in-memory `memoryEventBus()`, whose events live in ONE process's heap) a `step.waitForEvent` is `X_DRIVER_UNAVAILABLE` when `isLocal()` is false, because one process's heap cannot hold an event another process must deliver, so parking would sit to the 24 h timeout and resolve `undefined`, silent because nothing is written before the timeout. Under `isLocal()`, and on any `stored: true` bus, it parks and resolves exactly as before. Install `eventBus: postgresEventBus({ executor })` in `apps/<app>/runtime.ts`, or pass `events: postgresEventBus({ executor })` to `executeJob()`. A declared `eventPoll` wins either way |

**The step is the retry unit, not the job.** A failure in `nudge` re-enters `run`, replays `provision` and `welcome-email` from storage in microseconds, and retries only `nudge`. That is why an onboarding flow can retry on day 3 without re-provisioning or re-emailing.

| Step rule | Enforcement |
|---|---|
| Names unique within one `run` | `X_STEP_DUPLICATE` at `x verify` |
| Names stable across deploys | renaming a step invalidates its stored result — it re-runs |
| Step results must be serializable | persisted through the driver's `steps` store (`StepStore.put`) |
| Step results are small | ≤ `stepOutputMax` bytes of JSON (default 256 KiB), else `X_STEP_OUTPUT_TOO_LARGE` before anything is stored |
| No step inside a loop with a computed name | non-deterministic names break replay; enumerate them |
| Non-idempotent external call inside a step | wrap with the provider's idempotency header, keyed off `${jobId}:${stepName}` — or, with no key to send, `{ once: true }` |
| `unwinding` and `compensate:*` are the framework's | `X_JOB_DECLARATION_INVALID` on `run`, `sleep` and `waitForEvent`, for every job |

### Steps side by side

```ts
import { job, t } from '@ultimat3/jobs';

type Order = { readonly orgId: string; readonly orderId: string };
/** Sends the key to the provider, so a charge whose record was lost is not made again. */
declare function charge(order: Order, idempotencyKey: string): Promise<{ id: string }>;

export const chargeAndCool = job({
  input: t.object({ orgId: t.uuid, orderId: t.uuid }),
  tenant: ({ orgId }) => orgId,
  idempotencyKey: ({ orderId }) => `charge-and-cool:${orderId}`,
  retry: { attempts: 3 },
  timeout: '15m',
  run: async ({ input, step, jobId }) => {
    await Promise.all([
      step.run('charge', () => charge(input, `${jobId}:charge`)),
      step.sleep('cooling-off', '1h'),
    ]);
  },
});
```

A sleep or a wait ends the run for now. The job goes back once the steps running beside it are recorded, or their time is over (`As of 2026-12-25`; before, the charge above ran twice, and with `once` the job was dead-lettered). Put a step that may fail on a line of its own, **before** the sleep: beside one, its failure comes when the body is over. It is not counted, `x jobs show <id> --json` prints it, and the step runs again when the run wakes, which is 30 days later under `step.sleep('30d')`. When one step fails beside another, the attempt waits for that other one, then goes back.

| Question | Answer |
|---|---|
| How long the job waits for them, after a sleep or a wait | what is left of the job's `timeout`. With none declared, one lease: 30 s. The lease is renewed meanwhile, so no other worker takes the run |
| How long, after a failure | one lease, or what is left of `timeout` if that is less. Its retry and its dead letter wait for this |
| A step that takes longer | its signal aborts and the job goes back. Beside a sleep or a wait the step runs again at once, uncounted. Cut again beside the same one, it waits until the run wakes: under `step.sleep('30d')` that is in 30 days. After a failure the job goes back with that failure, counted, and the step runs again at the retry. A `once` step does not run again: it stops there when the run wakes, with `X_STEP_OUTCOME_UNKNOWN`. `jobs.step.abandoned` (`warn`) names it: declare a `timeout` past the slowest **branch**, since steps one after another share it |
| A branch with more steps | goes on to its next one beside a sleep. Once the body has failed no step starts (`X_ABORTED`) |
| A call of your own before a step, such as a `fetch` that is in no step | put that call in a `step.run` too. The job knows only of steps: beside a sleep or a wait it goes back at once, and the step behind the call is refused (`X_ABORTED`), on every attempt until the sleep or the wait is over. If that step asks the question a `step.waitForEvent` beside it waits for, the question is never sent and the wait times out. `jobs.step.not-started` (`warn`, once per job and step, for the first 100 names of a job in one process) names the step (`As of 2026-12-26`) |
| Several sleeps or waits | the run wakes at the earliest, and the body gets what it was woken for then: `Promise.race([step.waitForEvent('paid', …), step.sleep('3d')])` goes on when the event comes, or the wait's `timeout` (`As of 2026-12-27`; before, it often did only when the sleep was over). That can take one attempt more, which is not counted |
| A `Promise.race` of a `step.run` and a sleep | the step wins if it ends first, but the body hears of it when the sleep is over: its end is recorded and does not wake the run. To give a step a limit, declare `stepTimeout` on the job |
| A [`limiter`](#concurrency-rate-limits-queues-retry) or a [`withLock`](#a-lock--withlock) around them | when one of them fails or sleeps, held until the others have ended, or until the attempt has, or the step around the call. A branch that goes on after that comes to no further step, sleep or wait under it (`X_ABORTED`): inside the call write `const branches = [a(), b()]; await Promise.allSettled(branches); return await Promise.all(branches)`, so that it ends with its last branch. A bare `allSettled` swallows a sleep, and the job completes without it. The same holds for a call still running when its slot went back with the `timeout` or `stepTimeout` around it, or when its lock's lease was lost. Given back as soon as the function answers: a `Promise.race` gives it back with the step of its loser still running, and that branch starts no further one either. The steps after the call are not affected |
| A `Promise.race` over them | answers on every replay what it answered first, except: against work that is no step (a timer, a `fetch`: put it in a step); where the body catches a step's failure, since that step runs again on every replay and may succeed there (catch it inside the step's function and return it as a value: then it is on the record); and for a stored event whose `schema` refuses it on the replay, or takes longer than one lease (30 s) to answer, since the next answer on the record wins then. Keep the `schema` of a wait that races free of calls that can stall or change their mind. A run that was started on 33.3.0 can still answer differently after the upgrade, as it could before: 33.3.0 did not go by the order on the record, and from the upgrade on every replay does |
| `x jobs cancel` | ends the wait at the next heartbeat (every 10 s by default), or sooner if the store refuses a step's record, and aborts the step's signal |
| A step whose record the store does not answer | the steps that complete after it are answered after it, so they wait for it, and so does a failure beside it. One the store refuses is written again after 100 ms, one it does not answer after a lease (30 s), three times at most, and the later ones never go before one that may still arrive, on a deploy neither. If the store refused it each time and shows that it is not there, they go on without it; if nobody can say whether it is stored, the attempt fails with `X_DRIVER_UNAVAILABLE` or the store's own error, and the next one goes by what is on the record. A body that awaits that step itself waits on. Only the job's `timeout` or a lost lease ends that: declare a `timeout` |
| A deploy | the wait goes on inside the worker's [drain budget](Deployment#graceful-drain-on-sigterm). A step that ends in it is recorded; one still running at its end runs again on the next worker at once, whatever sleep it was beside. The attempt is not counted, unless the body had failed: that failure is what goes back |
| A compensated run that failed for good | waits 5 s, then undoes what completed: see below |

## Compensation

Charge, reserve, ship: the third fails for good, the first two are undone. `try { … } catch { refund }` is wrong — it refunds on attempt 1 of a retryable failure, before the retry that ships.

```ts
import { job, t } from '@ultimat3/jobs';

type Order = { readonly orgId: string; readonly orderId: string };
declare function charge(order: Order): Promise<{ id: string }>;
declare function refund(chargeId: string): Promise<void>;
declare function reserve(order: Order): Promise<{ id: string }>;
declare function release(reservationId: string): Promise<void>;
declare function ship(order: Order): Promise<void>;

export const checkout = job({
  input: t.object({ orgId: t.uuid, orderId: t.uuid }),
  tenant: ({ orgId }) => orgId,
  idempotencyKey: ({ orderId }) => `checkout:${orderId}`,
  compensates: true,
  retry: { attempts: 3 },
  run: async ({ input, step }) => {
    await step.run('charge', () => charge(input), { compensate: (c) => refund(c.id) });
    await step.run('reserve', () => reserve(input), { compensate: (r) => release(r.id) });
    await step.run('ship', () => ship(input));
  },
});
```

| Rule | Behaviour |
|---|---|
| when | once the run will not finish: attempts spent, a terminal code, `timeout`, `stepTimeout`, a cancel. Never a retry, a drain or a suspension: those go on |
| a cancel | a run with something to undo answers `ready` (`running` once the undo has begun) and ends `cancelled` when the last undo has run. An edit that was waiting on it is stopped with it. An enqueue of its key sent **after** the cancel is a new run: answered `deduped: false` with its own ids, and started when the undo has ended — until then `x jobs show` finds no row under that id. The same cancel sent again changes nothing |
| a cancel, or a lost lease, while a step is on the wire | that step is **not** undone: the store refuses its record, so no undo is known to be owed. Give the call an idempotency key and settle it with the vendor |
| order | last-in first-out, each as step `compensate:<name>`: a replay skips what ran |
| durable | step `unwinding` is written before the first compensator; seen on any later attempt, the body replays only to re-register its compensators and the run unwinds. `x jobs retry` of a run that failed continues the unwind, never the forward path |
| `x jobs retry` of a run that was undone | a **cancelled** one goes forward again, from the first step its cancel undid, and holds its key again. A failed one does with `--from-step`. Either way every step that was undone runs anew, whichever step was named (`As of 2026-12`; before, a cancelled run only ended `cancelled` again, and `--from-step ship` shipped an order whose charge had been refunded) |
| crash on the final attempt | the row carries 2 attempts past `retry.attempts` (`UNWIND_MARGIN`, shown in `x jobs show` as `maxAttempts`), and the claim re-offers it. The body replays and starts no step. Short of one, the run is undone. Back at its end with every step done, the run had finished and only its ack was lost: it is `completed`, `onSettled` is told so, and nothing is undone (`As of 2026-12`; before, it was undone and dead-lettered). A step or a wait that failed and was caught is done, if the body catches whatever it throws: the replay throws a refusal of its own there and not the step's error, so a body that looks at the code and rethrows the rest is undone. A step still unfinished when the body returns, because nothing awaited it, is not asked for; await every step all the same: one left beside work the body does outside a step is, and the run is undone. Two more lapses bury it `dead`; `x jobs retry` then goes on from its steps |
| a release between two tries | a step is undone by what the build that completed it declared: one that gained its `compensate` before the try that succeeded is undone, by a cancel too |
| a compensator throws | the row goes back while the unwind has attempts; then dead with `X_JOB_COMPENSATION_FAILED` naming the step. Fix it, `x jobs retry <id>` |
| `once` + `compensate` | an unknown outcome stops the unwind at once (`X_JOB_COMPENSATION_FAILED`): resolve the step, then retry |
| the row's error | the original failure; the unwind is in the steps `x jobs show` lists |
| determinism | a body that branches on non-step state can register different compensators on replay — the same rule as every replay |

## The deadline cancels

A job's `timeout` aborts `ctx.signal` **before** it fails the attempt. The order is the whole point: failing the attempt re-queues the job, another worker claims it within milliseconds, and a body still running past that moment is a second copy of one job writing into the same run.

```ts
run: async ({ input, ctx, step }) => {
  const res = await fetch(url, { signal: ctx.signal });      // stops at the deadline
  throwIfAborted(ctx);                                       // or check it in a long loop
  await step.run('save', (signal) => save(res, { signal })); // the step's own ceiling too
},
```

`ctx.signal` is the same seam an [action](Actions) reads, composed with the caller's own — there is nothing jobs-specific to learn, and a job whose caller went away is cancelled for that reason too.

**A cancelled body writes nothing** (`As of 2026-11-02`). Once `ctx.signal` is aborted with a coded reason (`X_ABORTED`, `X_DRAINING`, `X_JOB_TIMEOUT`, `X_JOB_SLOT_LOST`, `X_JOB_LEASE_LOST`), a transaction, an entity write and an `enqueue` rethrow that reason. The step record stays fenced as before and a drained step still lands. Wrap work that must land in `runToCompletion(fn)`.

**A finished attempt is not a cancelled one** (`As of 2026-11-07`). A body that completed, and whose `ack` landed, leaves `ctx.signal` un-aborted: no other attempt owns the run, so a timer it armed — a log sink's flush, an `end()` timeout, a deferred `enqueue` — still writes. A step it never awaited is not recorded (`X_ABORTED`, "had already ended"), though its function runs: if the `ack` then fails, the next attempt runs that step again. `await` every branch; on a job with `compensates: true` such a step is refused before it runs. A failed or suspended attempt, or a completed one whose `ack` did not land, aborts with `X_ABORTED` as before. Work meant to outlive the attempt whatever its end has ONE way: `runToCompletion(() => work)` from `@ultimat3/core`.

**SIGTERM fires it too, late** (`As of 2026-10-05`). A draining worker stops claiming and cancels nothing: the jobs it holds have its drain budget to finish in. Near the end of that budget, 2 s before it as a rule and never more than half of a short one, `ctx.signal` aborts with `X_DRAINING` — naming the worker and the signal — on what is still running. A step that completes after that is still recorded. A body that stops is **interrupted**, not failed: the job goes straight back to the ready bucket with the attempt uncounted, so `attempts: 1` survives a rollout and the worker replacing this one claims it at once. Two ends stay what they are: a body that comes to a `step.sleep` or a `step.waitForEvent` parks until its wake, and one that had already failed goes back with that failure, counted, or dead-lettered if it was the last attempt. The verdict is read off the signal, not off whatever the body threw, so an app's own error for a child the shutdown killed is an interruption too. A body that ignores the signal has its row handed back a second later all the same. A manual `worker.stop()` aborts nothing and waits for its work — until a SIGTERM lands on it, whose deadline it then takes.

| Past the cancel | What happens |
|---|---|
| `step.run` / `step.sleep` / `step.waitForEvent` | refuse to write, raise `X_ABORTED`. A late `completed` would hand the next attempt a step it never ran; a late `failed` would erase one it did |
| a step not started yet | does not start (`X_ABORTED`), `As of 2026-12-25`: nothing it did could be recorded, so the next attempt would do it again. After `x jobs cancel` that is from the next heartbeat on (every 10 s by default), or from the first record the queue refuses. Past `X_DRAINING` a `step.sleep` or `step.waitForEvent` still parks the run |
| a body that ignores the signal and finishes anyway | cannot be killed — nothing in JS can — so it is named: `jobs.timeout.abandoned` at `warn`, with the job and how it ended |
| a body that stops because it was cancelled | the intended end. Nothing is logged |

## Idempotency is in the type signature

```ts
idempotencyKey: ({ orgId }) => `onboard:${orgId}`,   // REQUIRED by the type
```

Omitting it is a **compile error**, not a lint warning. At-least-once is the only honest guarantee any queue provides, so every handler must be replay-safe — and "remember to add a key" is exactly the instruction an agent drops under pressure. A required field converts a runtime duplicate-charge incident into a red squiggle.

| Behavior | Rule |
|---|---|
| Duplicate enqueue with a live key | second enqueue returns the existing job handle, no new row |
| Key uniqueness window | while a row holding the key is **live** (`ready`, `delayed`, `running`, `suspended`) — scoped by job name and tenant (`x_jobs_name_tenant_idempotency_live_idx`, `LIVE_STATES` in every driver). Once that row is terminal (`done`, `failed`, `dead`, `cancelled`) the same key enqueues a new job at once; there is no per-queue retention policy and no post-terminal window. The terminal row itself is kept for `jobs.doneRetentionMs` (14 days) or `jobs.deadRetentionMs` (90 days), then the hourly `x.purge` deletes it ([Configuration](Configuration#jobs)) |
| Key must be | deterministic from `input` only. No timestamps, no random, no `ctx` |
| Same key, different payload | deduped: `{ deduped: true, id }` of the live row, the **first payload wins**, nothing thrown — unless the enqueue asks `onConflict: 'replace'` ([Debounce and expiry](#debounce-and-expiry)). `X_IDEMPOTENCY_CONFLICT` is an action's `Idempotency-Key` refusal ([Actions](Actions)), never the queue's |
| Same key, still in flight | deduped too: a `running` row holds its key. A re-arm from outside (a `task` on a cron) is a no-op while the run is live and a fresh run once it settled |
| Same key, from the job's own body | deduped onto the **running row itself**: a job re-enqueueing itself on its way out arms nothing, and no later run exists. Re-arm from outside the run instead |
| Missing key | `X_IDEMPOTENCY_REQUIRED` at build time |

**Durable business state lives in your tables, never only in the queue payload.** A payload is a pointer, not a record. If the queue is drained, replaced, or migrated to another driver, the business must still be reconstructible from Postgres alone. So `{ orgId }`, not `{ org: {...30 fields} }`.

### Debounce and expiry

Two `enqueue` options, `As of 2026-11-12`. Neither is an `enqueueMany` option (the type omits both; a driver batch refuses them, `assertEnqueueMany`).

```ts
import { job, t } from '@ultimat3/jobs';

export const reindexDoc = job({
  name: 'reindexDoc',
  input: t.object({ docId: t.string, revision: t.number }),
  tenant: 'none',
  idempotencyKey: ({ docId }) => `reindex:${docId}`,
  retry: { attempts: 3 },
  async run({ input }) {
    return input.revision;
  },
});

export async function onDocSaved(docId: string, revision: number): Promise<void> {
  const now = Date.now();
  await reindexDoc.enqueue(
    { docId, revision },
    // Every save within 5 s folds into one run with the latest revision; none past an hour.
    { onConflict: 'replace', runAt: now + 5_000, expiresAt: now + 3_600_000 },
  );
}
```

| Option | Rule |
|---|---|
| `onConflict: 'replace'` | debounce. A row of this job under the same key still `ready` or `delayed` takes this `input` and `runAt`, in one statement (`SQL_ENQUEUE_REPLACE`). A `running` or `suspended` holder, or one unwinding its compensations, is untouched — the enqueue is the plain dedupe. A waiting holder that was ever claimed (a retry in its backoff, a run a drain handed back) starts a NEW run on the same row: another `runId`, attempt 0, so no step replays the old input's result (`As of 2026-12`). That id is new even when `options.runId` names one, and `runId` answers it, but for two edits: one staged in a transaction meets its holder only after commit, and the run it then starts in another's place has the `id` that call answered; one that waits behind a `compensates: true` run is answered with that run's ids. Answered `{ deduped: true }` with the holder's ids either way. **A job with `compensates: true` never has a started run cut short**: behind such a waiting holder the edit waits on that run instead, and starts as a row of its own when it completes, dies or is undone ([Compensation](#compensation)). The holder takes this request's `expiresAt` too — or none, when this request names none. Fenced by request order: a replace no newer than the input a row of the key already holds, live or finished, moves nothing and starts no run — an outbox row the relay publishes again after a crash never puts old input back |
| `onConflict: 'dedupe'` | the default: the first payload wins |
| `expiresAt` | epoch ms past which the work is worthless. A claim that finds the row still waiting after it settles it `failed`, `lastError` `JOB_EXPIRED` (`'expired'`), never running the body; `onSettled` hears `dropped`, at least once (the claim records the debt in the same write). A start-by time: a run whose body ever started never expires, however it came back to the queue — a retry in its backoff, a drain, a lost lease (`As of 2026-12`). `x jobs retry` clears the expiry. Lazy: no index, no sweep — an expired row stays `ready`/`delayed` until a claim reaches it |
| inside a transaction | both are staged with the row (`x_outbox.on_conflict`, `x_outbox.expires_at`); the relay publishes such a row alone through `driver.enqueue`, in staged order, while plain rows around it keep batching |

## Concurrency, rate limits, queues, retry

Declared per job, held across the fleet.

```ts
import { job } from '@ultimat3/jobs';
import { t } from '@ultimat3/action';

export const syncCrm = job({
  input: t.object({ orgId: t.uuid, accountId: t.uuid }),
  tenant: ({ orgId }) => orgId,
  idempotencyKey: ({ accountId }) => `crm-sync:${accountId}`,
  concurrency: { key: ({ accountId }) => accountId, limit: 1, whenBusy: 'fail' },
  retry: { attempts: 3 },
  queue: 'integrations',
  async run({ input, step, ctx, finalAttempt }) { /* ... */ },
});
```

| Control | Meaning | Enforced by |
|---|---|---|
| `concurrency: 4` | max simultaneous runs of **this job**, fleet-wide | one `x_job_leases` row per **held slot**, keyed `(lease_key, slot)` — the primary key is what serialises two workers reaching for the same slot. A driver with no `LeaseStore` refuses the job at worker start (`X_JOB_CONCURRENCY_UNENFORCEABLE`) rather than capping per process |
| `concurrency: { key, limit }` | max simultaneous runs **sharing one key** — "one run per account" | the same lease rows, one set per `key(input)`. `key` answers a non-empty string of at most 200 characters; `limit` is a whole number, 1 or more |
| `concurrency.whenBusy` | what a claim over the cap does. `'wait'` (default): the run stays queued, no attempt burned. `'fail'`: the run settles **`failed`** with `X_JOB_KEY_BUSY`, its body never runs, nothing retries it, and it is not a dead letter | the worker, at claim. A plain number always waits |
| `limiter: vendorApi` | a **named fleet budget** several jobs share — "the payment provider takes 10 calls a second and 4 at once, whichever job makes them". Declare `export const vendorApi = limiter('vendor-api', { rate: { limit: 10, windowMs: 1_000 }, concurrency: 4 })` ONCE at module scope and import it into every `job({ limiter })`. `rate` is at most `limit` starts in any `windowMs` (sliding, no burst past it); `concurrency` is runs holding it at once. Either or both. `As of 2026-11-14` | the installed driver's `JobDriver.leases` — `x_job_leases` rows keyed `limiter:<name>:rate` (one per start, TTL the window) and `:concurrency` (one per held slot, renewed, released at the end) — gated around the BODY, ahead of the first `step.run`. A run over it throws `X_RATE_LIMITED`, deferred to when the oldest start lapses (1 s for a full concurrency cap) with the attempt **uncounted**. A start is an entry before any step completed or suspended: a resume after `step.sleep`/`waitForEvent`, or a retry past a completed step, spends no rate; a retry after a failed first step spends again. The slot's TTL and renewal are the worker's (visibility timeout, heartbeat, `schedule`). Whole numbers ≥ 1, `rate.limit` and `concurrency` ≤ 1,000, one set of numbers per name: `X_JOB_DECLARATION_INVALID`. No lease store: `X_JOB_CONCURRENCY_UNENFORCEABLE` at worker start. `.describe().limiter` is `{ name, rate, concurrency }`. Pinned by `limiter.live.test.ts` (two replicas, one Postgres). **Outside a job**: [`withLimiter()`](#spending-a-limiter-outside-a-job--withlimiter). |
| per-process rate | starts per window, per tenant, in ONE worker | `concurrencyLimiter({ ratePerTenant })` on the worker — **per process**, multiplied by the replica count and by each container's processes; a fleet budget is `limiter` above. A start is a body that ran: a claim handed back over `job.concurrency`, or refused by its key, spends none |
| a budget keyed by **request data** (per customer, per API key) | one bucket per key every worker spends | `@ultimat3/http`'s limiter over the store the boot installs on every role, as the body's FIRST lines, ahead of the first `step.run`: `const vendor = rateLimiter({ config, store: installedRateLimitStore() }); assertRateLimitScope(config, vendor); await vendor.assert(key, bucket)`, with `config = resolveRateLimitConfig({ scope: 'shared', buckets: { vendor: toBucket('<job>', { limit, windowMs }) }, defaultBucket: 'vendor' })` at module scope. `assertRateLimitScope` refuses one process' memory under `'shared'` (`X_RATE_LIMIT_NOT_SHARED`). A refusal is `X_RATE_LIMITED`, deferred uncounted like `limiter`'s. Pinned by `rate-recipe.job.test.ts` |
| `maxInFlight` | max simultaneous runs in **one worker container**, across every queue it serves — Sidekiq's `concurrency`; a container running N processes splits it across them (`As of 2026-11`). `jobs.maxInFlight` in `app.config.ts`, or `jobWorker({ maxInFlight })`; unset, no process cap | read before every claim, so a worker at the cap claims nothing; each run that ends frees one claim at once. The per-queue `jobs.concurrency` slots still bound each queue under it. A pass splits its room over the queues (`ceil(room / queues left)`), hands what an empty queue leaves to the next, and starts after the last queue served — no queue starves. `worker.stats().maxInFlight`, gauges `job_worker_in_flight` / `job_worker_capacity`. `0`, fractional, `NaN`, `Infinity`: `X_INVARIANT` / `X_CONFIG_INVALID` |
| `maxPending` | back-pressure: an enqueue onto a queue already holding that many `ready` + `delayed` rows is `X_JOB_BACKLOG_FULL`, a 429 (`JobBacklogFullError`); an `enqueueMany` that would cross it is refused whole, nothing written. Omitted, no ceiling. `As of 2026-11-12` | one capped count before the write (`JobDriver.backlog`, `SQL_BACKLOG`), on the direct and the staged path, plus the rows the caller's own transaction already staged for the queue (a key staged twice counts once). An enqueue that adds no row — a dedupe, or a replace onto the key's live holder (`JobDriver.holds`, asked only once full) — is never refused. Soft, not a quota: concurrent producers can overshoot by their number, and committed rows the relay has not yet published are counted by nobody. A driver with no `backlog` refuses a job declaring it at enqueue (`X_INVARIANT`) |
| `queue` | named pool; the `worker` role runs one pool per config (`WORKER_QUEUES=default,integrations`) | worker pool sizing, see [Deployment](Deployment) |
| priority | **a separate queue**, never a field: `queue: 'urgent'` on the job, and workers whose `WORKER_QUEUES` lists it (with its own `jobs.concurrency` slots, or a pool of its own). Inside one queue the claim takes the earliest `runAt` first, and nothing reorders it. `As of 2026-11`: no `priority` column — it would widen the claim index of the hottest table for an order a second queue already gives, and isolates better (a flood of low-priority work cannot hold the slots) | the claim, per queue |
| batches | a job that sends many and goes on when all have ended: [`jobBatch()`](#a-batch-of-jobs--jobbatch), a line of its body. No field and no primitive: the parent is a job, every child is a job, the wait is a step | `x jobs show <parent> --json` lists the batch's steps |
| `retry.attempts` / `backoff` | `'exponential' \| 'linear' \| 'fixed'` | driver scheduler |
| `retry.jitter` | core's `JitterMode`: `'equal'` by default — half fixed, half rolled — so a job that has already failed twice is never handed a near-zero wait; `'none'` and `'full'` on request. A boolean was the v30 shape ([Upgrading](Upgrading) entry 60) | driver scheduler |
| a **`terminal`** thrown code | stops on the attempt that failed, before `attempts` is reached — the same code run again is the same answer, and the attempts left are a queue slot, a provider bill, or three more wrong passwords at a site that locks the account after three. `lastError` records `— not retried: this code is classified terminal`, so an early stop is never silent | the code's `retry` classification, `registerErrorRetry({ X_YOUR_CODE: 'terminal' })`. An **unclassified** code is unaffected |
| a **`retry-after`** thrown code | the responder's `meta.retryAfterSeconds` replaces the delay, clamped by `maxDelay` — never the attempt count | same |
| attempts exhausted | moves to dead-letter with the full step trace | `x jobs retry <id>` replays from the failed step |
| `retry.report` | what reaches the error tracker. `'dead-letter'` (default): only an attempt nobody recovered from, once, as `error`. Where the store gives no answer to the write that ends the run, or that begins its undo, the failure is told at once, and a second time if the run comes back and fails again. A retry is counted on `jobs_retried_total{job,code}` and never pages. `'every-attempt'`: each retried attempt is reported too, as `warning` — for the job whose first failure already needs a human. Per job, never a global switch (`As of 2026-11-14`) | `executeJob` (`execute-report.ts`) |

A job over a tenant, queue or global cap, or over a `'wait'` concurrency cap, is **deferred, never dropped** — it stays queued with a later `runAt`. `whenBusy: 'fail'` is the one declared exception. `'wait'` holds the cap and states no order: a later enqueue can start first.

### CPU-bound handlers

**A synchronous section blocks every job in its process, and their lease renewals with it** `As of 2026-11`. `jobs.concurrency` slots are async slots on one JavaScript thread; while a handler computes, nothing else in that process runs — no I/O completes, no claim, no renewal (the heartbeat fires every `visibilityTimeoutMs / 3`, 10 s by default), and the `/healthz` on the same thread answers late.

| Synchronous for | What happens |
|---|---|
| under 10 s | every other job in the process stalls for that long |
| 10–30 s | renewals for **every** in-flight job of the process arrive late; the loop's heartbeat can turn `/healthz` 503 |
| 30 s or more | `visible_at` passes: another worker claims the row and **the job runs twice**. When the first process yields it sees the lease lost, aborts `ctx.signal` and refuses further step writes — but side effects outside steps already happened, and every other job of that process lapsed too |

Processes contain it: a container with `cpus: '2'` runs two worker processes ([Processes per container](Deployment#processes-per-container)), each with its share of the container's `jobs.concurrency`, and a burn in one leaves the other's jobs and renewals running. Pinned by `runtime-jobs-processes.live.test.ts` (Linux, a real Postgres): two jobs burning 1.5 s of CPU each run at the same time, one per process, where one process runs them back to back (5.4 s of wall time for the pair, on a loaded box); and an I/O job on the other process renews its lease at least three times during a burn, none lost.

| For CPU-heavy work | Do |
|---|---|
| a queue of its own | `queue: 'heavy'` on the job, a worker service with `WORKER_QUEUES=heavy` and its own `cpus:` |
| slots per container | `jobs.concurrency: { heavy: <processes> }`: one slot per process, so a burn stalls only itself |
| chunks | break the section into chunks and `await lease.renew()` between them ([Observability](#observability)), or `step.run` per chunk |
| a longer lease | raise `visibilityTimeoutMs` above the longest synchronous section, knowing a crashed worker's jobs wait that long to be re-run |

### Spending a limiter outside a job — `withLimiter()`

**One vendor budget, spent by a job and by a request alike.** `job({ limiter })` waits for the budget; `withLimiter(limiter, fn)` never waits: over budget it refuses with nothing run, and the caller decides what "later" means. `As of 2026-12`.

```ts
import { action, t } from '@ultimat3/action';
import { outbound } from '@ultimat3/core/outbound';
import { job, limiter, withLimiter } from '@ultimat3/jobs';
import { can } from '@ultimat3/policy';

// Declared once, at module scope: 10 calls a second and 4 at once, across the whole fleet.
export const ratesApi = limiter('rates-api', {
  rate: { limit: 10, windowMs: 1_000 },
  concurrency: 4,
});

const Rate = t.object({ rate: t.number });
const fetchRate = async (pair: string): Promise<{ rate: number }> => {
  const url = `https://rates.example/v1/${encodeURIComponent(pair)}`;
  const answer = await outbound({ url, vendor: 'rates', dial: 'named', deadlineMs: 5_000 });
  return answer.json(Rate);
};

// A request: refused at once when the budget is spent, X_RATE_LIMITED with `Retry-After`.
export const quoteRate = action({
  input: t.object({ pair: t.string }),
  output: Rate,
  policy: can('rate:read'),
  handle: ({ input }) =>
    withLimiter(ratesApi, () => fetchRate(input.pair), { caller: 'rates.quote' }),
});

// A job: the same budget, and a run over it is deferred with its attempt uncounted.
export const refreshRate = job({
  input: t.object({ pair: t.string }),
  idempotencyKey: ({ pair }) => `refresh-rate:${pair}`,
  tenant: 'none',
  retry: { attempts: 5, backoff: 'exponential' },
  limiter: ratesApi,
  run: async ({ input }) => fetchRate(input.pair),
});
```

| Rule | Detail |
|---|---|
| one budget | both spend the same `x_job_leases` rows, through the installed job driver |
| every call is a start | it spends the rate, inside a resumed job run too |
| over budget | `X_RATE_LIMITED` (429), `meta.retryAfterSeconds`; `fn` never ran. `caller` names who was refused in the cause. A slot that is free and was taken by another start a moment sooner is asked for again, up to 32 times; past that the refusal says so and names 1 second, never the window |
| `fn` ignores its signal | inside a job, `timeout` or `stepTimeout` ends the run, the job retries and the slot goes back; the abandoned call may still be on the wire beside the next one. Outside a job nothing ends it: the slot is held until `fn` settles |
| nested under the same limiter | inside `job({ limiter })`'s body or an outer `withLimiter`, the held admission is reused, one nested call at a time: `Promise.all` siblings run in call order, never refused by their own holder. The slot stays held until every sibling settled |
| no shared store | a driver with no lease store is `X_JOB_CONCURRENCY_UNENFORCEABLE`: a per-process budget would be spent once per replica |
| a budget per customer or per key | not this: a limiter is one name, one budget. Use the keyed `rateLimiter` row above |

### A lock — `withLock()`

`withLock(key, fn, { ttl, wait?, poll?, store?, signal? })`: one holder fleet-wide, held as one slot `lock:<key>` in the job driver's `LeaseStore` (`x_job_leases` on Postgres) — no table of its own, no Redis. `fn` receives `{ key, token, signal }`. `As of 2026-11-09`.

| Fact | Meaning |
|---|---|
| `ttl` (required) | how long a dead holder keeps the key; renewed at ttl/3 while `fn` runs |
| `wait` (default one ttl; `0` = one try) | then `X_LOCK_NOT_ACQUIRED` (409, retryable), naming the holder |
| `token` | the FENCING token: a number the store hands this grant (the database's counter, never a clock), greater than every token any earlier holder of any key got. Write it beside whatever `fn` changes and refuse a write carrying a smaller one — that stops a holder that paused past its `ttl` (GC, a frozen VM) from writing after the next one took over |
| no renewal landing within the ttl, or one refused | `signal` aborts with `X_LOCK_LOST`; the call rejects with it even if `fn` resolved |
| no store | `X_LOCK_STORE_MISSING` — `jobs: postgresJobDriver()` in `runtime.ts`, or `{ store }` |

```ts
import { withLock } from '@ultimat3/jobs';

declare function sendDigest(orgId: string, options: { signal: AbortSignal }): Promise<void>;
declare const orgId: string;

await withLock(`digest:${orgId}`, ({ signal }) => sendDigest(orgId, { signal }), {
  ttl: '2m',
  wait: 0,
});
```

### A batch of jobs — `jobBatch()`

Send many jobs of one kind, go on when the last of them has ended. `As of 2026-12`.

```ts
import { job, jobBatch, t } from '@ultimat3/jobs';

declare function openInvoices(orgId: string, month: string): Promise<readonly string[]>;
declare function sendInvoice(invoiceId: string): Promise<void>;
declare function tellAccounting(text: string): Promise<void>;

export const invoiceMail = job({
  input: t.object({ orgId: t.uuid, invoiceId: t.uuid }),
  tenant: ({ orgId }) => orgId,
  idempotencyKey: ({ invoiceId }) => `invoice-mail:${invoiceId}`,
  retry: { attempts: 5 },
  run: ({ input }) => sendInvoice(input.invoiceId),
});

export const invoiceMonth = job({
  input: t.object({ orgId: t.uuid, month: t.string }),
  tenant: ({ orgId }) => orgId,
  idempotencyKey: ({ orgId, month }) => `invoice-month:${orgId}:${month}`,
  retry: { attempts: 3 },
  async run({ input, step }) {
    const { orgId, month } = input;
    const sent = await jobBatch('mails', invoiceMail, async () =>
      (await openInvoices(orgId, month)).map((invoiceId) => ({ orgId, invoiceId })),
    );
    await step.run('report', () => tellAccounting(`${sent.completed} of ${sent.total} sent`));
  },
});
```

| `jobBatch(name, child, inputs, options?)` | Rule |
|---|---|
| where | a line of a job's `run`, beside `step.run`. In a step or outside a job it is `X_JOB_DECLARATION_INVALID` |
| `name` | a step's name: unique in the run, stable across deploys. The batch takes `<name>:enqueue` too. One that a step before it has is `X_STEP_DUPLICATE`, with nothing sent |
| `inputs` | the children's inputs, or a function that answers them, asked once: the list is on the run's record before the first job is sent. At most 10,000 (`MAX_ENQUEUE_BATCH`) and 32 MiB of JSON: send ids, not documents. Two inputs of one `idempotencyKey` are one job, and one that another caller has queued already is waited for too |
| what follows | the next line. It is reached once every child has ended, however each did, and what it does goes in a `step.run` |
| `timeout` | stop waiting then. The children go on and are counted `unfinished`. Without one there is no end but theirs: a paused queue holds the batch until it is resumed |
| the answer | `{ total, completed, failed, cancelled, unfinished, gone, failures }`. `failures` names the first 50, in the order they were sent: `{ id, key, state, error }`, `key` the child's `idempotencyKey`. `gone` is a child whose row was deleted since |

| Question | Answer |
|---|---|
| A crash while they are sent | the next attempt goes on with the list on record. None is forgotten, though `inputs` would no longer name it, and none is sent twice, not even one that has finished and been deleted by then, but for the case under "What can still run twice" |
| How it knows they have ended | the parent is parked, holding no worker, and reads its children's rows: after 1 s, then after a tenth of the time that has passed, 5 minutes at most. A batch of 10 minutes is noticed within one. Declare `eventPoll` on the parent for a shorter maximum |
| A child another caller has queued already | the batch joins that job. Which one it is goes on the record before anything is sent, so a crash, or a send that fails half way, does not queue the input again once that job has finished, or its row is gone |
| What can still run twice | one case, and it takes two things at once. One of the inputs meets a job that is queued already, so its statement and the record of it are two writes: another caller queued it in the instant between that look and the send (on Postgres also where a cancel was undoing the last job of that key, and that undo ends while the statement waits for it). And the worker dies, or the store fails, between the two. The retry then goes by the rows of that one statement, 1,000 children at most: the other caller's input runs again if that job has ended by then, and a child whose row has been deleted by then is a new job. 33.6 on Postgres had this for every input whose last job a cancel was undoing, and 33.5 went by the rows after any crash between a statement and its record. A driver of your own that leaves `enqueueMany`'s second argument unread still does. Make the child safe to repeat, as every job |
| To hear of a failure while the others work | [`onSettled`](#operating-a-queue) on the child: it is called for each as it fails for good. The batch names them once all have ended |
| A child that is retried, sleeps, or undoes its steps | has not ended. Nor has one that waits behind a cancelled run of its key: it starts when that run is undone, however long that takes |
| The parent is cancelled, or fails | its children go on |
| What a child returned | is not kept by the queue. A child writes its result to a table, and the parent reads it there |
| Some failed: retry those alone | `x jobs retry <child>` for each, then `x jobs retry <parent> --from-step <name>`: it waits for the same jobs again and sends none. A child's retry alone changes nothing of a batch that has ended: the answer is on the record |
| Do the whole batch again | `x jobs retry <parent> --from-step <name>:enqueue`: `inputs` is asked again and every input is a new job, the ones that had completed too. One whose key a live job holds joins that job. `x jobs retry` of a parent that was cancelled and undone does the same, when a step it undid came before the batch |
| Two batches, or a batch and a sleep, in one `Promise.all` | works as [steps side by side](#steps-side-by-side) do |
| Drivers | Postgres, Redis and memory. A driver of your own without `tally` is refused with `X_JOB_INTROSPECTION_UNSUPPORTED`, before anything is sent |

### One run per key

| Case under `whenBusy: 'fail'` | Answer |
|---|---|
| another run holds the key | refused: state `failed`, `lastError` carries `X_JOB_KEY_BUSY` and its fix, `x jobs retry <id>` re-queues it |
| the only holder is this run's **own** earlier claim — a retry, a `step.sleep` resume or a redelivery meeting a slot not yet released or lapsed | waits one poll. A run is never failed by its own leftovers |
| the holder's worker was killed | the key stays busy until the lease TTL (the worker's `visibilityTimeoutMs`) passes, then frees with no cleanup. There is no separate `duration`: the TTL is that bound |
| `key(input)` throws at claim | that attempt fails without the body running and takes the ordinary retry path |

Refused where it is written:

| Declaration | When | Code |
|---|---|---|
| a cap of `0`, negative, fractional, `NaN` or `Infinity` — `concurrency: 0` and `limit: 0` alike; a non-function `key`; an unknown `whenBusy` | at `job()` | `X_JOB_DECLARATION_INVALID` |
| `key(input)` answering `''`, a non-string or more than 200 characters | at that enqueue | `X_JOB_DECLARATION_INVALID` |
| any `concurrency` on a driver with no lease store | `jobWorker().start()` | `X_JOB_CONCURRENCY_UNENFORCEABLE` |

`x jobs show <id> --json` reports the key a run counts under as `concurrencyKey`; the manifest's job row carries `concurrency: { limit, keyed, whenBusy }`.

### Consumers — `consumer()`

Reading a queue, a change stream or a vendor's cursor. A factory over `job()` plus a supervising `task()`, never a ninth primitive. It assembles what a hand-rolled consumer has to remember, and none of it can be left out:

```ts
import { consumer } from '@ultimat3/jobs';

interface VendorOrder { readonly id: string; readonly cursor: string }
declare const vendor: {
  stream(account: string, cursor: string | null, signal: AbortSignal): AsyncIterable<VendorOrder>;
  behind(account: string, cursor: string | null): Promise<number>;
};
declare const accounts: { connected(): Promise<readonly string[]> };
declare const orders: { upsertAll(rows: readonly VendorOrder[]): Promise<void> };
declare const cursors: {
  of(key: string): Promise<string | null>;
  save(key: string, next: string): Promise<void>;
};

export const syncOrders = consumer<VendorOrder, string>({
  name: 'sync-orders',                                   // REQUIRED: a durable queue key
  tenant: ({ key }) => key,                              // or 'none'
  keys: () => accounts.connected(),                      // what should be running: one, or one per account
  open: ({ key, cursor, signal }) => vendor.stream(key, cursor, signal), // the app's AsyncIterable
  handle: async ({ items }) => {
    await orders.upsertAll(items);
    return items[items.length - 1]?.cursor ?? '';       // the cursor past this batch
  },
  cursor: { load: (key) => cursors.of(key), save: (key, next) => cursors.save(key, next) },
  batch: 100,
  rearm: '1m',
  lag: ({ key, cursor }) => vendor.behind(key, cursor),
});
```

| What it does | How |
|---|---|
| one running body per key | `concurrency: { key, limit: 1, whenBusy: 'wait' }`; parallelism is more keys |
| one live row per key | `idempotencyKey: consumer:<name>:<key>` |
| no timeout | a run ends when its stream ends (a normal return) or a drain stops it. `timeout` is `X_CONSUMER_INVALID` |
| the re-arm | `.supervisor`, a task `<name>.supervisor` at `rearm` (whole minutes dividing an hour, UTC), enqueues `<name>.arm`, which asks `keys` and enqueues each. A no-op while a key runs (deduped), a restart once it has not. Registered at declaration |
| cursor and effect commit together | `handle` returns the cursor past its batch; the framework calls `cursor.save(key, next)` in the **same** `withTransaction` as `handle` (the ambient `db()` client) |
| whose rows `handle` may write | with [row security](Policies-And-Authz#the-databases-own-guard--row-security-as-of-2026-11-06) on, that transaction knows the one tenant the consumer declares. Under `tenant: 'none'` it knows none: inside `handle`, an org's inserts are refused by Postgres and its updates match no row; a transaction opened for it there is logged as [`X_DB_TENANT_CHANGED`](Error-Codes-db) (`As of 2027-01`). Make a key an org's and declare `tenant: ({ key }) => key` |
| drain | the run's `signal` aborts (`X_DRAINING`); the turn in hand commits or rolls back; the attempt is not counted; the cursor stays on the last committed batch |
| an upstream throw | the job's `retry` and dead-letter, as any job; the next arm restarts a dead key |
| a partly filled batch | commits after `CONSUMER_LINGER_MS` (50) without a next item, so a quiet stream never holds items read and uncommitted |
| lag | `lag({ key, cursor })`, optional: `progress(done, done + lag)` on the run. `x jobs show <id> --json` → `consumer: { key, lastBatchAt, lag }` |

**Delivery is at least once**: a drained, failed or crashed batch is delivered again, so `handle` must be idempotent per item — item ids are the app's. `keys` runs under `tenant: 'none'`: a tenant-scoped read there needs the app's own `crossTenant(reason, fn)`. Transports ship none: any broker is the app's dependency behind `open`.

| Refused | Code |
|---|---|
| no `cursor.load`/`cursor.save`, a `timeout`, a `batch` that is not a whole number ≥ 1, a `rearm` that is not whole minutes dividing an hour | `X_CONSUMER_INVALID`, at `consumer()` |
| `handle` or `open` calling the consumer's own `.enqueue` — a self-enqueue dedupes onto the running row and arms nothing | `X_CONSUMER_SELF_ENQUEUE`, terminal |

### The final attempt

`run({ finalAttempt })` is `true` when a failure of this attempt will not be retried for want of attempts — the same comparison the runner dead-letters on, so a body releases what a retry would have reused without re-deriving it from `retry.attempts`.

**To do something once a job has failed for good — a refund, a status, a message — declare [`onSettled`](#operating-a-queue), never a `catch` in the body.** A `catch` does not see a worker that died, and has to guess what the queue decides next: whether the code is `terminal`, whether this was a deploy, a sleep or a cancel. `onSettled` is told after the decision, for every ending a worker settles, a dead worker's included, with the error and its code. A job somebody CANCELS is not one of those: the hook is not called, and whoever cancelled does what is left to do, or the job declares `compensates` and undoes its steps.

| `finalAttempt` is not | Because |
|---|---|
| "this body runs at most once more" | a `terminal` code stops an earlier attempt |
| true exactly once per job | an attempt handed back uncounted — a `step.sleep`, a deploy's drain — is presented again under the same number |

## Operating a queue

Every operator capability is a member of `JobIntrospection` (`driver.introspect`), implemented by the Postgres and the memory driver alike — `x jobs`, `/_x` and the jobs dashboard every `defineAdmin()` serves at `/admin/jobs` ([Admin dashboard → The jobs dashboard](Admin-Dashboard#the-jobs-dashboard)) read nothing else. A hand-written driver implements every member; TS2741 names the one it lacks.

| Capability | Member | Bound |
|---|---|---|
| paged listing | `list({ queue, name, state, idPrefix, createdFrom, createdTo, tenantId, limit, after \| before })` — keyset, newest first: `after: jobCursor(lastRow)` is the next page, `before: jobCursor(firstRow)` the previous one; `tenantId` keeps one org's rows | `MAX_JOB_PAGE` 200 rows a page; more, or a cursor no page produced, is `X_JOB_PAGE_INVALID`; `after` with `before` is `X_INVARIANT` |
| delete | `remove(id)`; `removeMany({ state, queue?, name?, tenantId? })` | a running job is `X_JOB_NOT_REMOVABLE`; bulk touches `MAX_BULK_ROWS` 1,000 and answers `{ affected, remaining }` |
| bulk retry | `requeueMany({ state, queue?, name?, tenantId? })` | the same bound, spent only on rows it can move; a row whose key a live job holds stays and is not counted in `remaining`, so calling until it is zero ends |
| retry one | `requeue(id, { fromStep? })` — a finished job only | a live job is `X_JOB_NOT_REQUEUEABLE`, a key a live job holds `X_JOB_DUPLICATE`, an id nobody queued `X_JOB_NOT_FOUND`; `fromStep` drops that step and the ones that started later with the row's own move, a fast one too (`As of 33.6`; before, one of the same millisecond stayed). One beside it in a `Promise.all` that began in its millisecond stays, and so may a `waitForEvent`. An undo (`compensate:<name>`) is no place to start: `X_JOB_NOT_REQUEUEABLE` |
| cancel | `cancel(id, reason?)` — a live job only (ready, delayed, running, suspended) | a done, failed, dead or cancelled row is left as it ended; `cancelJob` / `x jobs cancel` answer `X_JOB_NOT_CANCELLABLE` |
| run a delayed job now | `promote(id)`; `promoteMany({ state, queue?, name?, tenantId? })` | only a job waiting on its `runAt` — `state` is one of `PROMOTABLE_STATES` (`delayed`, or `ready` backing off before a retry); the bulk bound as above |
| queue pause | `pauseQueue(q)` / `resumeQueue(q)` / `pausedQueues()` | a paused queue is never claimed, fleet-wide, within one poll; enqueues still land |
| task pause | `pauseTask(t)` / `resumeTask(t)` / `pausedTasks()` | on resume the task's own `catchUp` decides what it missed |
| a task's last fire | `taskFires()` — `{ task, occurrenceMs, firedAt }` per task, by name | the last occurrence that QUEUED its jobs: arming a task or skipping missed occurrences is not a fire. `MAX_TASK_FIRES` 1,000 rows |
| a task's next fire | `nextTaskRun(task, from)` — the next occurrence strictly after `from`, in the task's own zone | the scheduler's own resolver, so a dashboard and the scheduler cannot disagree; no running scheduler needed |
| who is working | `workers()` — id, host, started, queues, slots, in-flight job ids, last heartbeat | a row expires `max(60 s, visibility timeout)` after its last renewal, renewed every third of that (20 s); a killed worker leaves by expiry, so it stays listed up to 60 s. As of 2026-11-12 |
| history | `counters({ job, sinceMs })`, `counterTotals(sinceMs)` — `done`, `retried`, `failed`, `dead`, `durationMs` | `COUNTER_TIERS`: 1-minute buckets for 24 h, 5-minute for 7 d, 1-hour for 30 d. On Postgres a process batches its settles' counts and writes them every 10 s and on `close()`: a read from the same process flushes first, one from another process can lag up to 10 s, and a crash loses at most 10 s of counts — never a job row's state |
| progress | `run({ progress })` → `progress(done, total, note?)`, on the row and in `x jobs show` | one write a second per run at most, and always the last before the run settles |
| how a run ended | `job({ onSettled })` — `completed` (with what `run` returned), `dead-lettered`, `dropped` or `refused`; after the row is settled, under the job's tenant, three tries of its own, on a live `ctx.signal` under `onSettledTimeout` (30 s by default): its `fetch` and its writes land | at least once across a crash, a value-returning completion included (`redriven: true` on the re-drive, `result` then the optional `settleReplay` projection or `undefined`): write it idempotent; a hook that keeps failing is `X_JOB_ON_SETTLED_FAILED`, logged and reported, and the row is untouched. A cancel is not a settlement: whoever cancels is the observer |

```ts
import { t } from '@ultimat3/action';
import { job } from '@ultimat3/jobs';

declare function loadRows(id: string): Promise<readonly { readonly id: string }[]>;
declare function syncRow(row: { readonly id: string }): Promise<void>;
declare function markAccountSynced(id: string, rows: number): Promise<void>;
declare function markAccountBroken(id: string, code: string | undefined): Promise<void>;

export const syncAccount = job({
  input: t.object({ accountId: t.uuid, orgId: t.uuid }),
  tenant: ({ orgId }) => orgId,
  idempotencyKey: ({ accountId }) => `sync:${accountId}`,
  retry: { attempts: 3 },
  async run({ input, step, progress, finalAttempt }) {
    const rows = await step.run('load', () => loadRows(input.accountId));
    for (const [index, row] of rows.entries()) {
      await step.run(`sync:${row.id}`, () => syncRow(row));
      progress(index + 1, rows.length);
    }
    return { rows: rows.length };
  },
  settleReplay: {
    schema: t.object({ rows: t.number }),
    project: ({ rows }) => ({ rows }),
  },
  // ONE hook for every ending, told at least once: `markAccountSynced` must be safe to repeat.
  async onSettled(settled) {
    if (settled.outcome === 'completed') {
      // Live: what `run` returned. Re-driven: the selected JSON projection, or `undefined` — narrow first.
      const rows = settled.redriven ? settled.result?.rows : settled.result.rows;
      if (rows !== undefined) await markAccountSynced(settled.input.accountId, rows);
    } else if (settled.input !== undefined) {
      await markAccountBroken(settled.input.accountId, settled.code);
    }
  },
});
```

| `onSettled` | Rule |
|---|---|
| `completed` | the body returned and the ack landed. The live hook receives its original `result` as `R`. On replay, `redriven: true` and `result` carries only the JSON selected by `settleReplay.project(result)`. The schema validates it both before storage and on replay. Handle `undefined` when it is missing or no longer validates. Select a small projection without secrets. If the saved input no longer validates, the replay is reported without calling the hook |
| `dead-lettered` / `dropped` | failed for good; `dropped` is a job declaring `retry.deadLetter: false`. Carries `error` (the row's `lastError`), `code` (its `X_*` code, when it has one) and `input` — `undefined` when the stored payload no longer parses |
| `refused` | `whenBusy: 'fail'` over a busy key. The body never ran; `code` is `X_JOB_KEY_BUSY` |
| never called for | a retry, a suspension, a drain, a row cancelled or removed by a caller, a settle that did not land |
| delivery | **at least once** per ending a worker settles: a worker killed between the settle and the hook leaves a debt (`x_jobs.settle_owed`) the scheduler leader re-drives past `onSettledTimeout` × 3, with `redriven: true, reason: 'lost'` — write the hook to be repeated. An operator's `x jobs retry` before that re-drive drops the lost hook with the old run: only the ending after it is told. A row the claim settles itself — a final-attempt lease lapse buried `dead`, an expired row — owes it too, recorded by the claim. A completion with a returned value is re-driven too (since 32.0.0): only a valid explicit projection is stored with the debt (`x_jobs.settle_result`, JSON) and cleared when the debt is paid. Every hook, a value-returning completion's included, is idempotent: key its write on `jobId` / `runId`. What needs the body's live values is written by the body, inside a `step.run` |
| failure | three tries back to back, all inside one `onSettledTimeout` (30 s by default), which aborts `ctx.signal` with `X_JOB_TIMEOUT` and gives the worker its slot back; then `X_JOB_ON_SETTLED_FAILED`. When it THREW on all three, that is a `warning`, and the scheduler leader tells the hook once more after `onSettledTimeout` × 3, with `redriven: true` (`As of 2026-12`; before, a database gone for a second lost the hook for good). If that fails too it is an `error` and the last. A hook cut off by `onSettledTimeout` is an `error` at once and is not told again: one that ignores `ctx.signal` is still at work. The job's outcome never changes |

| Fact | Detail |
|---|---|
| the counter moves in the settling statement | one round trip per settle, and a count that cannot disagree with the rows. A shed, a suspension and a drained attempt are handed back uncounted |
| `QueueStats.failed` | rows that ended `failed`: refused by a busy concurrency key, or exhausted on a `retry.deadLetter: false` job (settled `failed`, outcome `dropped` — that job used to be re-queued forever) |
| a job whose worker dies on every attempt is dead-lettered | a lease that lapses on a row's FINAL attempt is settled `dead` by the next claim itself — `lastError` says the lease lapsed — and never handed out again. It reaches the dead-letter queue after `retry.attempts` claims; it used to take a worker per visibility timeout, forever. Logged `jobs.claim.exhausted`; `onSettled` is told `dead-lettered`, and `WorkerStats.deadLettered` counts it. A job declaring `retry.deadLetter: false` is buried `failed` instead and told `dropped` — the worker names those jobs to the claim |
| a run taken over from a lapsed lease keeps every step recorded | a step the old worker records before the claim is replayed, one it tries to record after is refused. On Postgres the new worker reads the steps after its claim has committed, one read more, on a takeover only (`As of 2026-12`; before, a step recorded in the milliseconds of the claim could run again, or never be undone) |
| settles are fenced on the claim | `{ workerId, claim }`: a body whose lease lapsed cannot settle, renew or report on the run that replaced it — whether another worker claimed it or the same one did. The miss is logged `jobs.settle.unowned` |
| no drain verb | `x jobs` has no `drain` `As of 2026-11-15` (planned with no body since 25.0.0, then removed). A drain written for a future second driver settles what it moves without counting it — a moved job is not a completed one |
| a scheduled occurrence runs its jobs once | on Postgres the watermark and the occurrence's jobs move in one statement. With the jobs on Redis they cannot: an occurrence cut between the two is fired again, and each job of it has an `id` made of the task, the occurrence and the job's name, tenant and key, so one already queued is `deduped`, finished or not (`As of 2026-12`; before, one that had finished ran again). They are handed out in the order the task lists them. Two entries for the same job, tenant and key are one run on every queue; where their inputs differ, `jobs.scheduler.key-shared` (warn) names the task and the field to put in the job's `idempotencyKey`. That holds for as long as Redis keeps a finished row: `doneTtlMs`, 7 days, which should outlast any time the scheduler is down. A task whose `enqueue` answers another key each time it is asked is another job each time |
| remote "quiet this worker" | not shipped: SIGTERM drain is the mechanism, and the orchestrator owns process lifecycle |

### Idle cost and pickup latency

| Loop | Idle behaviour | Claims per idle minute |
|---|---|---|
| worker | waits `pollIntervalMs` (250 ms) while passes find work; idle with the wake proven, it rests until the next row is due (an empty claim says when), at most 60 s; without the wake, doubling to `idlePollMaxMs`. An idle pass is one claim over every queue it serves | ≤ 1 with the wake (was 12), 30 without |
| outbox relay | `intervalMs` (200 ms); idle with the wake, rests until a held row's lease lapses, at most 60 s; without, doubling to `idlePollMaxMs` | ≤ 1 with the wake (was 12), 30 without |
| scheduler | ticks every second and, with nothing due, reads no store: watermarks are held in memory while it leads and the 60 s lease is renewed every 20 s | 3 statements, for any number of tasks (was 6) |

`idlePollMaxMs` defaults to 2 s, and to 5 s while the wake is proven; declared, it caps the rest too. A wake session lost mid-rest falls back to the 2 s poll within one 2 s slice. `As of 2026-11-12`.

**The wake.** A `worker` pod holds one `LISTEN` session (`startQueueWake`, started by the boot). The enqueue statement and the outbox stage carry a `pg_notify` — transactional, so it is delivered when the row commits and never when it rolls back — and an idle worker or relay passes at once.

| A job enqueued by | Starts after — idle worker, Postgres 17 on loopback, median / max, `As of 2026-10-01` |
|---|---|
| the same process | 10 ms / 19 ms |
| another process, direct | 8 ms / 18 ms |
| another process, through the outbox, from its commit | 9 ms / 13 ms |
| another process, with no wake | within `idlePollMaxMs` — 2 s |
| a retry or `step.sleep` the worker itself handed back | when it falls due |
| a delayed job another process queued | no wake: within `idlePollMaxMs` past its `runAt`. Proven wake: at its `runAt` — an enqueue due within 60 s notifies, so a resting worker re-reads when its next row is due. `As of 2026-11-12` |

| Rule | Detail |
|---|---|
| the payload is the queue name | never an id, an input or a tenant |
| at most one notification per queue per 250 ms | Postgres serialises every notifying commit behind one lock. A row its slot kept silent is found by the woken worker's next pass, one `pollIntervalMs` later — never worse than a fixed 250 ms poll |
| the poll is the guarantee | a notification is lost with the session that would have carried it; the driver re-dials and the poll covers the gap. With the wake proven the poll is a rest of up to 60 s, cut to the 2 s poll within one 2 s slice once the session is lost |
| the wake has to be proven | a probe sent through the pool must come back on the session: `jobs.wake.live`. If it does not — PgBouncer in `pool_mode = transaction` delivers no notification — the log says `jobs.wake.unverified` once and the ceiling stays 2 s. Give the `worker` role a direct or session-pooled `DATABASE_URL` ([`docs/ops/04-datastores.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/ops/04-datastores.md#pooling-and-the-trap-under-it)) |
| a proven wake is proven again | every `reproveEveryMs` (10 s) one notification per channel that wakes no loop. A session that stops delivering with no re-dial (half-open) announces nothing; not back within `verifyTimeoutMs` (5 s) of the SEND, the wake is un-proven, `jobs.wake.lost` (`warn`) is logged and the loops return to the 2 s poll until a notification crosses again (`jobs.wake.live`). A pool that has not sent the proof by then is no verdict: a saturated pool cannot be told from a dead session, so the wake stays proven and the proof is sent again, with its own window, once the pool answers. `startQueueWake`, `packages/jobs/src/queue-wake.ts`, `As of 2026-11` |
| a queue pause | read by the claim statement itself, so it holds from each worker's next claim; a resume announces the queue |

### A tenant's own job — `jobStatusFor` and `cancelJobFor`

The operator surface takes an id and no tenant. An end user's status page or cancel button takes these two (`As of 2026-11-27`), from the app's own `query` and `action` under its own policy — functions, not a factory: who may read or cancel is policy.

```ts
import type { JobDriver } from '@ultimat3/jobs';
import { cancelJobFor, jobStatusFor } from '@ultimat3/jobs';

declare const driver: JobDriver;
declare const jobId: string;
declare const orgId: string;
declare const actorId: string;

const status = await jobStatusFor(driver, { jobId, tenantId: orgId, name: 'posts.export' });
const after = await cancelJobFor(driver, { jobId, tenantId: orgId, reason: `by ${actorId}` });
```

| Rule | |
|---|---|
| what `JobStatus` carries | `id`, `name`, `state`, `attempt`, `maxAttempts`, `progress`, `runAt`, `createdAt`, `updatedAt` — never `input`, `lastError`, its stack, `traceparent` or `enqueuedBy` |
| another tenant's job, a `tenant: 'none'` job, a missing id | all `undefined`: the fence is in the store (`JobDriver.tenantJobs` — Postgres, Redis and memory), one lookup, one answer |
| `name` | part of the fence when given: an export endpoint answers for exports only |
| `cancelJobFor` | cancels a LIVE job only and answers it as it now stands (`cancelled`, or how it had already ended); another tenant's job is a no-op answering `undefined`, never `X_JOB_NOT_CANCELLABLE` |
| a hand-rolled driver with no `tenantJobs` | `X_JOB_INTROSPECTION_UNSUPPORTED` |

The worked recipe: the reference app's `postsExportStatus` query and `cancelPostsExport` action (`examples/dummy/apps/web/app/posts/export-job.ts`) — `requestPostsExport` answers the `jobId`, an id the org does not own is one 404, `X_POSTS_EXPORT_NOT_FOUND`, whether it exists or not.

## Exports and imports — `exportRows()` and `importRows()`

**A bulk file in either direction is a job.** `exportRows()` streams a paged read to object
storage, one object per page; `importRows()` reads an object back a page at a time into the app's
tables. Both are factories over `job()`, so both get `.enqueue()`, retries, the dead-letter path,
`x jobs show` and a manifest row. Long form, with the export's rules: the
[`@ultimat3/jobs` README](https://github.com/developerz-ai/ultimate/blob/main/packages/jobs/README.md#importing-a-large-file-is-a-job-too).

```ts
import { importRows, t } from '@ultimat3/jobs';
import { disk } from '@ultimat3/storage';

const Order = t.object({ id: t.uuid, total: t.number.int() });
declare const db: {
  readonly orders: {
    upsertAll(rows: readonly object[], args: { onConflict: readonly string[] }): Promise<unknown>;
  };
};

export const importOrders = importRows({
  name: 'orders.import',
  input: t.object({ orgId: t.uuid, key: t.string }),
  tenant: ({ orgId }) => orgId,
  source: () => disk('imports'), // ImportSource: stat + get(key, { range })
  key: ({ key }) => key,
  format: 'csv',
  columns: ['id', 'total'],
  schema: Order, // any Standard Schema; csv text is coerced as an HTTP form is
  handle: ({ rows, input }) =>
    db.orders.upsertAll(rows.map((r) => ({ ...r, orgId: input.orgId })), {
      onConflict: ['orgId', 'id'],
    }),
  errors: { sink: () => disk('imports'), prefix: ({ orgId, key }) => `${orgId}/errors/${key}` },
});
```

| Rule | Why |
|---|---|
| one `step.run` per page, checkpointed at the BYTE OFFSET | a killed attempt resumes there; no carry survives a step, because bytes after the last whole record are read again by the next page |
| record ends found on bytes, quote-aware | a newline inside `"…"` is data, a character split by a page edge arrives whole, CRLF and a UTF-8 BOM read as nothing |
| `handle` is AT LEAST ONCE per page | a page that dies after `handle` and before its checkpoint runs again: write with `upsertAll` |
| the csv header must name exactly `columns` | in any order; missing or undeclared is `X_IMPORT_HEADER_MISMATCH` before a row is read |
| a record past `maxRecordBytes` (64 KiB) is refused | usually an unclosed quote: `X_IMPORT_RECORD_TOO_LARGE` at its byte offset, never read on into the heap |
| a refused row is `{ line, field, code }` in `<prefix>/<runId>/errors-NNNNN.ndjson` | one part per page, keyed by page index so a replay overwrites, under the RUN so a re-import never mixes reports; the result's `errorPrefix` names it. **Never the refused value**: the report would keep what the app refused, PII included |
| past `maxRowErrors` (1,000; `0` allowed) the run fails | `X_IMPORT_TOO_MANY_ERRORS`; the `batch` that crossed it is not handled, the report is already written |
| a page uses its whole read, `batch` (500) rows per `handle` call | bytes read are the file's size and steps about file ÷ `pageBytes`: a 10 MB file of two-byte rows is 10 reads and 10 page steps |
| a csv with no first line (empty, a BOM, blank lines) | `X_IMPORT_HEADER_MISMATCH`, never a success with zero rows |
| no formula guard on the way in | the export prefixes `'` on `=`, `+`, `-`, `@`; an import cannot know the prefix was added, so it keeps it |
| peak memory is a page, not the file | measured `As of 2026-11-03`: a 200 MB csv (190 × `pageBytes`) imported with the heap up 42 MB, a 20 MB one with it up 24 MB |

## One person's data — `subjectExport()` and `subjectErase()`

**Declare the person once; the framework finds every table holding something of theirs.**
`defineSubject(entity, { driver, key, tables, targets?, columns? })` is a plain value both job
factories take. The reach is walked from the foreign keys already declared, through every table
the erase deletes, so a table added next month is `X_SUBJECT_TABLE_UNDECLARED` on `x verify` until
it has a treatment. Opt in: no `defineSubject`, no check.

```ts
import type { Driver, EntityCore } from '@ultimat3/entity';
import { defineSubject, subjectErase, subjectExport, t } from '@ultimat3/jobs';
import { disk } from '@ultimat3/storage';

declare const members: EntityCore;
declare const driver: Driver;

export const memberSubject = defineSubject<{ orgId: string; memberId: string }>(members, {
  driver, // the app's own: tenancy, row observers and cache tags hold
  key: (input) => input.memberId,
  tables: {
    members: { anonymize: { email: 'erased@example.invalid', name: '' } },
    posts: { retain: 'published work belongs to the org' },
    comments: 'delete',
    likes: 'delete',
  },
});

export const eraseMember = subjectErase({
  name: 'members.erase',
  input: t.object({ orgId: t.uuid, memberId: t.uuid }),
  tenant: ({ orgId }) => orgId,
  subject: memberSubject,
});

export const exportMember = subjectExport({
  name: 'members.export',
  input: t.object({ orgId: t.uuid, memberId: t.uuid }),
  tenant: ({ orgId }) => orgId,
  subject: memberSubject,
  prefix: ({ orgId, memberId }) => `org/${orgId}/subjects/${memberId}`,
  format: 'ndjson',
  sink: () => disk(),
});
```

| Rule | Why |
|---|---|
| every reached table states `'delete'`, `{ anonymize: { col: value } }` or `{ retain: '<why>' }` | nothing defaults: which law applies and what is kept is the app's. A blank reason, an unknown column, `null` on a not-null column, `'delete'` on an append-only or soft-delete entity: `X_SUBJECT_TREATMENT_INVALID` |
| the walk continues only through deleted tables | the likes on a RETAINED post are not the person's; the likes on a deleted one go with it |
| a kept row under a deleted parent is refused | it would block the delete (`restrict`) or be cascaded away; `'delete'`, or anonymize the key to `null` |
| children first, the subject last; one step per page of parent keys | a killed run resumes at the page it stopped on; every write is an equality on one key, so a replay changes nothing twice |
| a loop of deleted tables needs one nullable key | it is cleared first; none is `X_SUBJECT_CYCLE` |
| the subject may be the tenant itself (`defineSubject(orgs, …)`) | a child whose tenant column is the foreign key to it is read with `eq` on the actor's org, the one predicate the tenant guard accepts there; the job's `tenant` must be that org |
| a table with no foreign key to the person is invisible | list it: `columns: { audit_copies: 'memberId' }`, then it needs a treatment too |
| a deleted or anonymized table's `<table>_history` is reached too (`As of 2026-11`) | the write records the person in one more before image, and `row_id` is no foreign key. `'delete'` removes every history row whose `before` or `after` image names the subject (`@>` on the parent's key column, tenant-scoped — so a row deleted, soft-deleted or inserted before the erase is reached too) in the parent's own step and transaction, after the write — the one delete the append-only guard lets through (`x.purge` on Postgres, `purgingHistory` in memory); `{ retain: '<why>' }` keeps and counts the same rows; `anonymize` is `X_SUBJECT_TREATMENT_INVALID`, undeclared `X_SUBJECT_TABLE_UNDECLARED`. |
| a deleted table's own delete purges the images Postgres writes into a child's history (`As of 2026-11`) | `on delete set null` or `cascade` rewrites a child row, and the child's trigger records the person's key in its before image. A child history declared `'delete'` loses those images in the parent's step and transaction (`orphansOf`, `packages/jobs/src/subject-plan.ts:341`; `packages/jobs/src/subject-erase-history.ts`). Limits: the memory driver applies no `onDelete` action, so a kept child keeps the erased key there; a child history declared `{ retain }` is counted only for writes to its own table — the images a set-null or cascade write records into it are neither purged nor counted |
| framework data is a `targets:` entry | `authSubjectTarget` (`@ultimat3/auth`), `auditSubjectTarget` (`@ultimat3/action`, rewrites who acted, keeps the row), `storageSubjectTarget(disk, keysOf)` (`@ultimat3/storage`); `{ target, retain }` keeps one |
| the export is one object per page per table plus `index.json` | each table's count, treatment and `retain` reason; sealed columns never leave |
| one job per tenant | crossing tenants is the app's loop; queued job inputs and logs are out of reach (`x_jobs` ages out by `jobs-retention.ts`) |
| who may ask is the app's action and policy | no route and no MCP tool ships; receipts, identity checks and deadlines are the app's |

`x exercise` proves the declaration: `subjectProof` seeds every table with canaries, erases one
generated person, and searches every stored row. Their value outside a `retain` is
`X_SUBJECT_ERASE_INCOMPLETE`, naming the table and column.

### `personalData()` coverage

Rule: `.personalData(kind)` on a column (`@ultimat3/entity`) adds NO second export or erase path — `subjectExport`/`subjectErase` stay the one. It is the proof that the declared subjects cover every marked column. `As of 2026-11-09`.

| Check (`@ultimat3/jobs`) | Refuses |
|---|---|
| `unerasedPersonalData(plan)` | a reached table whose `{ anonymize }` names fewer than every marked column — `X_PERSONAL_DATA_UNERASED`. `'delete'` clears the row; `{ retain: '<why>' }` is a stated reason |
| `unreachedPersonalData(plans)` | a marked entity no subject's walk reaches — `X_PERSONAL_DATA_UNREACHED` |
| `personalDataProblems()` | both, over every `defineSubject()` and every marked entity |

Enforced twice: a subject run refuses `X_PERSONAL_DATA_UNERASED` before it touches a row, and `x exercise` lists `X_PERSONAL_DATA_UNERASED` / `X_PERSONAL_DATA_UNREACHED` as findings. With an `auditSink` installed, `subjectErase` writes one `allowed` record per completed erase (`primitive: 'action'`, `surface: 'job'`, `input: { subject, run }` — the subject's entity and the run id, never the key, which an app may make an email) and one `failed` record per attempt that threw; a sink that refuses fails the run. At least once: a sink dedupes on the record's `idempotencyKey`, `<job>:<runId>`.

## Rollups and materialized views

Two factories over `job()`, two jobs, `As of 2026-11`. A time window over append-mostly rows is
`rollup()`, recomputing only recent buckets into the app's own table. An arbitrary join is a
materialized view, refreshed whole by `refreshView()`. Neither is scheduled: the app's `task`
enqueues it.

```ts
import { bigint, database, entity, integer, newId, timestamp, uuid } from '@ultimat3/entity';
import { refreshView, rollup } from '@ultimat3/jobs';

const likes = entity('likes', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), createdAt: timestamp() },
});
const likesPerDay = entity('likes_per_day', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), day: timestamp(), likes: integer() },
  indexes: [{ on: ['orgId', 'day'], unique: true }],
});
const postTotals = entity('post_totals', {
  view: { sql: 'select org_id, post_id, count(*) as total from likes group by 1, 2', materialized: true },
  columns: { orgId: uuid().tenant(), postId: uuid().unique(), total: bigint() },
  primaryKey: ['postId'],
});
const db = database({ likes, likesPerDay });
const ORG = '00000000-0000-7000-8000-000000000001';

export const dailyLikes = rollup({
  name: 'daily-likes',
  into: likesPerDay,                 // the app's entity, unique index over `key`
  table: () => db.likesPerDay,
  key: ['orgId', 'day'],
  lookback: '2d',                    // how late a row may arrive and still count
  bucket: { unit: 'day', timeZone: 'UTC' }, // one row of `into`: a series unit, an IANA zone
  tenant: (input) => input.orgId ?? ORG,
  source: ({ since, bucket, input }) =>
    db.likes
      .where({ orgId: input.orgId ?? ORG })
      .andWhere('createdAt', 'gte', since) // a bucket's first instant, never mid-bucket
      .series({ on: 'createdAt', ...bucket, value: 'count' }),
  map: (point, { input }) => ({
    id: newId(),
    orgId: input.orgId ?? ORG,
    day: point.bucket,
    likes: point.value,
  }),
});

export const refreshPostTotals = refreshView({
  name: 'refresh-post-totals',
  view: postTotals,
  concurrently: true,
});
```

| `rollup()` | |
|---|---|
| Each run | reads `source` from the first instant of the `bucket` holding `now - lookback` — in its zone, DST included, so the first bucket upserted whole is read whole — maps every item, ONE `upsertAll` on `key`: all buckets or none |
| Idempotent | a re-run over the same rows writes the same values; a late row inside `lookback` moves its bucket on the next run |
| Not handled | a row older than `lookback` when it lands; a bucket whose rows were all deleted keeps its last value |
| Refused at declaration | no `lookback`, a non-positive one, no `bucket`, a unit no `series()` has, a zone that is not IANA, a `key` no unique constraint on `into` covers — `X_JOB_ROLLUP_INVALID` |

| `refreshView()` | |
|---|---|
| Each run | `refresh materialized view [concurrently]` in one step; `tenant: 'none'` — the read path scopes the rows |
| `concurrently` | readers keep the old rows meanwhile; needs a unique index on the view (`.unique()`) over plain columns, with no `where` — a unique `expression` index is no key for it (`As of 2026-11`) |
| Refused at declaration | a table, a plain view, `concurrently` with no unique index — `X_JOB_REFRESH_VIEW_INVALID` |

## Rebuilding a search index — `reindex()`

`reindex({ name, entity, source, tenant, index? })` is a `backfill()` in two phases, one durable step per page. Rows: each row's `searchDocumentOf(entity, row)` goes to the `searchIndex` port (default: the installed one). Sweep: every document the index `list`s whose row `source` no longer reads — deleted while the index was down, moved to another tenant — is removed, tombstoned one millisecond above the listed version, so an id written again meanwhile keeps its newer document. `source` is the WHOLE table: a narrowed source empties the index of the rest. `tenant: 'none'` sweeps every tenant; a declared tenant, its own. Run it after swapping Postgres' built-in index for Meilisearch or Typesense, or after an index lost data. An entity with no `.searchable()` column is refused at declaration (`X_INVARIANT`). `As of 2026-11-10`.

## Partition maintenance — `partitions()`

`partitions({ name?, cron?, tz?, clock? })` keeps every `entity({ partitionBy })` table ready: one durable step per partitioned entity runs `@ultimat3/db`'s `maintainPartitions` — creation under a 5 s `lock_timeout` (`PARTITION_LOCK_TIMEOUT_MS`; a `55P03` is `X_DB_LOCK_TIMEOUT`, retryable, so a long report query delays the run rather than queueing every write behind ACCESS EXCLUSIVE on the parent), committed before anything is retired; then each expired partition retired by `detach … concurrently` (outside any transaction, as Postgres requires) and dropped. It creates `ahead` partitions past the current one and retires those `retain` expired. A job plus a `.schedule` `task()` (`<name>.schedule`, default `'17 3 * * *'` UTC, daily), as `consumer()` carries `.supervisor`. For the role that owns the table `now` is the job's clock, so a test moves it; a second run at one instant changes nothing. Report: `{ tables: [{ table, created, dropped }] }`. Moving older rows in, as that same owner: enqueue it once with `{ from: '<the oldest row’s ISO instant>' }` — that run creates every partition back to it and retires nothing, and its idempotency key is its own, so it never folds into the schedule's — then run the `backfill()`. `As of 2026-12-25`.

Under [`database.rowSecurity`](Policies-And-Authz) the worker's role owns nothing. The schedule works all the same; the clock is the server's, and `{ from }` is the migrator's call, `As of 2026-12-25`:

| Question | Answer |
|---|---|
| How | the migration's function `ultimate_maintain_partitions` runs with its owner's rights. The role may ask it for the next partition and for the retirement of an expired one, of a table that declares `partitionBy`. It still cannot create or drop a table |
| Which role may ask | one with `insert` on the table, for that table. The migration gives `execute` to each role that has it by then, and to `x_app`; granted later, the run's error prints the `grant` to run as the migrator |
| An app from an older release | `x db gen "partitions"`, commit, `x db migrate`: one migration that writes the function again. Until then the run fails with that command |
| A changed `ahead` or `retain` | in force once `x db gen` and `x db migrate` have run: this role's word on either is not taken |
| Which clock decides | the server's, for what is created and what expires, so running the job again makes nothing. A test's moved clock moves neither. Run as the table's owner, the job's clock decides both |
| `{ from }`, before a backfill | the migrator's: the role could fill the database with empty partitions otherwise. The run fails, and its error is the `psql` line to run as the migrator. Then run the `backfill()` |
| Locks | `detach … concurrently` cannot run in a function, so a partition is detached under ACCESS EXCLUSIVE on the table: one per transaction, each wait bounded by the same 5 s |
| A partition named in your own SQL | shows no row and takes none: the policy is the table's, so name the table. Partitions an older release made are closed by the job's first run after that migration |

```ts
import { partitions } from '@ultimat3/jobs';

export const maintainPartitions = partitions(); // list it in defineApi({ jobs })
```

## Outbound webhooks — `webhook()`

**An outbound webhook is a job: `webhook()` is a factory over `job()` that delivers one event to
one endpoint.** It brings `.enqueue()`, retry with core's backoff, the dead-letter path,
`x jobs show` and a manifest row; it adds signing, a timestamped signature, disable-after-N
consecutive failures and a ledger row per attempt (`packages/jobs/src/webhook.ts`). It never owns
the event taxonomy, which endpoints exist, or what a payload means — the fan-out is the app's own
loop over its own subscription table. Do not hand-write a delivery job.

```ts
import { memoryWebhookLedger, webhook, type WebhookEndpoint } from '@ultimat3/jobs';

// The app's own tables: which endpoints exist and what an event says are never the framework's.
declare function endpointById(id: string): Promise<WebhookEndpoint | null>;
declare function eventById(id: string): Promise<{ topic: string; body: string } | null>;
declare function subscribersOf(
  topic: string,
): Promise<readonly { readonly id: string; readonly orgId: string }[]>;
declare const event: { readonly id: string };

export const deliver = webhook({
  name: 'partner.webhooks',          // required: a durable queue key
  tenant: ({ orgId }) => orgId,      // the org that owns the endpoint — or 'none'
  endpoint: ({ endpointId }) => endpointById(endpointId), // read per attempt, never checkpointed
  event: ({ eventId }) => eventById(eventId),             // { topic, body }
  ledger: memoryWebhookLedger(),     // dev only — a fleet: postgresWebhookLedger({ executor })
  disableAfter: 10,                  // DEFAULT_WEBHOOK_DISABLE_AFTER
  timeout: '10s',                    // one attempt: how long a silent receiver holds a worker slot
});

for (const endpoint of await subscribersOf('orders.paid')) {
  await deliver.enqueue({ endpointId: endpoint.id, eventId: event.id, orgId: endpoint.orgId });
}
```

| Fact | Rule |
|---|---|
| one endpoint per job | retry, backoff and disable-after-N are per endpoint; a job that fanned out inside one body would retry every subscriber because one was down |
| the signature | `x-ultimate-webhook-signature: t=<seconds>,v1=<hex hmac-sha256>` over `v1:<t>:<eventId>:<topic>:<body>`, beside `x-ultimate-webhook-id` and `x-ultimate-webhook-topic` |
| the receiving half | `verifyWebhookSignature(request, { secret })` from `@ultimat3/http` — one format module in `@ultimat3/core`, re-exported by both |
| an endpoint URL | `https://` in production; a host resolving to a loopback, private, link-local or metadata address is refused unless `allowPrivate: true` |
| a `Retry-After` | honoured: `X_WEBHOOK_DELIVERY_THROTTLED` carries `meta.retryAfterSeconds` and the nack waits it out |
| a disabled endpoint | `X_WEBHOOK_ENDPOINT_DISABLED`; re-enabling is always the app's |
| the org | `tenant: ({ orgId }) => orgId` needs `orgId` on every enqueue, and both seams are handed it. A tenant that reads no `orgId` enqueues without one, as in 25.0.0. A payload naming no org for its tenant, or an `orgId` that is not the run's org, is `X_JOB_TENANT_MISMATCH` — terminal, dead-lettered on attempt 1. Switching a live webhook to an org tenant: drain its queue first, or re-enqueue what dead-letters with its `orgId` |
| the ledger | `memoryWebhookLedger()` in dev; `postgresWebhookLedger({ executor })` for a fleet (`As of 2026-12`) — `x_webhook_attempts` (a row per attempt) and `x_webhook_endpoints` (the consecutive-failure count and the disable verdict), shared by every replica and surviving a restart. Retention is the app's: schedule `ledger.prune(olderThanMs)` from a `task()`; `ledger.enable(endpointId, { tenant })` re-enables a repaired endpoint — the tenant it was delivered under, `tenant: undefined` for a `tenant: 'none'` one. `WebhookLedger` stays a seam: the reference app's `apps/web/app/webhooks/ledger.ts` is one over its own `webhook_deliveries` |
| the attempt deadline | `timeout:` bounds one attempt and the request inside it — there is no second per-request timeout. Declare it: with none, an endpoint that accepts and never answers holds a worker slot for about five minutes per attempt. The first delivery warns (`webhook.no_timeout`, `As of 2026-12`); the next major sets a default |

Full contract, every rule with its reason: [`packages/jobs/README.md` § Outbound webhooks](https://github.com/developerz-ai/ultimate/blob/main/packages/jobs/README.md#outbound-webhooks-are-jobs-too).

## Inbound webhooks

**An inbound webhook is a job too: `webhookReceiver()` is a factory over `job()`, the twin of
`webhook()`, plus the plain route that feeds it.** The route reads the exact bytes, asks your
`verify`, enqueues the payload `verify` read out of them, and only then answers
`200 { ok: true, eventId, deduped }`. `handle` runs as the job's body and receives that payload: it
never re-verifies, so a retry past a vendor's 5-minute window is not refused. No vendor verifier
ships: `verify` is your function — written by hand over `verifyBodyHmac` from `@ultimat3/http`, or
built by one of the two scheme helpers below (`packages/jobs/src/webhook-receiver.ts`). It is the one door for a vendor's webhook. A pinned
action (`http.path`) answers 400/422 from its schema before the signature is checked, and refuses
XML, `octet-stream` and no content type.

```ts
// apps/web/app/billing/jobs/billing-events.ts — declaring it is its registration
import { verifyBodyHmac } from '@ultimat3/http';
import { t, webhookReceiver } from '@ultimat3/jobs';

const Event = t.object({ id: t.string, type: t.string });

export const billingEvents = webhookReceiver({
  name: 'billing.events',            // required: a durable queue key, and the route's webhook.<name>
  path: '/hooks/billing/:account',   // absolute, may hold :param; never under /api or /_x
  tenant: 'none',                    // or ({ orgId }) => orgId
  verify: (inbound) => {             // { bytes, headers, params, url, request() } — nothing parsed
    const { text } = verifyBodyHmac({
      bytes: inbound.bytes,
      secret: [Bun.env['BILLING_SECRET'] ?? '', Bun.env['BILLING_SECRET_OLD'] ?? ''],
      given: inbound.headers.get('x-billing-signature'),
      encoding: 'hex',               // or 'base64'
      prefix: 'sha256=',
    });
    const event = Event.parse(JSON.parse(text ?? ''), 'billing event'); // catch both: see below
    return { eventId: event.id, payload: event };   // the id from the SIGNED bytes — or { answer }
  },
  handle: async ({ eventId, payload }) => { /* the work; at least once per eventId */ },
});
```

List it in `defineApi({ jobs })` like any job. Both boots mount every declared receiver's routes
beside `runtime.routes` — no second list, and one also named in `runtime.ts` is mounted once.

| Fact | Rule |
|---|---|
| the door | a plain `Route`, `meta: { name: 'webhook.<name>', auth: 'public' }`, `rateLimit` passed through. `x routes --json` lists it with `primitive: null`. No content type required, no body parsed before `verify` |
| a refusal | `verify` throws: `X_WEBHOOK_SIGNATURE_INVALID` / `_STALE` (401), nothing queued. An empty or unset secret, or one empty entry in a rotation list, is `X_CONFIG_INVALID` |
| the event id | the dedupe key, so read it from VERIFIED data — `verifyBodyHmac(...).text`, or a header the mac covers. An unsigned header lets one captured signature replay forever under fresh ids. 1–256 printable ASCII characters, else `X_WEBHOOK_EVENT_ID_INVALID` (422, never echoed) |
| parsing in `verify` | catch it and throw your own code naming no content: Bun's `JSON.parse` message quotes the token it stopped at, a piece of the body, into the log and the response |
| a challenge | `verify` answers `{ answer: Response }` (a subscription confirm), nothing queued. `handshake(inbound)` mounts `GET` on the same path; unset, no `GET` route exists |
| the body cap | `maxBytes`, default `DEFAULT_WEBHOOK_BODY_LIMIT` (1 MiB), enforced while the body streams: over is `X_BODY_INVALID` naming `maxBytes` |
| the ack | never before the durable row: an enqueue failure is `503` + `Retry-After: 30`, `X_WEBHOOK_RECEIVER_UNAVAILABLE`, and the vendor redelivers |
| dedupe | a redelivery while the job is live answers `deduped: true`. After it settles, `handle` runs again with the same `eventId` — **at least once**; the seen-set is your table |
| the stored payload | JSON, `.sensitive()`, so `x jobs show` prints `[redacted]`. Kept in `x_jobs` until `jobs.doneRetentionMs` / `jobs.deadRetentionMs` ([Configuration](Configuration)); evidence kept longer is stored by `handle` |
| a declaration fault | `X_WEBHOOK_RECEIVER_INVALID` at `webhookReceiver()`: a relative path, one under `/api` or `/_x`, a missing `verify`/`handle`, a non-function `handshake`, a bad `maxBytes` |
| `mail/events` | `verify` calls `ses.receive(inbound.request())` — a fresh `Request` over the bytes — and returns its events as the payload ([Mail](Mail)) |

Worked example: the reference app's `apps/web/app/webhooks/jobs/billing-events-receiver.ts`.

### Signature schemes — `standardWebhooks()`, `hmacSignature()`

**A scheme helper returns a `verify`; the event is still yours** (`As of 2026-12`). Order: the mac in
constant time under every secret of a rotation list, then the window — so `X_WEBHOOK_SIGNATURE_STALE`
always means authentic, timestamped outside the allowed clock skew (too old or too far ahead) — then your `event` mapping of the `SignedDelivery` (`bytes`, strict
UTF-8 `text`, `json`, `timestampSeconds`, `id`) to `{ eventId, orgId?, topic?, payload }`.

```ts
import type { WebhookInbound } from '@ultimat3/jobs';
import { hmacSignature, standardWebhooks, webhookReceiver } from '@ultimat3/jobs';

declare function deliveryIdOf(json: unknown): string;

export const partnerEvents = webhookReceiver({
  name: 'partner.events',
  path: '/hooks/partner',
  tenant: 'none',
  // webhook-id / webhook-timestamp / webhook-signature `v1,<base64>`; default eventId = the SIGNED id.
  // Per delivery: an unset secret refuses THIS route's requests, never the import.
  verify: (inbound) =>
    standardWebhooks({ secret: [Bun.env['PARTNER_WEBHOOK_SECRET'] ?? ''] })(inbound),
  handle: async ({ payload }) => payload,
});

// GitHub: X-Hub-Signature-256 = sha256=<hex HMAC-SHA256(body)>.
export const githubVerify = (inbound: WebhookInbound) =>
  hmacSignature({
    header: 'x-hub-signature-256',
    secret: Bun.env['GITHUB_WEBHOOK_SECRET'] ?? '',
    algorithm: 'sha256',
    encoding: 'hex',
    prefix: 'sha256=',
    event: ({ json, text }) => ({ eventId: deliveryIdOf(json), payload: text }),
  })(inbound);
```

| Helper | Reads | Notes |
|---|---|---|
| `standardWebhooks({ secret, headerNames?, toleranceSeconds?, event? })` | the [Standard Webhooks](https://www.standardwebhooks.com) symmetric `v1`: HMAC-SHA256 over `<id>.<timestamp>.<body>`, key the base64 after `whsec_` | default `event`: `eventId` the signed `webhook-id`, `payload` the JSON body, `topic` its `type`. Svix senders: `headerNames: { id: 'svix-id', timestamp: 'svix-timestamp', signature: 'svix-signature' }`. Asymmetric `v2a` is not shipped. Window 300 s, fractions allowed |
| `hmacSignature({ header, secret, algorithm, encoding, prefix?, timestampHeader?, toleranceSeconds?, signedFrame?, event })` | one mac header, `sha1`/`sha256`, `hex`/`base64`; the prefix compared, never stripped | `event` required — no vendor's meaning ships. A signed timestamp: `timestampHeader`, content `<before><timestamp><between><body>` from `signedFrame`, default `{ before: '', between: '.' }` (Slack: `{ before: 'v0:', between: ':' }`) — the verifier places the timestamp, so none is left unsigned. `toleranceSeconds` with no `timestampHeader`: `X_CONFIG_INVALID` |

A bad signature is `X_WEBHOOK_SIGNATURE_INVALID` (401); a secret that cannot key a mac, or an empty
one in a rotation list, is `X_CONFIG_INVALID` where the helper is written. Full contract:
[`packages/jobs/README.md` § Signature schemes](https://github.com/developerz-ai/ultimate/blob/main/packages/jobs/README.md#signature-schemes-standardwebhooks-hmacsignature).

Codes: `X_WEBHOOK_ENDPOINT_UNKNOWN`, `X_WEBHOOK_ENDPOINT_INVALID`, `X_WEBHOOK_ENDPOINT_DISABLED`,
`X_WEBHOOK_EVENT_UNKNOWN`, `X_WEBHOOK_EVENT_INVALID`, `X_WEBHOOK_DELIVERY_FAILED`,
`X_WEBHOOK_DELIVERY_THROTTLED`, `X_WEBHOOK_DELIVERY_REJECTED` ([Error codes](Error-Codes)).

## Double-entry postings — `ledger()`

`ledger({ name, tenant, book })` is a factory over `job()`. Input: `{ key, entries: [{ account, amount: Money }], orgId? }`. The run refuses anything that is not balanced Money before a line is written, then writes every line in ONE durable step through the app's `LedgerBook`. No provider, account plan or currency policy ships (axiom 8). `As of 2026-11-09`.

| Rule | Code |
|---|---|
| each currency's entries sum to zero on their own (an FX posting balances its EUR legs and its USD legs separately) | `X_LEDGER_UNBALANCED` (422, terminal) |
| integer `minor`, an ISO 4217 currency, one `scale` per currency, a non-blank account, two entries or more | `X_LEDGER_ENTRY_INVALID` (422, terminal) |
| idempotent by key: the live key is `<name>:<key>`; `entityLedgerBook` is one `insert … on conflict (posting_key, line) do nothing`. A replay of the same lines writes 0 | — |
| the key is already stored with OTHER lines — another count, another line | `X_LEDGER_POSTING_CONFLICT` (409, terminal); nothing is written, because the new lines beside the stored ones would unbalance the book |
| `assertBalancedPosting(posting)` | the enqueuing action refuses at the request |

A provider's payment webhook is a `webhookReceiver()` whose `handle` enqueues the posting keyed by the provider's id: the receiver dedupes the delivery, the ledger dedupes the posting.

```ts
import type { LedgerBook } from '@ultimat3/jobs';
import { ledger, webhookReceiver } from '@ultimat3/jobs';

declare const book: LedgerBook; // entityLedgerBook({ driver, entity: ledgerLines }) in an app
declare function verifyPayment(bytes: Uint8Array, signature: string | null): {
  id: string;
  amountMinor: number;
  currency: string;
};

export const postPayment = ledger({ name: 'payments.post', tenant: 'none', book: () => book });

export const paymentEvents = webhookReceiver({
  name: 'payments.events',
  path: '/hooks/payments',
  tenant: 'none',
  verify: (inbound) => {
    const event = verifyPayment(inbound.bytes, inbound.headers.get('x-signature'));
    return { eventId: event.id, payload: event };
  },
  handle: async ({ eventId, payload, step }) => {
    const { amountMinor, currency } = payload as { amountMinor: number; currency: string };
    await step.run('post', () =>
      postPayment.enqueue({
        key: eventId,
        entries: [
          { account: 'cash', amount: { minor: amountMinor, currency } },
          { account: 'revenue', amount: { minor: -amountMinor, currency } },
        ],
      }),
    );
  },
});
```

## Driver interface

One interface. **Job code never changes.** Step persistence hangs off the same object (`steps`), so it is identical on every implementation. It is the `jobs` adapter port: the interface is on `@ultimat3/jobs/adapter`, `memoryJobDriver` is the driver to copy, `behavesLike(jobDriverConformance, () => yourDriver())` proves one, and `jobs:` in `apps/<app>/runtime.ts` wires it — [Adapters](Adapters#jobs). The bus `step.waitForEvent` resumes from (`eventBus`) and the store behind the outbox (`outboxStore`) are two more ports, swapped the same way and no other: [Adapters](Adapters#eventbus), [Adapters](Adapters#outboxstore).

```ts
import { type BackfillLedger, type ClaimedJob, type ClaimOptions, type EnqueueRequest, type EnqueueResult, type JobIntrospection, type JobTally, type LeaseStore, type NackOptions, type QueueStats, type StepStore } from '@ultimat3/jobs';
import { type HeartbeatOptions, type StepAlong } from '@ultimat3/jobs/adapter';

export interface JobDriver {
  readonly name: string;
  /** Step persistence lives with the queue: one store, one transaction boundary. */
  readonly steps: StepStore;
  enqueue(request: EnqueueRequest): Promise<EnqueueResult>;
  /** All of them in one write, answered in order. `along` is a step to put in that write; a driver may ignore it. */
  enqueueMany(requests: readonly EnqueueRequest[], along?: StepAlong): Promise<readonly EnqueueResult[]>;
  claim(options: ClaimOptions): Promise<readonly ClaimedJob[]>;
  /** Both settles are fenced on the CLAIMER and answer whether they landed. */
  ack(jobId: string, by: { workerId: string; durationMs?: number }): Promise<boolean>;
  nack(jobId: string, options: NackOptions): Promise<boolean>;
  heartbeat(jobId: string, options: HeartbeatOptions): Promise<boolean>;
  stats(): Promise<readonly QueueStats[]>;
  /** The `x_backfills` ledger, when the driver ships one. `postgres` and `memory` do. */
  readonly backfills?: BackfillLedger;
  /** Fleet-wide slot counting — the only thing that can enforce `concurrency` across replicas. */
  readonly leases?: LeaseStore;
  readonly introspect?: JobIntrospection;
  /** What became of these jobs, in one call: what `jobBatch` waits on. Redis asks 1,000 ids at a time. */
  tally?(ids: readonly string[]): Promise<JobTally>;
  /** The row an enqueue of each would answer instead of adding one: what `jobBatch` asks before it sends. */
  holderIds?(requests: readonly EnqueueRequest[]): Promise<readonly (string | undefined)[]>;
  /** Which of these wait behind a run a cancel is undoing, with no row yet: `jobBatch` waits for them. */
  behind?(name: string, ids: readonly string[]): Promise<readonly string[]>;
  close?(): Promise<void>;
}
```

Five of the seven optional members degrade rather than refuse, and `jobBatch` refuses a driver with no `tally` before it sends anything: no `introspect` is `x jobs list` with nothing to list, no `backfills` is a `backfill()` pass that runs with no bookkeeping, no `holderIds` is a batch that learns only from the send which jobs were queued already, no `behind` is one that waits a day at most for a job behind a cancelled run, and no `close` is a driver holding nothing to hand back.

**`leases` refuses at the worker's boot.** The in-process limiter is a fast path over one heap and is multiplied by the replica count, so a driver with no `LeaseStore` can only hold `concurrency.limit` per process. `jobWorker().start()` therefore **throws `X_JOB_CONCURRENCY_UNENFORCEABLE`**, naming every registered job that declared `concurrency`, rather than logging a cap it cannot keep. `postgres` ships one; a driver you write yourself needs one before any job in the tree may declare `concurrency`.

Three implementations ship, `As of 2026-11-18`: `postgresJobDriver()`, `redisJobDriver()` (from `@ultimat3/jobs/redis`, since 2026-10) and `memoryJobDriver()`. **NATS is not a jobs driver**; it stays the realtime fanout transport. 25.0.0 deleted the all-throw `createNatsDriver` and Redis stubs, whose every method raised `X_NOT_IMPLEMENTED` — an app could typecheck against a driver that could not enqueue a job. `redisJobDriver()` is a later, working implementation, not that stub.

| Driver | Status `As of 2026-11-18` | When | Trade-off |
|---|---|---|---|
| `postgres` (default) | **shipped** | always, up to ~thousands of jobs/sec. `x dev` runs it too, against the embedded PGlite | outbox is free (same DB, same tx); `SELECT ... FOR UPDATE SKIP LOCKED` claiming; zero extra infra |
| `redis` | **shipped** | a queue off the database, `jobs: redisJobDriver()` | one Lua script per operation; no `introspect`, `backfills` or `leases`, so a job declaring `concurrency` refuses `jobWorker().start()` (`X_JOB_CONCURRENCY_UNENFORCEABLE`); the outbox still stages in Postgres. `As of 2026-11-19`: failed, dead and expired rows, their steps and debounce fences expire after `deadTtlMs` (default 90 days, pg's `jobs.deadRetentionMs`; `redisJobDriver({ deadTtlMs: 0 })` keeps them forever), and with no `clock` injected every lease, retry, settle debt and gauge is measured on the Redis server's clock (`TIME`), as pg's `now()` — skewed pods can no longer both hold one job |
| `memory` | **shipped**; there is no config value for any driver | tests and fixtures, through `memoryJobDriver()` | in-process; nothing survives a restart — which is why it was never a safe drain target. Installed outside development and test it is accepted in 33.x and logged at every boot as `jobs.driver.in-process` (`As of 2026-12`); the next major refuses it. A test takes one for itself: `swapAdapter('jobs', memoryJobDriver())` |

**There is no `jobs.driver`, and 5.0.0 is where it went.** It accepted `'postgres' | 'redis' | 'nats'` and had **no reader anywhere** — boot always built `postgresJobDriver`, stated in [`packages/jobs/src/driver.ts`](https://github.com/developerz-ai/ultimate/blob/main/packages/jobs/src/driver.ts)'s own header. So setting it to `redis` changed nothing at all and you silently got Postgres, which is the more dangerous behaviour because nothing reports it. From 5.0.0 to 24.x a stale key still rode through untyped; **25.0.0 refuses it** at `defineConfig`, naming the driver seam. Deleting it from `app.config.ts` is the whole of the upgrade.

**The seam that does work is `jobs:` in `export const runtime = { … }`** (`apps/<app>/runtime.ts`; 31.0.0 deleted `setJobDriver`) — swap the driver, zero job-code change, which is what the interface buys; a test swaps one for itself with `await swapAdapter('jobs', driver)` from `@ultimat3/testing`. Every swappable backend works this way: [Adapters](Adapters). `redisJobDriver()` is the second durable driver (`As of 2026-10`, #710): `jobs: redisJobDriver()` on core's `redisClient()` — while Redis is down an `enqueue` is `X_DRIVER_UNAVAILABLE` at once, never a wait — imported from `@ultimat3/jobs/redis`, held to the same conformance suite as Postgres, without the operator surface (`x jobs show`, `retry`, `cancel`), backfill bookkeeping or fleet-wide `concurrency` — [`packages/jobs/README.md`](https://github.com/developerz-ai/ultimate/blob/main/packages/jobs/README.md#drivers) has the table. There is no NATS jobs driver.

**`x jobs` has no `drain`, `As of 2026-11-15`.** It was planned from 25.0.0 and left the registry ([Known gaps](Known-Gaps#open-by-decision)): moving in-flight rows between drivers is a migration no command owns. To stop a queue for maintenance, `x jobs pause <queue>` (a queue the app does not serve is refused `X_CLI_BAD_FLAG` with the nearest name, `As of 2026-11-19` — before, a typo paused nothing and reported success), then `x jobs list --queue <queue> --state running --json` until it is empty. Its two former `--to` values, `redis` and `nats`, were all-throw stubs — until 2026-10 a drain leased the whole pending batch for five minutes, failed every enqueue and nacked it back, nothing moved, and no worker could claim those jobs meanwhile. 25.0.0 deleted the stubs and the unreachable drain body. A drain that returns is new code, and owes the lesson of `--to memory`, a target until 2026-09: `memoryJobDriver()` is a `Map` inside the command's own process, so the drain enqueued each job into it, acked the durable row off the source, printed `ok: true`, and lost every copy when the command exited.

So the framework ships no cross-driver migration procedure: moving queued jobs from one driver to another is the application's to do.

## Dead letter

| Stage | Behavior |
|---|---|
| Attempt `n` fails | the driver's `nack(jobId, { delayMs, … })`, the delay a jittered backoff per `retry.backoff` |
| Attempts exhausted | row moves to dead-letter carrying the full step trace and the serialized error |
| Inspect | `x jobs show <id> --json` — step results, executions per step, next retry, the failing error |
| Replay | `x jobs retry <id>` — resumes **from the failed step**, completed steps replay from storage |
| Stop one | `x jobs cancel <id> --reason "<why>" --json` — exit 0 means it is genuinely stopped; a finished job or a driver that cannot cancel raises `X_JOB_NOT_CANCELLABLE` |
| Bulk | **not shipped.** `retry` and `cancel` each take one id positional; there is no `--failed-since` and no queue-wide replay. List first (`x jobs list --state dead --queue integrations --json`), then loop over the ids |

Draining a worker mid-job does **not** finish the current step (`As of 2026-09-07`). On SIGTERM the worker aborts each held job's `ctx.signal` with `X_DRAINING`; a body that reads it — `outbound()` from `@ultimat3/core/outbound` (it reads `ctx.signal` itself), `fetch(url, { signal: ctx.signal })`, `throwIfAborted(ctx)` between steps — is **interrupted**: the attempt is uncounted, the lease is released, and the job goes straight back to the ready bucket for the worker replacing this one. That worker resumes from the last step that **completed** — persisted steps replay from storage, the step cut short runs again from its start, and past the abort `step.run` refuses to write (`X_ABORTED`), so a half-finished step is never recorded as done. A body that ignores the signal runs until the drain deadline and is abandoned there: its lease lapses, the queue redelivers it, and the attempt is counted. Only a manual `worker.stop()` waits for the work it holds. Plan a deploy for the interruption, not for the step: keep steps short and idempotent, and pass `ctx.signal` to every outbound call.

## Observability

| Surface | Contents |
|---|---|
| `/_x` dev panel | queue depth per queue, in-flight, failed, step timeline per job, and the whole `x_backfills` ledger with a live count |
| `x jobs list --json` | one row per job: state, queue, attempts, `runAt`, idempotency key — plus the `backfill()` passes **in flight**, with rows so far and cursor |
| `x jobs show <id> --json` | machine-readable state, step results, next retry, dead-letter reason, and this run's ledger row under `backfill` when the job is a backfill |
| `x db backfill --list --json` | the whole ledger: one row per pass, newest first → [CLI reference](CLI-Reference-Data#x-db) |
| MCP dev tools | `jobs.inspect` (definitions, retry policy, steps) and `queue.depth` (pending/running/failed per queue) — scope `dev:read`, never reachable in `ROLE=web` |
| OpenTelemetry | one span per job, one child span per step, trace linked to the enqueuing request |
| Metrics | `queue_depth{queue}`, `queue_demand{queue}` (what the worker HPA reads), `jobs_total{queue,outcome}`, `jobs_retried_total{job,code}` (one per retried attempt; `code` is the thrown `X_*`, or `uncoded`), `job_leases_lost_total{queue}` → [Observability](Observability) |
| Loop failures | a database restart fails every tick: one line opens the streak, one closes it with the count — `jobs.scheduler.tick-failed` / `-recovered`, `jobs.worker.tick-failed` / `-recovered`, `jobs.outbox.tick-failed` / `-recovered` |

Every command supports `--json`. See [CLI reference](CLI-Reference).

**A lease that lapses is reported, never swallowed.** A worker renews the visibility window every `heartbeatIntervalMs` (default a third of the window) for as long as a job runs. One failed renewal is `jobs.heartbeat.failed` at `warn` — the window still has room for the next. A whole window with none landing is `jobs.lease.lost` at `error` plus one point on `job_leases_lost_total{queue}`: the queue is now free to hand that job to another worker while this one is still running it, which is at-least-once becoming exactly-twice. Alert on any non-zero rate. The window is measured from the last renewal that **landed**, on the worker's own clock, so a `heartbeat` that hangs is caught the same as one that rejects.

**A body renews its own lease when the timer cannot.** `run({ lease })` hands the attempt's lease: `await lease.renew()` renews now and answers whether the attempt still holds the row (`false` once it is lost or the attempt's settle is sent) — call it between the chunks of a section longer than the visibility timeout, where the heartbeat timer cannot fire — `lease.lost()` answers whether it was lost, and `lease.signal` aborts when it is or when the attempt settles. It is this attempt's, and ends with it: a lock that must outlive one job is [`withLock()`](#a-lock--withlock). `As of 2026-11-12`.

## Errors

| Code | Cause | Fix |
|---|---|---|
| `X_IDEMPOTENCY_REQUIRED` | a `job` declaration omits `idempotencyKey` | add `idempotencyKey: (input) => …` derived from `input` only |
| `X_STEP_DUPLICATE` | two `step.run` calls share a name in one `run` | rename one step; step names are the persistence key |
| `X_JOB_MAX_ATTEMPTS` | the job exhausted its retries and was dead-lettered | `x jobs show <id> --json`, then `x jobs retry <id>` — only a dead, cancelled, failed or done job can be requeued (`X_JOB_NOT_REQUEUEABLE` otherwise) |
| `X_JOB_DECLARATION_INVALID` | a `job()` declaration lacks fields every job declares — the cause names each | add the fields the fix lists |
| `X_IDEMPOTENCY_CONFLICT` | same key, different payload, or still in flight | fresh key for a different payload; otherwise retry after the first settles |
| `X_JOB_BACKLOG_FULL` | an enqueue past the job's declared `maxPending` — its queue already holds that many rows waiting to run. A 429 | `x jobs list --queue <queue> --json` for the depth; retry after a backoff, add workers for the queue, or raise `maxPending` |
| `X_STEP_OUTPUT_TOO_LARGE` | a `step.run` output past the job's `stepOutputMax` bytes of JSON (default 256 KiB) — terminal, nothing stored | persist the payload and return its key from the step; or raise `job({ stepOutputMax })` |
| `X_DRAINING` | the worker holding the job received SIGTERM — it is the reason on `ctx.signal`, and a body that unwinds on it is `interrupted` with the attempt uncounted | none — the job goes straight back to the queue and another worker claims it. Pass `ctx.signal` to outbound calls and `throwIfAborted(ctx)` between steps, so the body unwinds inside the drain budget instead of being killed at it |
| `X_FORBIDDEN` | the job's actor fails the originating action's policy | grant the permission, or enqueue as a system actor |
| `X_NOT_IMPLEMENTED` | introspection or the operator surface reached a driver with no `introspect` — a hand-rolled one | drop the `jobs:` field from `apps/<app>/runtime.ts` so the boot installs `postgresJobDriver()`, or `installJobDriver(memoryJobDriver())` from `@ultimat3/jobs/adapter` in a test. There is no config line to edit: `jobs.driver` was deleted in 5.0.0 because it never had a reader |

Full index: [Error codes](Error-Codes). Verbatim error shapes live in each package's `src/errors.ts`.

## Testing

`x test job` — cloned DB + frozen clock.

```ts
// job test — the step guarantee, not the happy path
import type { JobHandle } from '@ultimat3/jobs';
import type { AnyMailDefinition } from '@ultimat3/mail';
import { expect, jobTest } from '@ultimat3/testing';

declare const nudgeEmail: AnyMailDefinition;
declare const onboardOrg: JobHandle<{ orgId: string }>;
declare const orgId: string;

jobTest('a resumed run replays its steps, and a mail blip retries the mail job', async ({
  clock,
  mail,
  runJobs,
}) => {
  mail.failOnce(nudgeEmail);
  await runJobs(onboardOrg, { orgId });
  clock.advance('3d');
  const resumed = await runJobs.drain();
  expect(resumed.steps['provision']?.executions).toBe(1);    // replayed from storage
  expect(resumed.steps['nudge']?.executions).toBe(1);
  expect(mail.outbox()).toHaveLength(1);                  // the nudge's send was refused

  clock.advance('1h');
  const retried = await runJobs.drain();
  expect(mail.outbox()).toHaveLength(2);                  // the mail job's retry lands
  expect(retried.steps['nudge']?.executions).toBe(1);        // and the step never ran again
});
```

Asserted by the runner: step replay, idempotency-key dedupe, retry/backoff, concurrency and rate limits, outbox atomicity on rollback. `clock.advance` drives `step.sleep` — never assert on wall-clock time. See [Testing](Testing).

What a crash does to a job is asked by `crashProof(job, input)` — killed at every step boundary, a double effect is `X_JOB_CRASH_DIVERGED` — and what a race does by `simulateJobs({ jobs, workers, invariant })`, seeded. See [Testing](Testing#a-job-killed-at-every-boundary-and-raced-from-a-seed).

## Rules

- Never assume a job runs once. Assume at-least-once. A `backfill()`'s `handle` is the same rule one level down: it runs *before* its checkpoint lands, so an attempt cancelled between the two hands that page to the next one — write through `upsertAll` with `onMatch: 'nothing'`, an `updateAll` whose predicate stops matching or a statement whose second run changes nothing.
- At-least-once has two JS-shaped edges. A body that ignores `ctx.signal` keeps running past a lost fleet slot, so `concurrency` is exceeded until it returns. A synchronous step that blocks the event loop longer than the 30 s visibility timeout starves the heartbeat: the lease lapses and another worker runs the job again. Await I/O, honour `signal`, split CPU work into steps, and `await lease.renew()` between chunks.
- Never put durable business state only in the payload.
- Never do slow work inline in an action — enqueue a job.
- A job never renders, redirects, or reads headers. Actor and tenant come from `ctx`.
- One `step.run` per externally-visible side effect. A step that does two things cannot be retried.
- Cron never contains a handler body — that is a [scheduled task](Scheduled-Tasks) enqueuing a job. A job only its own cron fires is one `cronJob()` declaration: the job, with the task as its `.schedule` ([Scheduled tasks](Scheduled-Tasks#a-job-on-its-own-cron--cronjob)).
