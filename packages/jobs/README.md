# @ultimat3/jobs ⚙️

Durable background work. Steps that replay, a transactional outbox, and one driver interface so
a job's code never names a backend.

`bun add @ultimat3/jobs` · guide: [Jobs And Workflows](https://github.com/developerz-ai/ultimate/wiki/Jobs-And-Workflows)

```ts
import { job, t } from '@ultimat3/jobs';
import { type AnyMailDefinition } from '@ultimat3/mail';

declare module '@ultimat3/core' {
  interface CtxServices {
    readonly orgs: {
      provision(id: string): Promise<{ id: string; name: string }>;
      byId(id: string): Promise<{ id: string; name: string }>;
    };
    readonly mail: { send(mail: unknown, to: unknown): Promise<void> };
  }
}

declare const welcomeEmail: AnyMailDefinition;
declare const nudgeEmail: AnyMailDefinition;

export const onboardOrg = job({
  input: t.object({ orgId: t.uuid }),
  idempotencyKey: ({ orgId }) => `onboard:${orgId}`,   // REQUIRED by the type
  tenant: ({ orgId }) => orgId,                       // REQUIRED by the type — or tenant: 'none'
  retry: { attempts: 5, backoff: 'exponential' },
  async run({ input, step, ctx }) {
    const org = await step.run('provision', () => ctx.orgs.provision(input.orgId));
    await step.run('welcome-email', () => ctx.mail.send(welcomeEmail, org));
    await step.sleep('3d');
    await step.run('nudge', () => ctx.mail.send(nudgeEmail, org));
  },
});
```

`welcome-email` fails? Attempt 2 replays `provision` **from storage** and re-sends only the
email. The 3-day sleep does not hold a process: the run suspends and the queue redelivers it.

## The handle is the surface

```ts
import { type JobHandle, type TaskHandle } from '@ultimat3/jobs';
import { type Ctx } from '@ultimat3/core';

declare const orgId: string;
declare const nightlyDigest: TaskHandle;
declare const onboardOrg: JobHandle<{ orgId: string }>;
declare const ctx: Ctx;

await onboardOrg.enqueue({ orgId });              // joins the ambient transaction
await onboardOrg.as(ctx.actor, { orgId });        // same, tenantId stamped from the actor
onboardOrg.describe();                            // the manifest row for this job
await nightlyDigest.enqueue();                    // fire a task's entries now
nightlyDigest.describe();                         // { kind: 'task', cron, tz, jobs, … }
```

| Member | On | Behaviour |
|---|---|---|
| `enqueue(input, options?)` | `JobHandle` | queues through `jobsFacade()`; joins the caller's `tx` when the outbox is installed. Answers `{ id, runId, deduped }` — the job's own ids on every path, staged or direct. `options.runId` names the run of a job this call creates. Name an id once: a run's completed steps are kept under it, and a later job given the same id replays them. An edit that takes a started run's place, and an enqueue after a cancel, run under an id of their own whatever they name ([debounce](#debounce-expiry-back-pressure-and-the-bodys-lease)) |
| `enqueueMany(inputs, options?)` | `JobHandle` | many of one job: one round trip per 1,000 inputs (a statement on Postgres, a script on Redis) on the same path `enqueue` takes, answered in input order. At most `MAX_ENQUEUE_BATCH` (10,000, else `X_JOB_ENQUEUE_BATCH_TOO_LARGE`); `EnqueueManyOptions` is `EnqueueOptions` without `runId`, `onConflict` or `expiresAt`. A loop of `enqueue` is `X_N_PLUS_ONE_WRITE`, whose fix names this call. `JobDriver.enqueueMany` is required of every driver (it opens with `assertEnqueueMany`: `onConflict: 'error'` or `'replace'` and `expiresAt` are refused in a batch); `OutboxStore.stageMany` / `markPublishedMany` are optional: absent, the facade and the relay loop |
| `as(actor, input, options?)` | `JobHandle` | enqueue on behalf of an actor — fills `tenantId` from `actor.orgId` so per-tenant limits apply |
| `describe()` | `JobHandle` | the `JobDescriptor` the manifest, `/_x` and MCP read |
| `entries()` | `TaskHandle` | the declared `[job, input]` pairs |
| `enqueue(options?)` | `TaskHandle` | fires every declared entry now, one result per entry |
| `describe()` | `TaskHandle` | `TaskDescriptor` — cron, tz, catch-up, jobs in declaration order |

## Debounce, expiry, back-pressure and the body's lease

Four mechanisms an app used to rebuild around the queue, each one field `As of 2026-11`:

| Ask | Spelling | What happens |
|---|---|---|
| debounce | `enqueue(input, { onConflict: 'replace', runAt })` | a row of the job still WAITING (`ready`/`delayed`) under the same idempotency key takes the new `input` and `runAt` in one statement per driver (`SQL_ENQUEUE_REPLACE`); a running or suspended holder is past replacing, and so is one unwinding its compensations. A waiting holder that was ever claimed (a retry in its backoff, a run a drain handed back) starts a NEW run on the same row: another `runId`, attempt 0, so no step replays the old input's result (`As of 2026-12`). That id is new even when `options.runId` names one, and `runId` answers it, but for two edits: one staged in a transaction meets its holder only after commit, and the run it then starts in another's place has the `id` that call answered; one that waits behind a `compensates: true` run is answered with that run's ids. Answered `deduped: true` with the holder's ids either way. The holder takes the newer request's `expiresAt` too, or loses its own when the newer names none. Fenced by request order (`x_jobs.debounced_id`, the request's uuidV7): a replace no newer than the input a row of the key holds — live or finished — moves nothing and starts no run, so an outbox row published again after a relay crash never puts old input back |
| expiry | `enqueue(input, { expiresAt })` | epoch ms past which the work is worthless: the claim that finds the row waiting after then settles it `failed`, `lastError` `JOB_EXPIRED` (`'expired'`), and reports it beside the burials (`ClaimOptions.onExhausted`), so its `onSettled` hears `dropped` — at least once: the claim records the debt in the same write. A start-by time: a run whose body ever started never expires, however it came back to the queue — a retry in its backoff, a drain, a lost lease. `x jobs retry` clears it. Lazy: no index, no sweep |
| back-pressure | `job({ maxPending })` | an enqueue onto a queue already holding that many `ready`/`delayed` rows is `X_JOB_BACKLOG_FULL`, a 429 (`JobBacklogFullError`); a batch that would cross it is refused whole. One capped count first (`JobDriver.backlog`), plus the rows the caller's own transaction already staged for that queue (a key staged twice counts once). An enqueue that adds no row — a dedupe, or a replace onto the key's live holder (`JobDriver.holds`, asked only once full) — is never refused. Soft across producers: concurrent ones can overshoot by their number, and committed rows the relay has not published yet are not counted. A driver without `backlog` refuses a job declaring it at enqueue (`X_INVARIANT`) |
| a long body | `run({ lease })` | `lease.renew()` renews now and answers whether the attempt still holds the row — `false` once the lease is lost or the attempt's settle is sent; `lease.lost()`; `lease.signal` aborts on either. Call `renew()` between the chunks of a section longer than the visibility timeout — the renewal timer cannot fire inside it. A lock that outlives one job is `withLock()` |

`onConflict: 'replace'` and `expiresAt` hold inside a transaction too: the staged row carries both
(`x_outbox.on_conflict`, `x_outbox.expires_at`) and the relay publishes it alone through
`driver.enqueue`, in staged order, while the plain rows around it keep batching. Neither is an
`enqueueMany` option (`assertEnqueueMany`
refuses both in a driver batch). `lease` is optional on `JobRunArgs` so a test that drives a body by
hand need not build one; the worker always supplies it.

## Fan-out per row is a job, not a task

A task's `enqueue` is **synchronous by design** — `(occurrenceMs) => [[job, input], …]` — and it
stays that way, `As of 2026-09-05`, for two reasons that are the same reason. `describe()` reads
`entries()` to project the task's job names into `x.manifest.json`, `/_x` and `x tasks show`, so an
`enqueue` that awaited a database would make the manifest an I/O operation; and a task that reads
the hosts table inside its tick is a task doing work, which the primitive's own header rules out.
So "one job per row" cannot be written in the task. It is written as **one fan-out job**:

```ts
import { job, t, task } from '@ultimat3/jobs';

declare const listHosts: () => Promise<readonly { readonly id: string }[]>;
declare const probe: (hostId: string) => Promise<void>;

// jobs/poll-host.ts — the unit of retry: one row
export const pollHost = job({
  input: t.object({ hostId: t.uuid, occurrenceMs: t.number.int() }),
  idempotencyKey: ({ hostId, occurrenceMs }) => `poll-host:${hostId}:${occurrenceMs}`,
  tenant: 'none',
  retry: { attempts: 3, backoff: 'exponential' },
  async run({ input }) {
    await probe(input.hostId);
  },
});

// jobs/poll-hosts.ts — the fan-out: list the rows, enqueue one child per row
export const pollHosts = job({
  input: t.object({ occurrenceMs: t.number.int() }),
  idempotencyKey: ({ occurrenceMs }) => `poll-hosts:${occurrenceMs}`,
  tenant: 'none',
  retry: { attempts: 3, backoff: 'exponential' },
  async run({ input, step }) {
    const hosts = await step.run('list', () => listHosts());
    for (const host of hosts) {
      // One step per child, keyed by the row: a replayed attempt re-enqueues nothing it already did.
      await step.run(`enqueue:${host.id}`, () =>
        pollHost.enqueue({ hostId: host.id, occurrenceMs: input.occurrenceMs }),
      );
    }
  },
});

// tasks/poll-fleet.ts — the tick hands its instant to ONE job
export const pollFleet = task({
  cron: '*/5 * * * *',
  tz: 'UTC',
  enqueue: (occurrenceMs) => [[pollHosts, { occurrenceMs }]],
});
```

| Piece | Why it is this piece |
|---|---|
| the task enqueues one job | the tick stays cheap and deterministic; `describe()` names `pollHosts` and nothing else |
| the fan-out is a `job` | it reads the database, so it gets a queue row, retries, a trace and `x jobs show` — a task gets none of those |
| one `step.run` per child | at-least-once delivery would otherwise enqueue every child again on a replay; the step's name is the row's id, so the second attempt skips the ones that landed |
| the child is its own `job` | retry, concurrency and the dead-letter path are per row — one host being down must not retry the other forty. `webhook()` is the same shape: one event, one endpoint, one job |
| the child's `idempotencyKey` carries `occurrenceMs` | the same row for the same tick is one row in the queue however many times the fan-out replays |

`webhook()` below is this pattern shipped as a factory; a fleet poll, a per-tenant digest and a
per-subscriber notification are the same three files with different names.

### One job per org, from a schedule

The per-tenant form of the same fan-out, and the three things it has to say that the untenanted one
does not: the schedule belongs to **no** org, listing the orgs is a read **across** tenants, and
each child runs **as** its org.

```ts
import { serviceActor, withChildContext } from '@ultimat3/core';
import { CROSS_TENANT_SCOPE, crossTenant } from '@ultimat3/entity';
import { cronJob, job, t } from '@ultimat3/jobs';

// A read over a tenant-scoped table — `db.orgs.orderBy('id').inBatches(500)`, collected to ids.
declare const listOrgIds: () => Promise<readonly string[]>;
declare const sendDigest: (orgId: string) => Promise<void>;

// The scheduler is no org's actor, so it names itself and holds the one scope `crossTenant()` asks.
const digestScheduler = serviceActor({ id: 'digest-scheduler', scopes: [CROSS_TENANT_SCOPE] });

// jobs/org-digest.ts — the unit of retry: one org, and the run acts AS that org
export const orgDigest = job({
  input: t.object({ orgId: t.uuid, occurrenceMs: t.number.int() }),
  idempotencyKey: ({ orgId, occurrenceMs }) => `org-digest:${orgId}:${occurrenceMs}`,
  tenant: ({ orgId }) => orgId,
  retry: { attempts: 3, backoff: 'exponential' },
  async run({ input }) {
    await sendDigest(input.orgId);
  },
});

// jobs/org-digests.ts — the schedule and the fan-out, one declaration
export const orgDigests = cronJob({
  name: 'orgDigests',
  cron: '0 6 * * *',
  tz: 'UTC',
  input: t.object({ occurrenceMs: t.number.int() }),
  payload: (occurrenceMs) => ({ occurrenceMs }),
  idempotencyKey: ({ occurrenceMs }) => `org-digests:${occurrenceMs}`,
  tenant: 'none',
  retry: { attempts: 3, backoff: 'exponential' },
  async run({ input, step }) {
    const orgIds = await step.run('list', () =>
      withChildContext({ actor: digestScheduler }, () =>
        crossTenant('the daily digest queues one job per org, so listing them spans every org', () =>
          listOrgIds(),
        ),
      ),
    );
    for (const orgId of orgIds) {
      await step.run(`enqueue:${orgId}`, () =>
        orgDigest.enqueue({ orgId, occurrenceMs: input.occurrenceMs }),
      );
    }
  },
});
```

| Piece | Why it is this piece |
|---|---|
| `tenant: 'none'` on the cron job | a schedule has no org; its body carries none, so a tenant-scoped read in it is `X_TENANCY_ACTOR_ORG_REQUIRED` until it says it spans tenants |
| `serviceActor({ scopes: [CROSS_TENANT_SCOPE] })` | `crossTenant()` proves `tenancy:cross` on the actor in scope and a job's own actor does not hold it (`X_TENANCY_CROSS_DENIED`). The sweep names itself, once, at module scope |
| `withChildContext`, not a new context | the run's `requestId` and trace carry through, so the one cross-tenant read is auditable back to the occurrence that asked for it |
| `crossTenant()` around the LIST only | the enqueues need none: the cron job's actor has no org, so there is nothing for the payload's org to contradict |
| `tenant: ({ orgId }) => orgId` on the child | each row is queued under the org its payload names and `executeJob` installs that org's actor: every read and write in `sendDigest` is scoped to it, and two orgs' identical keys are two jobs |

### Waiting for them: `jobBatch()`

A line of a job's body that sends one `child` job per input, parks the run until the last of them has
ended, and answers how. `As of 2026-12`.

```ts
import { job, jobBatch, t } from '@ultimat3/jobs';

declare function tellOps(text: string): Promise<void>;
/** The app's own `UltimateError`, its code registered. */
declare const HostDown: new (at: { host: string; status: number }) => Error;

export const pollHost = job({
  input: t.object({ host: t.string }),
  tenant: 'none',
  idempotencyKey: ({ host }) => `poll:${host}`,
  retry: { attempts: 3 },
  run: async ({ input }) => {
    const { ok, status } = await fetch(`https://${input.host}/healthz`);
    // `fetch` rejects on no answer, never on a bad one: returned, a 503 is a host that is well.
    if (!ok) throw new HostDown({ host: input.host, status });
  },
});

export const pollFleet = job({
  input: t.object({ hosts: t.array(t.string) }),
  tenant: 'none',
  idempotencyKey: ({ hosts }) => `fleet:${hosts.join()}`,
  retry: { attempts: 3 },
  async run({ input, step }) {
    const polled = await jobBatch('hosts', pollHost, () => input.hosts.map((host) => ({ host })));
    if (polled.failed > 0) {
      const which = polled.failures.map((one) => one.key).join(', ');
      await step.run('tell', () => tellOps(`${polled.failed} of ${polled.total} down: ${which}`));
    }
  },
});
```

| Piece | What it is |
|---|---|
| `<name>:enqueue` | the step that sends. The whole list, each child with its id, is on its record before the first goes out (`steps-draft.ts`), and `inputs` is asked once. A statement of 1,000 takes its children off that list in the same write (`JobDriver.enqueueMany`'s `along`), and a replay sends the rest: none is forgotten, and no child is sent twice, not one that has finished and been deleted either. One case is left, a job that is queued already under the key of a child: [What can still run twice](https://github.com/developerz-ai/ultimate/wiki/Jobs-And-Workflows#a-batch-of-jobs--jobbatch). A child another caller has queued stands in it by that job's id, looked up before the send (`JobDriver.holderIds`), and is not sent. What cannot be waited for is refused before one is sent: a list past 32 MiB, ids past `stepOutputMax`, a batch with the parent itself in it, one of these names taken by a step before it. `--from-step <name>:enqueue` drops the list, so it is made and sent anew |
| `<name>` | the wait: one step record however often it looks. Each look is one `JobDriver.tally` (a read, on Redis one for every 1,000 ids), after 1 s and then after a tenth of the batch's age, `BATCH_LOOK_MAX_MS` (5 min) at most, or the parent's `eventPoll` where that is shorter. A child that waits behind a cancelled run of its key has no row yet, and is asked for by `JobDriver.behind` |
| `JobBatchResult` | `total`, `completed`, `failed`, `cancelled`, `unfinished`, `gone`, `failures` (`JobEnding`: `id`, `key`, `state`, `error`), the first `JOB_TALLY_ENDINGS` (50) |

The children are asked and never count themselves: a cancel, a lease that lapsed on the last attempt and
a worker of an older release all end a row, and none of them could be trusted to tell a counter. Every
rule: [Jobs](https://github.com/developerz-ai/ultimate/wiki/Jobs-And-Workflows#a-batch-of-jobs--jobbatch).

## The export name is the job's name

```ts
import { type ApiModule, defineApi } from '@ultimat3/action';

declare const postJobs: ApiModule;
declare const orgJobs: ApiModule;
declare const scheduledTasks: ApiModule;

export const api = defineApi({
  jobs: [postJobs, orgJobs],     // module namespaces, never a list of name strings
  tasks: [scheduledTasks],
});
```

`defineApi` hands each module to `registerJobs`/`registerTasks`, which stamp the export name
onto **the handle the module exported** and re-key the registry — `import { onboardOrg }` is the
object `enqueue()` routes through after boot, not a renamed copy of it. Hand nothing over and a
job keeps the positional name `job()` gave it: `anonymous-job-2` on the queue row, in
`x.manifest.json` and in every dead-letter trace, appearing in no source file.

An enqueue under that name warns, once per job: `X_JOB_UNREGISTERED`, naming the file that declares
the job and the import that registers it. The usual cause is a script that imports one job and never
the app's API index. The row is stored, a worker in another process finds no job by that name, parks
it for 30 s and claims it again, for good. Every door that stores a row warns: `enqueue` (staged,
direct or delayed), `enqueueMany`, `as`, a task's `enqueue()` and its scheduled fire. A driver that
says `stored: false`, as `memoryJobDriver()` does, is silent: its worker shares this process's
registry, so the job runs. That is a unit test's case. A custom in-process driver says it too.

A definition that sets `name:` keeps it. A job name is the durable queue key that queued,
retrying and dead-lettered rows already carry, so renaming an export must never move where they
are delivered — `@ultimat3/mail`'s `mail.send` relies on exactly that.

Registering the same handle twice is one registration seen twice, because `defineApi` and the
framework's module scan both reach the same declaration file. Everything else that puts two
things on one durable name is `X_JOB_DUPLICATE`, refused at the earliest point it is decidable:

| Collision | Refused at |
|---|---|
| two definitions setting the same `name:` | `job()` / `task()`, before either can seat the other out |
| two different handles under one export name | `defineApi` |
| one handle exported twice (`export { notify as a, notify as b }`) | `defineApi` — the second alias would move the queue key |

`registerJobs`/`registerTasks` are internal: `defineApi` reaches them through core's registrar
table, and they are not part of this package's public API. There is one way to register.

`.as()` **queues**; it never runs the handler inline. A job's execution surface is the queue,
so an inline run would be a second execution path next to the worker's — with no retry, no
dedupe and no dead letter. Its idempotency key is the job's own, so a manual `task.enqueue()`
and the scheduler's occurrence-scoped fire stay distinct rows on purpose.

**One entry the scheduler cannot queue fails the whole occurrence** (`As of 2026-11`): a `tenant()`
that throws or answers empty, or an empty concurrency key, on any entry of a task's `enqueue`.
Nothing is queued and the watermark stays; `jobs.scheduler.entry-refused` (error) names the task,
the job and the entry index. The next tick owes the same occurrence and logs it again, until the
declaration or the data is repaired — then that tick queues every entry. Never a partial fire.

**An occurrence fired twice adds no job the first fire queued.** On Postgres jobs and watermark move in
one statement. Any other queue takes the jobs first and the watermark after (`fireThroughDriver`), so
one cut between the two is fired again: each job carries an `id` of its task, occurrence, name, tenant
and key, which every driver answers `deduped`, finished or not, while it remembers the row
(`redisJobDriver({ doneTtlMs })`, 7 days). A `SchedulerState` of your own has this through `fireThroughDriver`.
Such an id says nothing of the order, so each request also carries its `place` in the task's list: a
driver that would tell rows of one `runAt` apart by `id` orders them by that, and never hands one out
before its `runAt`.

**Two entries of one occurrence for the same job, tenant and key are one run.** The second is never
queued. Where their inputs differ, `jobs.scheduler.key-shared` (warn, once per task and job) names the
task, the job and what differs: put it in the job's `idempotencyKey`, or list the job once. One key in
two tenants, or of two jobs, is two runs.

With no facade installed, `enqueue` publishes straight to `jobDriver()`; with none of those
either, it is `X_DRIVER_UNAVAILABLE` at the call, not a silently dropped job. In a test, give the
file a queue: `beforeAll(() => swapAdapter('jobs', memoryJobDriver()))` (`@ultimat3/testing`). Never
put a memory queue in `runtime.ts` for it: that is the app's own queue, and a restart empties it.
Outside development and test, `installJobDriver` logs `jobs.driver.in-process` for a driver that says
`stored: false`; the next major refuses it.

## `idempotencyKey` is required by the type

Not a convention, not a lint rule — a non-optional field on `JobDefinition`. Queues deliver
at least once (partition, lease expiry, outbox replay), so every job is asked "have you
already run?" whether or not its author thought about it. Optional means the answer is
usually "nobody thought about it", and the bug — two charges, two welcome emails, two
provisioned orgs — shows up in production under load and never in a test. There is no way
to define a job in Ultimate that cannot be deduped.

## `tenant` is required by the type

The same shape, for the same class of bug. A job body runs with no request behind it, so nothing
can read the acting org off a caller — and `@ultimat3/entity`'s tenant guard derives from the
**ambient** context, so a job that declared nothing used to run with no tenant at all: a row naming
another org was refused over HTTP as `X_TENANCY_ACTOR_MISMATCH` and accepted through the queue.

```ts
import { job, t } from '@ultimat3/jobs';

export const sendInvoice = job({
  input: t.object({ orgId: t.uuid, invoiceId: t.uuid }),
  idempotencyKey: ({ invoiceId }) => `invoice:${invoiceId}`,
  tenant: ({ orgId }) => orgId, // the run acts under this org
  retry: { attempts: 5, backoff: 'exponential' },
  run: async ({ ctx }) => ctx.logger.info('invoice.sending', { orgId: ctx.actor.orgId }),
});

export const sweepUploads = job({
  input: t.object({ day: t.string }),
  idempotencyKey: ({ day }) => `sweep-uploads:${day}`,
  tenant: 'none', // this job belongs to no tenant
  retry: { attempts: 3, backoff: 'exponential' },
  run: async ({ input, ctx }) => ctx.logger.info('uploads.sweeping', { day: input.day }),
});
```

`executeJob` derives the org, puts it on the run's actor and installs that context, so
`ctx.actor.orgId` inside the body is the tenant the job declared — and every tenant-scoped read and
write is checked against it, exactly as it is on every other surface. `'none'` carries **no** org,
so a tenant-scoped read inside such a `job()` is `X_TENANCY_ACTOR_ORG_REQUIRED`: a job body that
genuinely spans tenants says so with `crossTenant(reason, fn)` around its own reads. (A
`backfill()` is the one exception, and it is not a loophole — its `source` is a lazy chain, so the
author has nothing to wrap and the pass opens the scope itself. See the backfill section below.)
Omitting the field is a type error, and
`X_JOB_TENANT_REQUIRED` for generated code and JS callers.

**The declared tenant is checked at the enqueue.** A payload whose `tenant(input)` names org A,
enqueued with `tenantId` B — explicitly, or by `.as(actorOfB, …)` — or under an ambient actor of
org B, is `X_JOB_TENANT_MISMATCH` before anything is staged, on `enqueue` and `enqueueMany`. A row
already queued that way is refused at its run, terminally, before the body. An actor with no org,
and `tenant: 'none'`, are never compared. The ambient half has one escape, `@ultimat3/entity`'s:
inside `crossTenant('<why>', () => onboardOrg.enqueue({ orgId: newOrg }))`, by an actor holding
`tenancy:cross`, the enqueue is admitted (read through entity's own write guard, re-proved at the
call). An explicit `tenantId` or `.as()` that contradicts the payload is never admitted.

**A row is queued for the org its payload names** when the enqueue states none: a plain
`enqueue(input)` stamps `tenant(input)`, so two orgs' identical idempotency keys are two jobs and
`perTenant` / `ratePerTenant` count the org. An explicit `tenantId` or `.as()` still wins — and the
refusal above guarantees they agree.

A single boot-supplied service actor would have closed the same hole with one identity for every
job in the app — which is a cross-tenant read waiting for the first job that takes an org id in its
input. The tenant is a fact about the work, so the job declares it.

## Durable steps

| Call | Behaviour |
|---|---|
| `step.run(name, fn)` | runs once ever; result persisted before the next step starts, and it answers what it persisted: `StepOutput<T>`, the JSON form, on every attempt. `fn` receives an `AbortSignal` |
| `step.run(name, fn, { compensate })` | `compensate(output, { signal })` undoes it if the run fails FOR GOOD; needs `job({ compensates: true })` |
| `step.run(name, fn, { once: true })` | at most once: `started` persisted before `fn`; a replay without `completed` is terminal `X_STEP_OUTCOME_UNKNOWN` |
| `step.sleep(name, '3d')` | suspends the run, requeues it for the wake time |
| `step.sleep('3d')` | same, step name derived from the duration |
| `step.waitForEvent(name, event, { schema, match, timeout })` | suspends until `publishEvent()` matches; answers the payload parsed by the required `schema`. **Needs a stored bus outside development and test:** the in-memory bus (`memoryEventBus()`, `stored: false`) keeps every event in ONE process's heap, so a wait on it fails with `X_DRIVER_UNAVAILABLE` when `isLocal()` is false. A wait that instead parked there would sit to its 24 h timeout and resolve `undefined`, silently, because another process's publish can never reach this heap. Under `isLocal()`, and on any bus with `stored: true`, it parks and resolves as it always has. Install the durable bus as `runtime.ts`'s `eventBus: postgresEventBus({ executor })` (what boot installs over its own `postgresJobDriver`), or pass `events: postgresEventBus({ executor })` to `executeJob()` |

**Steps side by side.** A sleep, a wait or a failure ends the body with the steps beside it still
running; the row goes back once they are recorded, or once their bound is over (`execute-leave.ts`,
`As of 2026-12-25`):

| Question | Answer |
|---|---|
| how long, for a sleep or a wait | what is left of `timeout`; with none, one lease (30 s). The heartbeat goes on until the settle |
| how long, for a failed body | the smaller of one lease and what is left of `timeout`: its retry, its dead letter and its slot wait for this |
| a step that fails there, its body over by a sleep or a wait | uncounted: its error goes on the row (`x jobs show <id> --json`), `jobs.step.failed-unheard` (warn) names it, and it runs again when the run wakes |
| past it | the step's signal aborts BEFORE the row goes back, `jobs.step.abandoned` (warn) names it and what cut it, and beside a sleep or a wait it runs again at once, uncounted; cut a second time beside the same one, when the row is due: under `sleep('30d')` in 30 days. Beside a body that FAILED the row goes back with that failure, counted, after its retry's delay, and the step runs again then. A `once` step is not run again, and at the wake it is `X_STEP_OUTCOME_UNKNOWN`. The bound is for the slowest BRANCH, not the slowest step |
| a branch's next step | runs beside a sleep; none starts once the body has failed or the row is on its way back |
| a step behind a call that is no step | refused (`X_ABORTED`): beside a sleep or a wait the row went back while that call ran, and does at every wake until the park is over. `jobs.step.not-started` (warn, once per job and step, for the first 100 names of a job in one process) names it. Put the call in a `step.run` too, above all where the step asks what a `waitForEvent` beside it waits for |
| a limiter's place, a `withLock` around them | when one of them fails or sleeps, given back once the others have ended, or with the attempt, or the step around the call, if that ends first. A branch that goes on after that comes to no further step, sleep or wait under it (`X_ABORTED`): end the call with its last branch, `const branches = [a(), b()]; await Promise.allSettled(branches); return await Promise.all(branches)`. A bare `allSettled` swallows a sleep, and the job completes without it. The same holds for a call still running when its slot went back with the `timeout` or `stepTimeout` around it, or when its lock's lease was lost. A function that answers gives it back at once, a `Promise.race` with the step of its loser still running, and that branch starts no further one either. Steps after the call are not affected |
| a `Promise.race` over them | answers on every replay what it answered first: steps on the record are answered in the order they completed, and a failure, a refused `limiter` or `withLock` or a sleep comes after them (`steps-order.ts`). A step whose record the store does not answer holds back the ones completed after it, and a failure: one it refuses is written again after 100 ms, one it does not answer once a lease has gone by, three times at most, and one that may still arrive is not passed over, on a deploy neither. Refused each time and shown not to be there, it is; if nobody can say then whether it is stored, the steps behind it are not answered: the attempt fails, and the next one reads what is there. A body that awaits that step itself waits on: declare a `timeout`. **Not so** against work that is no step; where the body catches a step's failure (that step runs again); for a stored event whose `schema` refuses it on the replay, or takes longer than one lease to answer (the next answer on the record wins); or for a run whose attempts ran on 33.3.0 and on this release |
| when it wakes | the earliest instant any of its steps parked for. An event published during the wait resumes it at once |
| a cancel, a lost lease or slot | ends the wait: nothing could be recorded any more. The first record the store refuses closes the attempt, also under a body that catches it |
| a drain | the wait spends the worker's budget. Past the cut-off no step starts, one that ends is recorded, and the row goes uncounted. A body that had failed settles with that failure, before the hand-back. A step the drain cut runs on the next worker at once, whatever sleep it was beside |
| failed for good, `compensates: true` | not this wait: 5 s, then the undos (below) |

| A step answer | Is |
|---|---|
| a `Date`, anything with a `toJSON()` | what that returns: `new Date(value)` at the read, a compile error otherwise |
| `undefined`, a function or a symbol at the top, or in an array | `null`: compare `=== null` |
| `undefined` or a function on a member | absent |
| a `bigint`, a cycle | `X_STEP_OUTPUT_UNSERIALIZABLE`, terminal: `String(id)`, the ids rather than the object graph |
| more than a declared `job({ stepOutputMax })` bytes of JSON | `X_STEP_OUTPUT_TOO_LARGE`, terminal, nothing stored: every attempt loads every output of its run, so persist the payload and return its key or cursor |
| more than `STEP_OUTPUT_MAX_BYTES` (256 KiB), no `stepOutputMax` declared | refused: `X_STEP_OUTPUT_TOO_LARGE`, terminal, nothing stored (since 32.0.0) |
| a stored event the wait's `schema` refuses | `X_JOB_EVENT_INVALID`, terminal, on a hit or a replay. The error carries the issues, never the payload |

A boot's bus runs on the open transaction's connection (`currentTx() ?? client`, as the outbox):
`publishEvent` inside a transaction commits and rolls back with it. **An event committed after a
wait began is that wait's, whatever its stamp.** `published_at` is the INSERT's time and the row is
visible at COMMIT, so a new wait records the snapshot it began under (`EventLookup.mark()`,
`SQL_EVENT_MARK`, persisted on the waiting step) and also matches every event whose transaction
(`x_job_events.xact`) that snapshot could not see. A rolled-back publish matches nothing. A
waking bus published inside `withTransaction` wakes again once it COMMITS (`SQL_EVENT_COMMIT_WAKE`,
run from `Tx.onCommit` on the pool): a run that parked while the transaction was open is resumed
at the commit, not at the 15 min backstop.

Events are consumed in `(published_at, id)` order, stamps truncated to the millisecond; the cursor a
refused event leaves is that pair, compared and never looked up (`events-cursor.ts`, both buses),
so a purged cursor still excludes what it excluded. A refusal only moves it FORWARD, under the
horizon of the search that found the event; an event refused behind it (owed through the horizon)
is excluded by id. The wait's own line — `startedAt` and the mark's horizon (`EventSince`) — rides
every search and is never moved by a refusal, so no event committed before the wait is handed out.

`resetEventBus()` is the test seam beside `resetJobDriver()`, both on `@ultimat3/jobs/adapter`: an
event is matchable until it expires, so on a bus shared by one `bun test` process an answer one test published resumes the
next test's wait — call it between tests.

The event bus has ONE clock. `postgresEventBus({ executor })` stamps `publishedAt` and the expiry
with the database's `now()` — it takes no `clock` — and `bus.now()` answers that same clock. A
consumer that wants "published after I asked" (`@ultimat3/scraping`'s `eventPrompt`) reads its
"asked at" from `bus.now()`, never from its own process: a skew between two pods must not decide
which answers count. `step.waitForEvent` stamps a new wait from that clock (`EventLookup.now()`, required) and asks it
again before declaring a timeout, so a worker running ahead of the database still matches an event
published after it asked and does not give up early. `eventsPurgeTarget(bus)` is the bus as a
`purge()` target: `purgeExpired()` is awaited and answers the rows it removed.

**A publish wakes its waiters** on `postgresEventBus({ executor, wakes: true })` — what boot
installs over its own `postgresJobDriver`: `SQL_EVENT_PUBLISH_WAKE` inserts the event, makes every
`suspended` run with a matching `waiting` step due, and notifies each of their queues, in ONE
statement (a rollback undoes all three; `x_job_steps_waiting_idx` keeps it a seek). A waiting step
then parks for `WAKING_EVENT_POLL_MS` (15 min) — the backstop and the timeout's clock — instead of
`DEFAULT_EVENT_POLL_MS` (30 s), and asks `find` once more after writing `waiting`, so an event
committed in between is not left to the backstop. Once the row is parked it asks again and, if the event
is there, wakes the run itself (`EventLookup.wake`): a publish meets a row that is still being parked
as `running`, and leaves it alone. A declared `eventPoll` wins.

### Compensation and `once`

```ts
import { job, t } from '@ultimat3/jobs';

type Order = { readonly orgId: string; readonly orderId: string };
declare function charge(order: Order): Promise<{ id: string }>;
declare function refund(chargeId: string): Promise<void>;
declare function ship(order: Order): Promise<void>;
declare const vendor: { pay(order: Order): Promise<void> };

export const checkout = job({
  input: t.object({ orgId: t.uuid, orderId: t.uuid }),
  tenant: ({ orgId }) => orgId,
  idempotencyKey: ({ orderId }) => `checkout:${orderId}`,
  compensates: true,
  retry: { attempts: 3 },
  run: async ({ input, step }) => {
    await step.run('charge', () => charge(input), { compensate: (c) => refund(c.id) });
    await step.run('ship', () => ship(input));
    await step.run('payout', () => vendor.pay(input), { once: true });
  },
});
```

| Rule | Behaviour |
|---|---|
| when | once the run will not finish: attempts spent, a terminal code, `timeout`, `stepTimeout`, a cancel, a retry its `whenBusy: 'fail'` key refuses. Never a retry, a drain or a suspension: those go on |
| what | every completed step declared with `compensate`, whichever attempt completed it: its record says so (`steps-owed.ts`). A body that ends before it is back at one is tried again; past the tries the row is dead with `X_JOB_COMPENSATION_FAILED` naming it, never a finished unwind |
| cut mid-flight | a step a crash or a deadline cut has no output, so nothing is undone from it: make its effect idempotent, or declare `once` and the unwind stops to ask. One still in flight as the run fails is given 5 s (`UNWIND_SETTLE_MS`) to land, and is undone |
| runs as | the job's tenant, on a live `ctx.signal`: the deadline that ended the body is not the undo's. Its ceiling is `stepTimeout`, else `timeout`, counted afresh |
| a cancel | a run with something to undo answers `ready` (`running` once the undo has begun) and ends `cancelled` when the last undo has run. An edit that was waiting on it is stopped with it. An enqueue of its key sent **after** the cancel is a new run: answered `deduped: false` with its own ids, and started when the undo has ended — until then `x jobs show` finds no row under that id. The same cancel sent again changes nothing |
| order | last-in first-out, each as step `compensate:<name>`, so a replay skips what ran |
| durable | `unwinding` is written first; any later attempt replays to its first incomplete step (`UnwindReached`) and unwinds — `x jobs retry` too |
| crash on the final attempt | rows are enqueued with `UNWIND_MARGIN` (2) attempts past `retry.attempts` (`enqueuedAttempts`); the claim re-offers the lapsed row, whose replay starts no step. Short of one, it unwinds; with every step done and no `unwinding` recorded, it had finished: `completed`, never undone (`StepRunner.undoesReturned`). Done is an outcome: a step or a wait with an `error` on its record has one, and a body that swallows it, whatever is thrown (the replay throws `UnwindReached` there, never the error again), goes on. Turned away by a busy budget (`X_RATE_LIMITED`), the replay is asked again, uncounted, unless the run is known to be undone with everything it owes in reach. A step it did not await is not asked for once the body has returned; refused while the body still ran outside a step, it is, and the run is undone: await every step |
| a cancel or a lost lease with a `compensate` step on the wire | known gap: its record is refused, so that step is not undone |
| a compensator throws | handed back while the unwind has attempts; then dead, `X_JOB_COMPENSATION_FAILED`. `X_RATE_LIMITED` is "not yet" and spends none |
| `once` unknown | `x jobs resolve-step <id> <step> --ran --output '<json>'` or `--not-ran` (`resolveJobStep`), then `x jobs retry <id>` |
| `compensates` dropped by a release | a cancelled run still owed an undo has no compensator left: it ends `cancelled` on its next attempt, and `jobs.unwind.undeclared` (warn) names the steps not undone |
| an older release's worker ended the run | in a roll or a rollback it does not start what waits behind it. A worker of this release does, once, within 5 minutes (`JobDriver.startStranded`, `jobs.next-run.recovered`), while a job it registers declares `compensates` |
| reserved | `unwinding`, `compensate:*` as a body's step name; `compensate:owed`, `compensate:owed-once` as an event name in `step.waitForEvent`: `X_JOB_DECLARATION_INVALID` |

Step names are the replay key, so they must be deterministic and unique in a run — a
duplicate is `X_STEP_DUPLICATE`, not a silent overwrite. Suspension is control flow
(`StepSuspension`), never a failure: it does not burn a retry attempt.

What a crash does to an effect left outside a step is proven, not reviewed: `x exercise` kills
every job it reaches at every step boundary (`crashProof`, `@ultimat3/testing`), and an effect a
killed run makes more often than a clean one is `X_JOB_CRASH_DIVERGED`, red in `x verify`. A job
test asks the same with `crashProof(job, input)`.
[Testing](https://github.com/developerz-ai/ultimate/wiki/Testing#the-crash-proof).

## Rollups and materialized views are jobs

`rollup({ name, into, table, key, lookback, bucket, source, map, tenant })` re-aggregates every
bucket from the one holding `now - lookback` on, read from that bucket's first instant in
`bucket.timeZone`, into the app's table with one `upsertAll` on `key` (a unique index on `into`, checked at
declaration: `X_JOB_ROLLUP_INVALID`). `refreshView({ name, view, concurrently? })` refreshes a
materialized view entity (`X_JOB_REFRESH_VIEW_INVALID`). Both are factories over `job()`; the
schedule is the app's `task`. Reference: [Jobs and workflows](https://github.com/developerz-ai/ultimate/wiki/Jobs-And-Workflows#rollups-and-materialized-views).

## Backfills are jobs

`backfill()` is a **factory over `job()`**, not a ninth primitive — one pass over every row a
chain matches, with the retry policy, the queue, the cancellation and the dead-letter path a job
already has.

```ts
import { boolean, database, entity, text, uuid } from '@ultimat3/entity';
import { backfill } from '@ultimat3/jobs';

const posts = entity('posts', {
  columns: {
    id: uuid().primaryKey(),
    slug: text({ max: 80 }),
    published: boolean().default(false),
  },
});
const db = database({ posts }); // in an app: `import { db } from '@<app>/db'`

export const rewriteSlugs = backfill({
  name: 'rewrite-slugs',                                   // REQUIRED: a durable key
  batch: 1_000,                                            // rows per statement and per step
  rate: 5,                                                 // batches/sec — the default
  tenant: 'none',                                          // every tenant — the pass scopes itself
  source: () => db.posts.where({ published: true }),
  async handle({ rows }) {
    const slugged = rows.map((row) => ({ ...row, slug: row.slug.toLowerCase() }));
    await db.posts.upsertAll(slugged, { onConflict: ['id'] });
  },
});

await rewriteSlugs.enqueue({});                            // it is a JobHandle
```

The source is read through `inBatches()` — one statement per page, keyset, never OFFSET — and
each page is handled inside its own `step.run`, named `batch:0`, `batch:1`, … A run killed
mid-pass therefore **resumes on the page it stopped at**: completed steps replay from storage
without a statement, and the iteration reopens at the cursor they left behind.

| Rule | Why |
|---|---|
| the checkpoint is a cursor and a count, never the page | a completed step's output is retained for the whole run — checkpointing rows would hold every processed row until the job ends |
| `handle` is given no `step` | a step name minted inside it collides with itself on batch 2 (`X_STEP_DUPLICATE`) |
| `handle` is given a `signal` | the run's deadline composed with the batch's own ceiling — hand it to whatever the body calls |
| `handle` runs at least once per page | an attempt cancelled between the last row and the checkpoint replays it — write through `upsertAll` / `updateAll`, never `count + 1` |
| `idempotencyKey` is the backfill's name | re-enqueueing a live pass is the same pass, not a second writer on one table |
| `tenant` is required, exactly as on `job()` | a backfill IS a job. `tenant: () => orgId` scopes every page to one org; `tenant: 'none'` sweeps every tenant, and the PASS opens that cross-tenant scope — `source` is a lazy chain, so the author has nothing to wrap |
| `batch` is refused at declaration | `0`, `1.5` and a `NaN` from an env var fail the build, not the fourth attempt |
| `rate` throttles, and there is no way off | a sweep shares its pool with the requests the app is still serving; to go faster raise the number |
| the pause is spent **inside** the step | a resumed attempt replays 500 checkpoints and re-pays none of their pauses |

### A remote source, and one pass per scope

`pages: async ({ ctx, cursor, signal, input }) => ({ rows, next })` beside `source` — exactly one
of the two, or `X_BACKFILL_SOURCE_INVALID`. One page per step, checkpointed `{ cursor, rows: n }`;
`next: null` ends the pass. `input` + `scope(input)` makes one pass per scope: the ledger row and
the live idempotency key are `<name>:<scope>`. An `input` with no `scope` is refused.

### The throttle

`rate` is batches per second, defaulting to `DEFAULT_BACKFILL_RATE` (5) — 5,000 rows/sec at the
default batch, one statement every 200ms, so the pool spends the rest of each interval on the
app. A rate above what the batches can actually achieve produces no wait, which is why there is
no unthrottled mode to reach for: `rate: 200` is the fast sweep. Fractions are rates too
(`rate: 0.5` is one batch every two seconds), a rate that is not finite and positive is refused
where it was written, and the wait unwinds on the run's cancellation (`X_ABORTED`) rather than
sitting in a timer nobody is waiting for. `rate` is **not** part of the definition checksum, for
the reason `batch` is not: pacing is tuning, and changing it does not make a completed sweep a
different sweep.

### The `x_backfills` ledger

What has already been swept, the twin of `x_migrations`. It ships in the same DDL as `x_jobs`,
hangs off the queue driver as `driver.backfills`, and carries one row per **pass**: name,
definition checksum, status, app version, rows processed, last cursor, started/completed.

```ts
// The PASS is the no-op, never the enqueue. The one-live-run index covers `ready`/`delayed`/
// `running`/`suspended`, and a completed job is in none of them — so this creates a real job row,
// a worker runs it, it reads the ledger and reports what it found.
import { type JobHandle } from '@ultimat3/jobs';

declare const rewriteSlugs: JobHandle<{ force?: boolean }>;

const again = await rewriteSlugs.enqueue({});    // → { deduped: false, … }
// the run's own result:
// → { name: 'rewrite-slugs', batches: 0, rows: 0, skipped: true, previousRunId: '…' }

await rewriteSlugs.enqueue({ force: true });     // sweeps again, into a NEW row
```

| Rule | Why |
|---|---|
| only a **completed** row blocks | a `running` row is this pass resuming, a `failed` one is an attempt the queue is about to retry |
| `force` writes a new row | reruns are history, never an edit of the row they rerun |
| a moved checksum **warns** | it hashes function source text, which a bundler moves without behaviour changing — `@ultimat3/db` throws on the same fact because SQL text is what it applied |
| the row is a report, never a resume source | where a resumed pass restarts is the step checkpoints' answer, and there is only one |
| a retry adopts its own row | `started_at` is when the pass began, not when this attempt did |
| a driver without a ledger runs the pass anyway | the same degradation `introspect` has — no bookkeeping, never a refusal |

Three surfaces read it, all through one projection (`inspectBackfills()`), so none of them can
report a different number:

| Surface | Shows |
|---|---|
| `x db backfill --list` | the whole ledger, `--name` / `--status` / `--limit`, and `--json` |
| `x jobs list` | the passes **in flight** — rows so far and cursor, beside the queue depth |
| `x jobs show <id>` | the ledger row for that run, under `backfill` (`null` for any other job) |
| `/_x` → jobs | the whole ledger plus a live count, alongside the queues and the step traces |

### What was DECLARED — the other half of the ledger

`As of 2026-08`.

The ledger says which passes have run. `registeredBackfills()` says which ones **exist**, and the
diff between them is the alarm: a sweep merged, deployed and never enqueued had no row and showed
up on no surface at all.

```ts
import {
  isBackfill,
  type JobHandle,
  pendingBackfills,
  registeredBackfills,
} from '@ultimat3/jobs';

declare const rewriteSlugs: JobHandle<{ force?: boolean }>;
declare const runs: Parameters<typeof pendingBackfills>[0]['runs'];
declare const environment: Parameters<typeof pendingBackfills>[0]['environment'];
const declarations = registeredBackfills();

registeredBackfills();          // [{ kind: 'backfill', name, checksum, requires, environments, counts }]
isBackfill(rewriteSlugs);       // true — a plain job() is false, and so is a look-alike

pendingBackfills({ declarations, runs, environment });
// → { environment, rows, pending, orphaned }
```

`backfill()` stamps its own handle through the `origin` WeakMap `task()` already uses — an app
registers nothing, because a declaration that has to be registered a second time is a declaration
half the apps will forget. `x db backfill --pending` is the command, and it exits **non-zero** when
anything is unswept so a cron or a deploy check can read the exit code alone.

| State | Means | In `pending` |
|---|---|---|
| `pending` | declared, no row under this name | yes |
| `failed` | the newest pass failed — the queue may have dead-lettered it | yes |
| `running` | a pass is in flight | no — a check red for the whole of every sweep gets muted |
| `completed` | a completed row exists, so nothing re-runs without `--force` | no |
| `excluded` | `environments` does not include this one | no |

### Three optional declarations, all of them DATA

```ts
import { backfill } from '@ultimat3/jobs';
import { database, entity, timestamp, uuid } from '@ultimat3/entity';

const posts = entity('posts', {
  tenant: 'orgId',
  columns: { id: uuid().primaryKey(), orgId: uuid(), publishedAt: timestamp().nullable() },
});
const db = database({ posts });

export const dropLegacy = backfill({
  name: 'drop-legacy',
  tenant: 'none',                              // required, exactly as on job() — see the table above
  requires: '20260814120000_add_publish_at',   // a migration id, checked against x_migrations
  environments: ['staging', 'production'],     // omitted = every environment
  count: ({ ctx }) => db.posts.where({ publishedAt: null }).count(),
  source: ({ ctx }) => db.posts.where({ publishedAt: null }),
  handle: async ({ rows }) => { /* … */ },
});
```

| Field | Rail | Enforced where |
|---|---|---|
| `requires` | `X_BACKFILL_MIGRATION_PENDING` — the migration is not applied | `x db backfill`, which is where `x_migrations` is readable; this package holds no `@ultimat3/db` dependency and will not grow one to read a ledger |
| `environments` | `X_BACKFILL_ENVIRONMENT` | **the pass** (`backfillPass`) — the rail, because `.enqueue()` from app code reaches no command — and again in `gateBackfill()` as the CLI's pre-check, so `x db backfill` refuses before it queues work that would only dead-letter |
| `count` | `X_BACKFILL_STALLED` — the source ran out and this still matches rows | the pass, once, after the last batch |

`environments` ships as declared data and never as a hardcoded "cleanups are production": a staging
rehearsal is correct practice, so which deploys a sweep belongs to is the app's convention and this
is only the mechanism carrying it. There is deliberately **no** `dependsOn` graph over other
backfills — the real dependency is almost always "after code tolerating both shapes is serving",
which the framework cannot observe.

`count` is the same predicate `source` selects on, counted. It is what makes a dry run honest and
"did it converge" arithmetic: a pass that exhausts its source while `count()` still answers above
zero has two predicates that disagree, which is an authoring bug and not something a retry fixes.
Its result is parsed rather than trusted — a non-negative safe integer or `X_INVARIANT`, because
`NaN > 0` and `-1 > 0` are both false and would complete the sweep the detector exists to fail.

### Running one

```
x db backfill --pending --json          # declared minus completed; non-zero when anything is unswept
x db backfill drop-legacy               # DRY RUN — --write is never implied
x db backfill drop-legacy --write       # gate, then enqueue; the workers sweep
x db backfill --all --write             # every pending one, isolated per name
x db backfill drop-legacy --write --force   # a completed name, again, into a NEW ledger row
```

`--write` **enqueues**; it never runs the pass inline, because the queue is a job's execution
surface. That is what makes the `backfill` deploy role a trigger rather than a gate: it runs after
the new pods serve, puts the sweeps on the queue and exits, and a slow UPDATE never holds a release
open against a database still serving the previous build. `--all` isolates per name and continues
past a failure, so one wedged cleanup cannot block every later one forever.

### Rebuilding a search index: `reindex()`

`reindex({ name, entity, source, tenant, index? })` is a `backfill()` in two phases, one durable
step per page. **Rows**: each row's document goes to the `searchIndex` port — entity's one builder,
`searchDocumentOf`, so only `.searchable()` columns leave and each document keeps its tenant.
**Sweep**: every document the index `list`s whose row `source` no longer reads — deleted while the
index was down, moved to another tenant — is removed, tombstoned one millisecond above the version
listed, so an id written again meanwhile keeps its newer document. `source` is therefore the WHOLE
table: a narrowed one empties the index of the rest. `tenant: 'none'` sweeps every tenant's
documents; a declared tenant, its own. Run it after moving from the built-in Postgres index to
Meilisearch or Typesense, or after an index lost data. An entity with no searchable column is
refused at declaration. The index keeps only the NEWER version of each id, so neither a replayed
batch nor a stale read can overwrite a newer write or bring a deleted row back.

```ts
import { database, entity, text, timestamp, uuid } from '@ultimat3/entity';
import { reindex } from '@ultimat3/jobs';

const posts = entity('posts', {
  columns: {
    id: uuid().primaryKey(),
    title: text().searchable(),
    updatedAt: timestamp().defaultNow().onUpdateNow(), // each document's version
  },
});
const db = database({ posts });

export const reindexPosts = reindex({
  name: 'reindex-posts',
  entity: posts,
  tenant: 'none',
  source: () => db.posts,
});
```

## Partition maintenance is a job too

`partitions({ name?, cron?, tz?, clock? })` keeps every `entity({ partitionBy })` table ready: one
step per partitioned entity runs `@ultimat3/db`'s `maintainPartitions` — the
function the migration also calls — creating `ahead` partitions past the current one and
dropping those `retain` expired. It is a job plus a `.schedule` `task()` (`<name>.schedule`,
default `DEFAULT_PARTITIONS_CRON`, 03:17 UTC daily), the shape `consumer()`'s `.supervisor` has.
`now` is the job's clock and not the server's where the worker owns the table, so a test moves it; a second run at one instant
changes nothing (`create … if not exists`). Entities are read per run, so one declared later is
maintained from its first tick. `isPartitionsJob(handle)` answers whether `partitions()` minted a
handle — by identity, so a `cronJob()` (the same `<name>.schedule` shape) is not one; `x verify`
reads it for `X_PARTITIONS_UNMAINTAINED`. Under `database.rowSecurity` the worker's role owns nothing
and the job works all the same: the migration's function creates and drops for it, judged by the
server's clock. `{ from }` is refused there: the error is the call to make as the migrator
(`@ultimat3/db` README).

```ts
import { partitions } from '@ultimat3/jobs';

export const maintainPartitions = partitions(); // list it in defineApi({ jobs })
```

Before a `backfill()` copies rows older than the first partition, enqueue it once with `{ from:
'<oldest row ISO>' }`: that run creates every partition back to that row's period and drops
nothing. Every DDL statement runs under a `lock_timeout`, failing fast with `X_DB_LOCK_TIMEOUT`
(retryable — the job's retry absorbs it) rather than queueing behind a long transaction.

## A job on its own cron: `cronJob()`

`cronJob({ name, cron, tz, input?, payload?, catchUp?, maxCatchUp?, …job })` declares a job and the
task that fires it at once: the handle is the job, `.schedule` the `task()` (`<name>.schedule`).
`name` and `tz` are required; `input` comes with `payload(occurrenceMs)`, which builds one
occurrence's input from its instant, or neither (each occurrence enqueues `{}`); `idempotencyKey`
defaults to `() => name`. Listing the job in `defineApi({ jobs })` is enough — the task registers
with it.

```ts
import { cronJob } from '@ultimat3/jobs';

export const sweepSessions = cronJob({
  name: 'sweepSessions',
  cron: '15 * * * *',
  tz: 'UTC',
  tenant: 'none',
  retry: { attempts: 3 },
  async run({ step }) {
    return step.run('sweep', () => 0);
  },
});
```

## Consumers are jobs too

`consumer()` reads a queue, a change stream or a vendor's cursor: a factory over `job()` plus a
`.supervisor` `task()`. One running body per key, `idempotencyKey: consumer:<name>:<key>`, no
timeout, the cursor saved in the batch's own transaction, the drain honoured.

```ts
import { consumer } from '@ultimat3/jobs';

interface Order { readonly id: string }
declare const feed: { since(cursor: string | null, signal: AbortSignal): AsyncIterable<Order> };
declare function upsertOrders(rows: readonly Order[]): Promise<void>;
declare const cursors: {
  of(key: string): Promise<string | null>;
  save(key: string, next: string): Promise<void>;
};

export const syncOrders = consumer<Order, string>({
  name: 'sync-orders',
  tenant: 'none',
  keys: () => ['orders'],
  open: ({ cursor, signal }) => feed.since(cursor, signal),     // the app's AsyncIterable
  handle: async ({ items }) => {
    await upsertOrders(items);
    return items[items.length - 1]?.id ?? '';
  },
  cursor: { load: (key) => cursors.of(key), save: (key, next) => cursors.save(key, next) },
});
```

| Rule | Why |
|---|---|
| `handle` returns the next cursor; the framework saves it in the same `withTransaction` | cursor and effect commit together or not at all |
| `.supervisor` (`<name>.supervisor`, every `rearm`, UTC) enqueues `<name>.arm`, which enqueues each of `keys()` | a live key's re-arm is deduped; a settled or dead one restarts from its saved cursor |
| a self-`.enqueue` from inside the run is `X_CONSUMER_SELF_ENQUEUE` | it would dedupe onto the running row and arm nothing |
| no `cursor`, a `timeout`, a bad `batch` or `rearm` is `X_CONSUMER_INVALID` | refused at declaration |
| at least once per item | a drained or failed batch is delivered again: `handle` is idempotent per item |

## Retention sweeps are jobs too

`purge()` is the **second factory over `job()`**, and it exists because three framework stores
shipped a `purgeExpired()` with no caller — `x_idempotency`, `x_rate_limit` and the auth pair each
kept every row they ever took. `x_rate_limit` takes one upsert per HTTP request the web role
serves, assets included, so its growth follows total traffic and not traffic that hit a limit.

```ts
import { DEFAULT_PURGE_CRON, purge, task } from '@ultimat3/jobs';

declare const store: { purgeExpired(nowMs: number): Promise<number> };

export const sweep = purge({
  name: 'x.purge',
  // Read once per ATTEMPT, never captured: a host declares the sweep at boot, and some of the
  // stores behind it are built later.
  targets: () => [{ name: 'x_rate_limit', purgeExpired: (nowMs) => store.purgeExpired(nowMs) }],
});

export const hourly = task({
  name: 'x.purge.hourly',
  cron: DEFAULT_PURGE_CRON,
  tz: 'UTC',
  enqueue: () => [[sweep, {}]],
});
```

| Rule | Why |
|---|---|
| `PurgeTarget` is structural | the stores live in `@ultimat3/action`, `@ultimat3/http` and `@ultimat3/auth`; importing them would put the HTTP pipeline on this package's graph |
| one `step.run` per target | a killed attempt resumes at the table it stopped on, not at the first |
| one clock reading per pass | every target is handed the same `nowMs`. A store that stamps its rows with its own clock judges them by it: `postgresRateLimitStore` reads the database's, and `nowMs` only in `test`, where the suite froze the clock its rows were written on |
| at least once is safe here | a replayed delete removes rows that are already gone, and a row a purge deleted answers exactly as one that was never there |
| two targets under one name | `X_INVARIANT`, before the first delete — `step.run` would raise `X_STEP_DUPLICATE` after one table was already empty |

The stored event bus is a target too: `eventsPurgeTarget(bus)` answers
`{ name: EVENTS_PURGE_TARGET, purgeExpired }` over `bus.purgeExpired()`, which is awaited and
answers the rows it removed — `x_job_events` only grew while nothing called it. Add it to
`targets`: `targets: () => [eventsPurgeTarget(eventBus())]`.

Finished jobs are one too: `jobsPurgeTarget({ executor, doneRetentionMs, deadRetentionMs })`
deletes `done` rows past the first window and `dead`, `failed` and `cancelled` rows past the
second, each with its `x_job_steps` once no row of the run still stands. A pass runs at most
`maxBatches` (50) batches of `batchSize` (1,000) rows, `skip locked`; a batch is one statement, plus a
follow-up when a row it could not see deleted still shared a run (two sweeps that split a run settle
its steps after both commit). Each batch walks its partial index (`x_jobs_done_idx`,
`x_jobs_ended_idx`) from the newest row the batch before it deleted — a keyset, kept across passes
and forgotten once a day — so it never re-reads the index entries earlier deletes left for vacuum
(`As of 2026-11-14`: a walk from the start read most of the heap to delete nothing). After the batches, one more statement removes up to `batchSize` step
records whose run has no row left, what a sweep that died before its follow-up stranded. A live row is never deleted, nor one an
unpublished `x_outbox` row or a `running` `x_backfills` row still names. The windows come from
`app.config.ts` (`jobs.doneRetentionMs`, 14 days, and `jobs.deadRetentionMs`, 90 days).
`outboxPurgeTarget({ executor, publishedRetentionMs })` is the same for `x_outbox`: published
rows only, measured against the job's clock (the relay stamps `published_at` from its own), at
`jobs.outboxRetentionMs` (7 days). An unpublished row is a job not yet handed over, never deleted.

`@ultimat3/cli`'s boot declares both halves over the three tables it owns, so an app gets the sweep
without writing any of the above. It needs a `worker` to run it and a `scheduler` to fire it: a
deployment with neither has no background work at all, and this is one more thing it does not do.

## Exporting a large dataset is a job too

`exportRows()` is a factory over `job()` that streams a paged read to object storage with a
resumable cursor. It exists for one reason: `const all = await repo.all(); await disk.put(key,
csv(all))` works on 200 rows and OOM-kills the pod on two million.

```ts
import type { ReadBuilder } from '@ultimat3/entity';
import { exportRows, t } from '@ultimat3/jobs';
import { formatMoney, type Money } from '@ultimat3/money';
import { disk } from '@ultimat3/storage';
import { formatDate, instant } from '@ultimat3/time';

interface Order {
  readonly id: string;
  readonly placedAt: Date;
  readonly total: Money;
}

// The app's own chain: `source` takes whatever `db.orders.where(…)` answers.
declare const db: {
  readonly orders: { where(filter: { readonly orgId: string }): ReadBuilder<Order> };
};

export const exportOrders = exportRows({
  name: 'orders.export',
  input: t.object({ orgId: t.string, exportId: t.string }),
  // The security boundary of the whole feature — an export concentrates one tenant's rows into a
  // single downloadable object.
  tenant: ({ orgId }) => orgId,
  prefix: ({ orgId, exportId }) => `exports/${orgId}/${exportId}`,
  source: ({ input }) => db.orders.where({ orgId: input.orgId }),
  format: 'csv',
  columns: ['id', 'placedAt', 'total'],
  row: (order) => ({
    id: order.id,
    // A date gets its zone and a Money its currency HERE, where the app knows which it means.
    // `instant()` is the check that turns a stored `Date` into one nothing can format zone-less.
    placedAt: formatDate(instant(order.placedAt), { locale: 'en', zone: 'UTC' }),
    total: formatMoney(order.total, 'en'),
  }),
  sink: () => disk('exports'), // a thunk: read per write, after defineStorage() — never at import
});
```

The artifact is one object per page plus a manifest:

```
exports/<orgId>/<exportId>/part-00000.csv
exports/<orgId>/<exportId>/part-00001.csv
exports/<orgId>/<exportId>/manifest.json
```

| Rule | Why |
|---|---|
| one object per PAGE, never one per export | `put()` buffers by construction — its own header says the server-side path "is for objects that FIT IN MEMORY" — so a single-object export holds the whole dataset, which is the failure this exists to prevent |
| the part key is the page INDEX | so a page that runs twice REWRITES its part. At-least-once needs no idempotency argument about your rows here: a duplicate part cannot be expressed |
| a step persists the CURSOR and two counters | never the page — `steps.ts` retains a completed step's output for the whole run, so checkpointing rows keeps every exported row until the job ends |
| every line ends in a newline, header in part 0 only | `cat part-*` is one valid file, which is what makes the parts an artifact rather than fragments |
| `maxPartBytes` is a heap bound, not a file-size preference | one page is encoded whole before it is written; `X_EXPORT_PART_TOO_LARGE` names the `batch` to lower |
| a `row()` key `columns` does not carry is REFUSED | both encoders would drop it in silence, and `row: (r) => ({ ...r })` picks up every column the entity gains from the next migration on |
| csv cells leading `=`, `+`, `-`, `@`, TAB or CR are neutralised | Excel, Sheets and LibreOffice EVALUATE them, so a user-named record is code execution in the reviewer's spreadsheet. A negative number stays a number, as a `number` or as the text of an exact one (`decimal()`, `bigint()`, `toDecimalString()`): the whole cell is `-`, digits and at most one fraction. `-1e5` and `-1+1` are neutralised |
| csv: `null` is an empty cell, `''` is `""` | what `importRows()` reads back as `null` and as `''`. A `null` in a ONE-column csv is a blank line, which every csv reader skips: the pass logs `jobs.export.blank_line` once; use `format: 'ndjson'` |
| the manifest COUNTS parts, never lists them | `exportPartKey(prefix, i, format)` rebuilds every key, and a list is the one thing in the pass that would grow with the export |
| `tenant: 'none'` gets no cross-tenant escape | `backfill()` does (`backfill-scope.ts`) because its lazy chain leaves an author nothing to wrap. An export does not, and the difference is the direction of the data: a sweep rewrites rows under audit, an export writes every tenant's rows into one downloadable object |
| `rate` has no default, unlike a backfill's | a backfill competes for WRITE capacity on rows the app is still serving; an export is a bounded read somebody is usually waiting for. Declare it for an export big enough to matter to the pool |

`ExportSink` is a seam and not a `@ultimat3/storage` import, for the reason `PurgeTarget` is one:
this package holds no storage dependency, and taking one so a queue could name a disk would put the
object store on tier 3's import graph.

## Importing a large file is a job too

`importRows()` is `exportRows()`'s twin: a factory over `job()` that reads one object from storage
a page at a time, through the app's schema, into the app's `handle`. It exists because
`parse(await disk.get(key))` holds the whole upload, and a retried job re-applies every row from
zero. Which columns mean what, and who may import, stay the app's.

```ts
import { importRows, t } from '@ultimat3/jobs';
import { disk } from '@ultimat3/storage';

interface Order {
  readonly id: string;
  readonly orgId: string;
  readonly total: number;
}

// The app's own table: `handle` takes whatever `db.orders.upsertAll(…)` answers.
declare const db: {
  readonly orders: {
    upsertAll(rows: readonly Order[], args: { onConflict: readonly string[] }): Promise<unknown>;
  };
};

export const importOrders = importRows({
  name: 'orders.import',
  input: t.object({ orgId: t.uuid, key: t.string }),
  tenant: ({ orgId }) => orgId,
  source: () => disk('imports'), // a thunk; a StorageDriver IS an ImportSource
  key: ({ key }) => key,
  format: 'csv',
  columns: ['id', 'total'],
  schema: t.object({ id: t.uuid, total: t.number.int() }),
  handle: ({ rows, input }) =>
    db.orders.upsertAll(rows.map((row) => ({ ...row, orgId: input.orgId })), {
      onConflict: ['orgId', 'id'],
    }),
  errors: { sink: () => disk('imports'), prefix: ({ orgId }) => `imports/${orgId}/errors` },
});
```

| Rule | Why |
|---|---|
| one step per page; its output `{ offset, line, rows, rejected, errorPart, header }` is the checkpoint | a killed attempt resumes at the byte offset. Never the rows: a step's output is retained for the whole run |
| no carry between steps | bytes after the last complete record are re-read by the next page; a record boundary is found on BYTES (`0x0A` outside `"`), which no UTF-8 sequence contains |
| `handle` runs at least once per page | `upsertAll` is the idempotent spelling, as for `backfill()` |
| `pageBytes` (1 MiB) must exceed `maxRecordBytes` (64 KiB) | so every window holds a whole record; past `maxRecordBytes` is `X_IMPORT_RECORD_TOO_LARGE` |
| a page uses its whole `pageBytes` read, handed to `handle` `batch` (500) records at a time | bytes read are O(file) and steps about file ÷ `pageBytes`, while one call is still one bounded statement. Measured: a 10 MB file of `a\n` rows is 10 reads, 10,000,004 bytes and 10 page steps |
| csv: header = `columns`, any order; empty cell `null`, quoted `""` the empty string; cells coerced as an HTTP form is (`coerceInput`) | `X_IMPORT_HEADER_MISMATCH` names missing and undeclared |
| ndjson: a key outside `columns` refuses the row | `record.undeclared`, naming the key |
| a refused row is `{ line, field, code }` in `<prefix>/<runId>/errors-NNNNN.ndjson` (`importErrorKey`); the result's `errorPrefix` names it, so a re-import never mixes runs | the code is a format rule (`IMPORT_REJECTIONS`) or the schema's `rule`; **never the value** |
| past `maxRowErrors` (1,000) the run fails `X_IMPORT_TOO_MANY_ERRORS` | the `batch` that crossed it unhandled, its report written; `0` stops at the first bad batch |
| the report is `{ rows, rejected, parts, bytes, errorPrefix }` | bounded, for `x jobs show` |
| a csv with no first line — empty, a BOM, blank lines — is `X_IMPORT_HEADER_MISMATCH` | zero rows from a file that never named its columns is not a success |
| a header mismatch prints the DECLARED names whole and the file's as a count plus five escaped, cut names | a header cell is file content: raw, it forges a log line or prompts the agent reading `x jobs show` |
| `tenant: 'none'` gets no cross-tenant escape | a scoped write in `handle` fails closed with `X_TENANCY_ACTOR_ORG_REQUIRED` |
| no formula guard is undone | an import cannot know a leading `'` was the exporter's |

Measured `As of 2026-11-03` (`pageBytes` 1 MiB, `batch` 5,000): a 200 MB csv imported with the
heap up 42 MB, a 20 MB one with it up 24 MB — a page and the garbage behind it, not the file.
`ImportSource` is a seam for `ExportSink`'s reason; `scripts/export-sink.test.ts` compiles
`StorageDriver` into both. `memoryImportSource()` is the test source.

## One person's data is a job too

`defineSubject(entity, { driver, key, tables, targets?, columns?, batch? })` declares the person
once; `subjectExport({ name, input, tenant, subject, sink, prefix, format })` and
`subjectErase({ name, input, tenant, subject })` are factories over `job()` that take it. The
reach is planned when a run starts (`planSubject`, pure), from every registered entity's foreign
keys, continued only through tables the erase deletes; the first refusal of the declaration
throws before a row is touched (`X_SUBJECT_TABLE_UNDECLARED`, `X_SUBJECT_TREATMENT_INVALID`,
`X_SUBJECT_CYCLE`, all terminal).

A parent's `<table>_history` (`entity({ history })`) names its row by `row_id`, no foreign key, so
the walk alone never finds it. It is reached when its parent is deleted or anonymized — both write
the person's data into a before image — and needs a line like any table:

| `tables: { posts_history: … }` | Does |
|---|---|
| `'delete'` | in the parent's own step and transaction, after the write: the rows' ids read, the write made, every history row of them deleted — the image that write just recorded included — under `x.purge` naming the table, the one delete its guard lets through. The memory driver deletes the same rows through the history repository, inside `purgingHistory(<history table>, …)` — its in-process twin of `x.purge` (`@ultimat3/entity`'s `history-purge.ts`) |
| `{ retain: '<why>' }` | a step of its own before the parent's, counted by `row_id` |
| `{ anonymize }` | refused, `X_SUBJECT_TREATMENT_INVALID`: history is never rewritten |

| Piece | Does |
|---|---|
| `subject-plan.ts` | reach, children-first order, loop-closing keys to clear first, every refusal |
| `subject-plan-history.ts` | which history tables a written parent reaches, and how each is treated |
| `subject-erase-history.ts` | a parent's page and its history's rows, one transaction under `x.purge` |
| `subject-select.ts` | a table's rows of the subject a page of parent keys at a time, through `database()` over the app's driver |
| `subject-erase-pass.ts` | targets (fresh subject row each step), cleared keys, then each table; one step per page, each write a chain `deleteAll`/`updateAll` on one key |
| `subject-export-pass.ts` | one object per page per table and target, `index.json` last; sealed columns left out, instants as ISO UTC |
| `subjectEraseTables(subject, key, step)` | the table passes alone, under the caller's context — what `@ultimat3/testing`'s `subjectProof` drives |

`SubjectTarget` (`name`, `columns`, `exportPage`, `erase`) is structural, as `PurgeTarget` is:
`authSubjectTarget`, `auditSubjectTarget` and `storageSubjectTarget` satisfy it from their own
packages. `{ target, retain: '<why>' }` exports a target and never erases it.

### `personalData()` coverage

`.personalData(kind)` on a column (`@ultimat3/entity`) marks it as a person's data. It adds no
second export/erase path: it is the proof that the declared subjects cover every marked column.

| Check | Refuses |
|---|---|
| `unerasedPersonalData(plan)` | a reached table whose `{ anonymize }` names fewer than every marked column (`X_PERSONAL_DATA_UNERASED`). `'delete'` clears the row; `{ retain: '<why>' }` is a stated reason |
| `unreachedPersonalData(plans)` | a marked entity no subject's walk reaches (`X_PERSONAL_DATA_UNREACHED`) |
| `personalDataProblems()` | both, over `registeredSubjects()` and every marked entity — what `x exercise` lists |

Enforced twice: `plannedSubject()` throws the first `X_PERSONAL_DATA_UNERASED` when a run starts, so
`subjectExport`/`subjectErase` refuse before a row is touched, and `x exercise` lists both codes
as findings. **An erase is audited**: with an `auditSink` installed, `subjectErase` writes one
`allowed` record per completed erase and a `failed` record per attempt that threw: `name` the job,
`primitive: 'action'`, `surface: 'job'`, `input: { subject, run }` — the entity and the run id,
never the subject's key, which an app may make an email. At least once: a sink dedupes on
`idempotencyKey` (`<job>:<runId>`). A sink that refuses fails the run; one refusing every attempt
can hold no record, and the dead-lettered run is the trail.

`gdpr.job.test.ts` proves the property, not the shape: a covered erase leaves no marked value of the
person in any marked table, and a declaration missing one column is named and does leak it.

## Outbound webhooks are jobs too

`webhook()` is a factory over `job()` and delivers **one event to one endpoint**. Retry with
backoff, disable-after-N and the ledger are all per-endpoint facts, so the endpoint is the unit: a
job that fanned out inside one body would retry every subscriber because one of them was down.
**Which endpoints exist is the app's** — the fan-out is your own `for` loop over your own
subscription table, one `enqueue` per endpoint.

```ts
import { memoryWebhookLedger, webhook } from '@ultimat3/jobs';

declare const db: {
  endpoints: {
    byId(id: string): Promise<{ id: string; orgId: string; url: string; secret: string } | null>;
  };
  events: { byId(id: string): Promise<{ topic: string; body: string } | null> };
};

export const deliver = webhook({
  name: 'partner.webhooks',
  // The org that owns the endpoint, carried on every enqueue — or `tenant: 'none'` for endpoints
  // no tenant owns. `tenant` is synchronous over the input, so the org rides beside the two ids.
  tenant: ({ orgId }) => orgId,
  // Read once per ATTEMPT and never checkpointed: the endpoint carries a secret, and a step's
  // output is written to `x_job_steps`.
  endpoint: ({ endpointId }) => db.endpoints.byId(endpointId),
  event: ({ eventId }) => db.events.byId(eventId),
  ledger: memoryWebhookLedger(), // dev only — a bounded ring in one heap; a fleet: postgresWebhookLedger({ executor })
  disableAfter: 10,
  timeout: '10s', // one attempt, and the request inside it: a silent receiver holds a worker slot no longer
});

// The fan-out is yours, because the subscription table is yours.
declare function subscribersOf(topic: string): Promise<readonly { id: string; orgId: string }[]>;
declare const event: { readonly id: string };

for (const endpoint of await subscribersOf('orders.paid')) {
  await deliver.enqueue({ endpointId: endpoint.id, eventId: event.id, orgId: endpoint.orgId });
}
```

The delivery carries three headers beyond `content-type`, and the signature is over
`v1:<timestampSeconds>:<eventId>:<topic>:<body>`:

```
x-ultimate-webhook-id:        evt_01HZ
x-ultimate-webhook-topic:     orders.paid
x-ultimate-webhook-signature: t=1700000000,v1=<hex hmac-sha256>
```

The receiving half is `verifyWebhookSignature(request, { secret })` in `@ultimat3/http`. The format
itself — the canonical string, the mac and the header names — is **one module in `@ultimat3/core`**
(`webhook-signature.ts`), imported from `@ultimat3/core` by both packages and re-declared by
neither: this package signs, `http` verifies, and neither may import the other, so the one copy
lives at the tier both can reach. A receiver or a test imports `WEBHOOK_SIGNATURE_HEADER`,
`webhookSignature` and the rest from `@ultimat3/core` — 25.0.0 dropped this package's
re-exports (`X_HELPER_COPY`). Same argument `timing-safe-equal.ts` makes for itself.

| Rule | Why |
|---|---|
| the timestamp is **inside** the mac | a captured delivery re-dated to slip back into a receiver's freshness window no longer verifies |
| the timestamp is SEND time, not event time | a retry three days later signs again now, so the window measures the request rather than the age of the fact |
| `:` is refused in an id or a topic | one mac over `v1:t:evt:01HZ:orders.paid:<body>` would otherwise authenticate two different id/topic splits — the same delivery under a label the sender never wrote |
| the endpoint's own `headers` merge **under** the framework's | an endpoint row that could set `x-ultimate-webhook-signature` is an endpoint row that can forge one |
| `redirect: 'manual'` | following a 3xx would re-POST a body signed for one host to whatever the receiver named |
| the endpoint is never checkpointed | a `step.run` output lands in `x_job_steps`, and the endpoint carries the secret |
| every attempt is recorded **before** the throw | a failure the ledger cannot see is a failure the consecutive count cannot see, which is an endpoint that never gets disabled |
| a `Retry-After` the receiver names is honoured | `X_WEBHOOK_DELIVERY_THROTTLED` carries `meta.retryAfterSeconds`, which the nack waits out — read by core's `retryAfterSecondsOf` (delta-seconds, or an HTTP-date against the response's own `Date`; `0` or a past date is unstated), clamped by `retry.maxDelay`, plus core's `jitterStatedDelay` spread so deliveries handed one instant do not wake together |
| `WebhookLedger.isDisabled(endpointId)` is asked before every socket, beside the row's own `disabled` | `disableAfter` writes only the ledger: a verdict nobody asks for again is an endpoint that keeps receiving POSTs. Answer it from the column your `disable` sets |
| the deadline and a lost lease abort `fetch`; a failure that abort caused writes no ledger row | the nack behind them hands the job to another worker at once, so a request left open is a duplicate delivery, and an abandoned attempt's failure would count toward `disableAfter` |
| the DRAIN never aborts a POST already on the wire; it stops one not yet sent | torn down, the job goes to the next pod, which re-POSTs the same event on every deploy. Finished, it is recorded like any other outcome — a real failure during the drain included |
| re-enabling is always yours | an endpoint the framework un-disabled on its own is a retry loop with no end |
| `WebhookLedger` is a seam, not a table | retention is seven years for one business and thirty days for the next, so shipping a schema would ship one of those answers |
| an org-owned delivery carries `orgId` on its input | `tenant` is a synchronous function of the input, so an org looked up from the endpoint id would be a read before the run has an org to read under. `tenant: ({ orgId }) => orgId` needs it on every enqueue, and both seams are handed it. A tenant that reads no `orgId` (`'none'`, or 25.0.0's `({ endpointId }) => …`) enqueues without one, as before |
| the payload's org is the run's org, or the delivery dies | a tenant that names no org for the payload, or an `orgId` that is not the org the run is under (with `tenant: 'none'`, any `orgId`), is `X_JOB_TENANT_MISMATCH` before either seam reads — **terminal**, dead-lettered on attempt 1, because the same row is refused on every attempt and by `x jobs retry` |

**Upgrading a webhook to `tenant: ({ orgId }) => orgId`.** Deliveries already queued without an
`orgId` dead-letter on their next attempt with `X_JOB_TENANT_MISMATCH`, and a retry cannot add the
field. Drain the queue before deploying the new declaration, or re-enqueue what dead-letters with its
org: `x jobs list --state dead --name partner.webhooks --json`, then `deliver.enqueue({ endpointId, eventId, orgId })` for each.

**Set `timeout`, below the drain budget.** A webhook has none unless you declare one, and says so at its
first delivery (`webhook.no_timeout`): an endpoint that accepts and never answers holds a worker slot
for about five minutes per attempt, and the next major gives `timeout` a default. A
POST on the wire when SIGTERM lands runs until the receiver answers. With a `timeout`, a drained
request is still torn down at the attempt's deadline — where `executeJob` hands the job on — and
writes no ledger row. Without one, the only bound is the worker's drain budget (`drain.workerDeadlineMs`,
else `drain.deadlineMs`, in `app.config.ts`), 25 s by default. About a second before that is over the
row is handed back UNCOUNTED (`jobs.worker.drain-handed-back`) and another worker delivers the event
again at once, though the receiver may already have processed it. A row whose hand-back does not land
by the deadline (`jobs.worker.drain-abandoned`), or whose worker is killed outright, is left to its
lease: it comes back when that lapses, as a counted attempt.
`timeout: '10s'` against the default budget ends every drained delivery inside it.

## Inbound webhooks are jobs too

`webhookReceiver()` is the twin of `webhook()`: a factory over `job()` plus the plain `Route` that
feeds it. The route reads the exact bytes under `maxBytes`, asks your `verify`, enqueues the
payload it answered with `outbox: false`, and only then answers `200 { ok: true, eventId,
deduped }`. `handle` is the job's body and receives that payload, already verified. **No vendor
verifier ships**: `verify` is a plain function. Two SCHEMES ship as helpers returning one —
`standardWebhooks()` and `hmacSignature()`, below — and `verifyBodyHmac` from `@ultimat3/http`
stays the building block for anything else. **Declaring it is its registration**: list it in `defineApi({ jobs })`, and both boots mount
its routes (`webhookReceiverRoutes()`), with no `runtime.ts` line.

```ts
import { verifyBodyHmac } from '@ultimat3/http';
import { webhookReceiver } from '@ultimat3/jobs';

export const vendorEvents = webhookReceiver({
  name: 'vendor.events',
  path: '/hooks/vendor/:account',
  tenant: 'none',
  verify: (inbound) => {
    const { text } = verifyBodyHmac({
      bytes: inbound.bytes,
      secret: Bun.env['VENDOR_SECRET'] ?? '',
      given: inbound.headers.get('x-vendor-signature'),
      encoding: 'hex',
    });
    // The id from the SIGNED bytes: an unsigned header would replay one signature forever.
    const id = /"id":"([^"]{1,256})"/.exec(text ?? '')?.[1] ?? '';
    return { eventId: id, payload: { text } };
  },
  handle: async ({ eventId, payload }) => ({ eventId, payload }),
});
```

| Rule | Why |
|---|---|
| nothing is parsed before `verify`, and no content type is required | a schema that answers first turns a vendor's shape change into a refusal, and XML, `octet-stream` or no type would never reach the check |
| `verify` answers `{ eventId, payload }` after the mac check, and `handle` receives the payload | a retry an hour later must not re-verify against a 5-minute window; what the queue holds was verified once, at the door |
| `eventId` comes from verified data, 1–256 printable ASCII characters | it is the dedupe key, so an unsigned one replays a captured signature under fresh ids. Anything else is `X_WEBHOOK_EVENT_ID_INVALID` (422), never echoed, never a 5xx a vendor retries forever |
| the ack follows the durable row | `outbox: false`: the row is written, not staged behind a commit. An enqueue failure is 503 + `Retry-After` (`X_WEBHOOK_RECEIVER_UNAVAILABLE`), so the vendor redelivers |
| dedupe is the live window | a live redelivery answers `deduped: true`. After the job settles, `handle` runs again: at least once, and the seen-set is your table — a claim before the enqueue would lose the event if the enqueue failed |
| the payload is JSON, `.sensitive()` | `x jobs show` prints `[redacted]`. It stays until `jobs.doneRetentionMs` / `deadRetentionMs` |
| `verify` may answer `{ answer: Response }`, and `handshake` mounts `GET` | a subscription confirm or a challenge is the vendor's protocol; nothing queues |
| `.routes()` is set on the job handle in place, never on a copy | `isJobHandle` proves the object `job()` built, so `defineApi({ jobs })` registers it like any job |
| the path is absolute and outside `/api` and `/_x` | `X_WEBHOOK_RECEIVER_INVALID` at declaration, beside a missing `verify`/`handle` or a bad `maxBytes` |

### Signature schemes: `standardWebhooks()`, `hmacSignature()`

Each returns a `verify` (`SchemeVerify`): the mac checked in constant time under every secret of a
rotation list, then the window (so `X_WEBHOOK_SIGNATURE_STALE` always means authentic, timestamped outside the allowed clock skew — too old or too far ahead),
then YOUR `event` mapping of the `SignedDelivery` (`bytes`, strict-UTF-8 `text`, `json`,
`timestampSeconds`, `id`) to `{ eventId, orgId?, topic?, payload }`. A bad signature is
`X_WEBHOOK_SIGNATURE_INVALID` (401); a secret that cannot key a mac is `X_CONFIG_INVALID` where the
helper is CALLED — so build it per delivery, inside `verify`: one at module scope throws at import
when the secret is unset, and that kills the boot scan, `x build` and every role that lacks it.

```ts
import type { WebhookInbound } from '@ultimat3/jobs';
import { hmacSignature, standardWebhooks, webhookReceiver } from '@ultimat3/jobs';

declare function orgOf(json: unknown): string;
declare function deliveryIdOf(json: unknown): string;

// Standard Webhooks (Svix senders): webhook-id / webhook-timestamp / webhook-signature `v1,<b64>`.
// Default event: eventId = the SIGNED webhook-id, payload = the JSON body, topic = its `type`.
export const billingEvents = webhookReceiver({
  name: 'billing.events',
  path: '/hooks/billing',
  tenant: ({ orgId }) => orgId,
  // Per delivery: an unset secret refuses THIS route's requests, never the import.
  verify: (inbound) =>
    standardWebhooks({
      secret: [Bun.env['BILLING_WEBHOOK_SECRET'] ?? ''], // whsec_…; list the old one while rotating
      event: ({ id, json }) => ({ eventId: id ?? '', orgId: orgOf(json), payload: json ?? null }),
    })(inbound),
  handle: async ({ payload }) => payload,
});

// GitHub: X-Hub-Signature-256 = sha256=<hex HMAC-SHA256(body)>; the id from the signed body.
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

| Option (`hmacSignature`) | Meaning |
|---|---|
| `header`, `algorithm` (`sha1`/`sha256`), `encoding` (`hex`/`base64`), `prefix?` | where the mac is and how it is written; the prefix is compared, never stripped |
| `timestampHeader?`, `toleranceSeconds?` (300) | a signed unix-seconds timestamp and its window, both directions; a tolerance with no timestamp header is `X_CONFIG_INVALID` |
| `signedFrame?: { before?, between? }` | what the mac covers when a timestamp is signed: `<before><timestamp><between><body>`, default `{ before: '', between: '.' }`; Slack is `{ before: 'v0:', between: ':' }`. Framing, never a callback: the verifier places the timestamp itself, so no declaration leaves it out of the mac. Without `timestampHeader`: `X_CONFIG_INVALID` |

Only the symmetric `v1` of Standard Webhooks is read; asymmetric `v2a` is not shipped. A Svix sender
writes `svix-*` headers: `standardWebhooks({ secret, headerNames: { id: 'svix-id', timestamp:
'svix-timestamp', signature: 'svix-signature' } })` (`@ultimat3/mail`'s Resend receivers do). The
window is held to the millisecond; `toleranceSeconds` may be fractional.

### A durable delivery ledger: `postgresWebhookLedger()`

`webhook({ ledger })` takes `memoryWebhookLedger()` in dev and `postgresWebhookLedger({ executor })`
for a fleet: `x_webhook_attempts` (one row per attempt) and `x_webhook_endpoints` (the consecutive
failure count, in one upsert with the attempt row, and the disable verdict, first reason kept).
The mechanism's disable is conditional on the count (`disable(id, reason, { atLeast })`): an
`enable(id, { tenant })` landing between a failing attempt's `record` and its `disable` is never
undone, and that attempt is a retried failure rather than `X_WEBHOOK_ENDPOINT_DISABLED`. An attempt
that records AFTER the enable counts from zero: at `disableAfter: 1` it disables the endpoint again. An app ledger honours `atLeast` the same
way, in the same write as its verdict.
Retention is yours: call `ledger.prune(olderThanMs)` from a `task()` at your window — the count lives
on the endpoint row, so pruning never lowers it. `ledger.enable(endpointId, { tenant })` re-enables a repaired
endpoint — the tenant it was delivered under, `tenant: undefined` for a `tenant: 'none'` one.

A factory built over it names its shapes from here, never re-derived: `WebhookInbound` (what
`verify` is handed), `ReceivedEvent` / `ReceivedEventFacts` (the recorded event), and
`WebhookHandleArgs` (what `handle` is handed).

## Double-entry postings are jobs too

`ledger({ name, tenant, book })` is a factory over `job()`. Its input is a posting — `{ key,
entries: [{ account, amount: Money }], orgId? }` — and its run refuses, before a line is written,
anything that is not balanced Money; then it writes every line in ONE durable step through the
app's `LedgerBook`. No provider, account plan or currency policy ships (axiom 8): the accounts
are your strings, the table is your entity.

```ts
import { defaultDriver, entity, integer, money, text } from '@ultimat3/entity';
import { entityLedgerBook, ledger } from '@ultimat3/jobs';

// The app's lines: keyed (postingKey, line) — (orgId, postingKey, line) when tenanted, where a key
// is one posting PER TENANT and the posting's `orgId` fills the tenant column.
export const ledgerLines = entity('ledger_lines', {
  columns: { postingKey: text(), line: integer(), account: text(), amount: money() },
  primaryKey: ['postingKey', 'line'],
});

export const postPayment = ledger({
  name: 'payments.post',
  tenant: (posting) => posting.orgId ?? 'none',
  book: () => entityLedgerBook({ driver: defaultDriver(), entity: ledgerLines }),
});

await postPayment.enqueue({
  key: 'pay_123',
  entries: [
    { account: 'cash', amount: { minor: 1299, currency: 'EUR' } },
    { account: 'revenue', amount: { minor: -1099, currency: 'EUR' } },
    { account: 'vat-payable', amount: { minor: -200, currency: 'EUR' } },
  ],
});
```

| Rule | Why |
|---|---|
| every currency's entries sum to zero, each on its own (`X_LEDGER_UNBALANCED`) | an FX posting balances in EUR and in USD separately; netting across currencies is the error |
| `minor` a safe integer, the currency ISO 4217, one `scale` per currency, a non-blank account, at least two entries (`X_LEDGER_ENTRY_INVALID`) | no float money; a sum across two scales is not a sum |
| both refusals TERMINAL | the posting is the input: attempt five sees the same entries |
| idempotent by key: the job's live key is `<name>:<key>`; the book writes a key once per tenant, `(tenant, postingKey, line)` | a retry, a replay or a second enqueue of `pay_123` posts it once — `entityLedgerBook` is one `insert … on conflict do nothing` |
| `assertBalancedPosting(posting)` is exported | the action that enqueues refuses at the request, before a row is queued |
| a key already stored with other lines — another count, another line — is `X_LEDGER_POSTING_CONFLICT` (409, terminal), nothing written | a superset under one key would store only the new lines beside the old: an unbalanced book. A correction is a new key. The Postgres book inserts and reads the key back in ONE transaction |

A payment provider's webhook is a `webhookReceiver()` whose `handle` enqueues the posting, keyed
by the provider's own id — the receiver dedupes the delivery, the ledger dedupes the posting.

## The deadline cancels

A job's `timeout` aborts `ctx.signal` **before** it fails the attempt, because the nack that
follows makes the job claimable by another worker — a body still running past it is a second
copy of one job.

```ts
import { job, t } from '@ultimat3/jobs';

declare function save(body: string, options: { signal: AbortSignal }): Promise<void>;

export const mirrorFeed = job({
  input: t.object({ feedId: t.uuid, url: t.url }),
  idempotencyKey: ({ feedId }) => `mirror-feed:${feedId}`,
  tenant: 'none',
  retry: { attempts: 3, backoff: 'exponential' },
  timeout: '2m',
  stepTimeout: '30s',
  run: async ({ input, ctx, step }) => {
    const res = await fetch(input.url, { signal: ctx.signal }); // stops at the deadline
    const body = await res.text();
    await step.run('save', (signal) => save(body, { signal })); // the step's own ceiling too
  },
});
```

Nothing can kill a body that ignores the signal, so the durable state is fenced: past the
cancel every step write is refused with `X_ABORTED`, a step not started yet does not start
(`As of 2026-12-25`), and a run that finishes anyway is logged
as `jobs.timeout.abandoned` — the one way to find a handler that never reads `ctx.signal`.

**SIGTERM fires the same signal, late** (`As of 2026-10-05`). A draining worker stops claiming and
cancels nothing; `DRAIN_CANCEL_MARGIN_MS` (2 s) before the drain's wait for running work ends, a little
before the shutdown deadline (`ShutdownReason.inflightUntil`), `ctx.signal` aborts with `X_DRAINING`,
naming the worker and the signal, on every job still running. The margin is never more than half of
what is left: 150 ms of a 300 ms budget. A step that completes after that is still recorded, and none
starts. A body that unwinds is **interrupted**, not failed, unless it parks, which suspends it until its
wake, or had failed before: that failure is what goes back, counted. Interrupted, the job goes
straight back to the ready bucket with the attempt uncounted, so `attempts: 1` survives a deploy and
the worker replacing this one claims it at once. Whatever the body stopped with — the reason back
from `fetch`, `throwIfAborted`'s `X_ABORTED`, an app's own error for a child the shutdown killed —
the verdict is read off the signal, not the error. A body that ignores it has its row handed back
half the margin later. A manual `stop()` aborts nothing: it waits for the work it holds.

| The attempt ended by | `JobOutcome` | attempt counted | `jobs_total` |
|---|---|---|---|
| the body returning | `completed` | — | `ok` |
| `step.sleep` / `step.waitForEvent` | `suspended` | no | not counted |
| the body throwing, attempts left | `retried` | yes | `failed` (and `jobs_retried_total{job,code}`) |
| the body throwing, none left or `terminal` | `dead-lettered` | yes | `dead` |
| the same, on a job declaring `retry.deadLetter: false` | `dropped` — the row is `failed` | yes | `failed` |
| the worker's drain (`X_DRAINING` on `ctx.signal`) | `interrupted` | **no** | not counted |
| a cancel, once the run's completed steps are undone | `interrupted`, with `cancelled: true` beside it — the row is `cancelled` | — | not counted |
| a cancel, and the body then throwing or returning | what that would have come to, with `cancelled: true` beside it — no dead letter, no retry, nothing reported. With steps to undo it is `turnedRound: true`: the row is back in the queue, and the attempt that undoes them says `cancelled`. On a driver with no `introspect` (Redis) nothing tells a cancel from a lost lease: the attempt counts as what the body came to, and its line is `jobs.settle.unowned` | — | not counted |
| `whenBusy: 'fail'` over a busy concurrency key — the body never started | `refused` | **no** | `failed` |

Three ceilings, declared on the job and nowhere else (`As of 2026-08` — `stepTimeout` and
`eventPoll` had been implemented in the step runner since 1.0 with no declaration able to reach
them, so no `job()` could ask for either):

| Field | Bounds | Absent |
|---|---|---|
| `timeout` | the whole attempt — aborts `ctx.signal`, then fails it | no attempt deadline |
| `stepTimeout` | ONE `step.run` — aborts that step's signal, then fails the step | no per-step ceiling |
| `eventPoll` | how long a `step.waitForEvent` (its `schema` required) parks between polls | 30s; 15 min on a waking bus |
| `compensates` | `step.run(…, { compensate })` is legal; rows carry `UNWIND_MARGIN` more attempts | false |

A zero or negative `stepTimeout` / `eventPoll` is refused at declaration, the way `concurrency: 0`
is: `withStepTimeout` reads `<= 0` as "no ceiling at all", which is the opposite of what the author
wrote.

## The transactional outbox

```ts
import { type Ctx } from '@ultimat3/core';
import { withTransaction } from '@ultimat3/db';
import { type JobHandle } from '@ultimat3/jobs';

declare const ctx: Ctx;
declare const input: { readonly postId: string; readonly orgId: string };
declare const notifySubscribers: JobHandle<{ postId: string; orgId: string }>;

await withTransaction(async (tx) => {
  const post = await ctx.posts.publish(input.postId, tx);
  await notifySubscribers.enqueue({ postId: post.id, orgId: input.orgId }); // joins `tx`
});
```

The job row is written in the **same transaction** as the business rows; a relay publishes
it after commit. The bug class this removes:

| Without an outbox | Result |
|---|---|
| enqueue, then the transaction rolls back | the job runs against rows that never existed |
| commit, then the process dies before enqueue | the job is lost, silently, forever |

Both are load-dependent, both pass every test you would write, and both produce "the email
went out but the order isn't in the database". Joining the transaction closes the window.
The relay publishes *then* marks published, so a crash re-publishes — and **that repeat meets
the job the first publish made** (`As of 2026-10`): a staged row is published under its own id
(`EnqueueRequest.id`), and `SQL_ENQUEUE` inserts nothing under an id that already names a row,
live or finished. Until then the repeat was collapsed only while the first job was still live —
the conflict target is a partial index over `ready`/`delayed`/`running`/`suspended` — so one
landing after it finished ran the handler again. A job row an operator removed is the one case
left. **Handlers are still at-least-once** — a lease that lapses re-delivers — **so write them
idempotent**: that is the standing contract, not a caveat on this paragraph. A publish that FAILS stops the batch rather than letting later rows
overtake it: `claim()` returns rows in `staged_at, id` order — total, so two relays compose the
same batch in the same order — and an app that stages `createInvoice` then `chargeCard` in one
transaction must never have the charge run first. Set `mode: 'required'` to
make an enqueue outside a transaction an `X_OUTBOX_NO_TX` error instead of a direct publish.

**The ids are known at enqueue time, on every path** (`As of 2026-10`). A staged enqueue used to
answer `runId: ''` and the outbox row's id — neither names a job — so an action that had to say
which run it started had to pass `outbox: false` and give the transaction up. Both ids are
allocated when the row is staged (`x_outbox.run_id`, and the row id IS the job id), so:

```ts
import { job, t } from '@ultimat3/jobs';

export const syncAccount = job({
  input: t.object({ accountId: t.uuid, orgId: t.uuid, requestId: t.uuid }),
  tenant: ({ orgId }) => orgId,
  idempotencyKey: ({ requestId }) => `sync:${requestId}`,
  retry: { attempts: 1 },
  async run() {},
});

export async function start(accountId: string, orgId: string) {
  const queued = await syncAccount.enqueue({ accountId, orgId, requestId: crypto.randomUUID() });
  // The run its events are keyed by and the job a cancel names — inside the caller's transaction.
  return { runId: queued.runId, jobId: queued.id };
}
```

`deduped` is the one answer only the publish can give: a staged enqueue whose idempotency key a
LIVE job already holds creates nothing, and its ids then name no row. So with a named run: an edit
(`onConflict: 'replace'`) that takes a started run's place at its publish runs under the answered `id`. Give a run its own key
(a request id) when the caller keeps the ids.

**It is not on by default, and it is not on until you install it** (`As of 2026-08`). Three
things have to be true in a process:

| Step | Call |
|---|---|
| the table exists | ships in `SQL_JOBS_TABLE` — applying the queue DDL is enough |
| the facade is installed | `setJobsFacade(outboxJobsFacade({ store, driver }, currentTx))` |
| the relay is running | `outboxRelay({ store, driver }).start()` |

`start()` registers the same two shutdown hooks `jobWorker` does — `accept` stops polling
(the worker's also aborts every held job's `ctx.signal`), `close` waits out the pass in flight
under the drain's deadline — and `stop()` hands both back.
`drainOnShutdown: false` opts out, for a caller that drives its own teardown.

with `store = postgresOutboxStore({ executor, txExecutor })`. `txExecutor` is what makes it
transactional: `stage()` runs on the CALLER'S connection, never the pool. With nothing installed,
`jobsFacade()` answers a fallback whose `currentTx` is `() => undefined` and every enqueue
publishes straight to the driver — deliberate, so a script and a test enqueue with no wiring, but
it is a fallback and not the guarantee.

`claim()` is a **claim, not a read** (`As of 2026-08`). `for update skip locked` in a bare select
holds its row locks only until that statement ends — under autocommit, before `claim()` even
resolves — so two relays polling 200ms apart read the same unpublished rows and both publish them.
`SQL_ENQUEUE` collapses that repeat only while the first job is still LIVE, because its conflict
target is a partial index over the live states: a second publish landing after that job finished
inserts a second row and **the handler runs twice**. So the claim stamps `claimed_at` in the same
statement that locks the row, and that stamp is a lease — `claimLeaseMs` (a positive whole number
of ms, default 30s; anything else is `X_INVARIANT` at construction) is how long the rows of a relay
that DIED mid-batch wait before any relay may take them again. A batch a failed publish stopped is
handed back at once through `release`, so a pool blip still costs one poll interval and not a lease
window.

**Every outbox mutation is fenced on the claimant, not just the claim** (`As of 2026-08`).
`release` and `markPublished` both match on `claimed_by`, and `claim()` hands the token back on
each record as `claimedBy`. A relay that stalls past its lease wakes up owning nothing: its late
`release` would otherwise unclaim rows the relay that reclaimed them is mid-publish on (a third
relay claims and republishes them), and its late `markPublished` would retire a row nobody has
published yet — losing the job outright. Both are no-ops now, in the pg store and in the memory
store alike.

What the lease buys, precisely:

| It stops | It does not stop |
|---|---|
| two relays holding one batch — a committed row cannot be claimed twice inside its lease | the handler running twice |
| a lapsed claimant releasing or retiring a newer claimant's rows | a re-publish after the job row was REMOVED (the id is free again) |
| a relay that died mid-batch stranding its rows forever | anything a **non-idempotent** handler does on its second run |
| — | a lapsed visibility lease re-delivering a job that is still running |

The memory store (`memoryOutboxStore`, `x dev` and tests) **drops** a published row —
`retained()` is the relay's backlog, not a running total; the pg store keeps `published_at` as
the audit trail this map is not. A relay pass that throws is logged as `jobs.outbox.tick-failed`
and the loop re-arms: an unobserved rejection would end the process with rows still staged. A run
of failing passes — a database restart — is ONE `tick-failed` line, then one
`jobs.outbox.tick-recovered` carrying `failures`, the count (a new cause mid-streak is a new
`tick-failed` line, with the streak it ends as `previous`); the worker (`jobs.worker.tick-*`) and
the scheduler (`jobs.scheduler.tick-*`) log their loops the same way (core's `failureStreak`).

`relay.stop()` is **async and joins the pass in flight** — `await` it before closing the database,
the way `worker.stop()` and `scheduler.stop()` are awaited. A pass is a publish followed by a
`markPublished`, and a caller that returned between the two closed the pool under the row it was
about to mark. `relay.stop(deadlineAt)` binds the deadline LATE: a shutdown landing on a manual `stop()` bounds the wait already in flight, and the earliest deadline wins.

## Drivers

One interface: `enqueue`, `claim` (visibility timeout), `ack(jobId, { workerId, claim, durationMs? })`,
`nack(jobId, { workerId, claim, … })` (backoff), `heartbeat`, `stats`, plus optional `introspect`,
`backfills` and `leases`. Both settles are fenced on the CLAIM — `claimOf(claimed)` is the
`{ workerId, claim }` a `ClaimedJob` carries — and answer whether they landed. Zero job-code change
between them — swapping is `jobs: other` in `apps/<app>/runtime.ts`, and there is **no
`jobs.driver` config line**: `JobsConfig.driver` has no reader and boot always builds
`postgresJobDriver`. A driver's author imports the port (`JobDriver`, `EventBus` and their types),
the errors a driver throws and the installers from **`@ultimat3/jobs/adapter`** — never the `.`
barrel, which carries no installer (`adapter.test.ts`).

| Driver | Status | Backing | Use |
|---|---|---|---|
| `pg` | **default** | `SELECT ... FOR UPDATE SKIP LOCKED`, a partial unique index on `(name, coalesce(tenant_id, ''), idempotency_key)` over live rows (`x_jobs_name_tenant_idempotency_live_idx`), lease-based leader, `x_job_leases` | zero-infra start, most apps |
| `redis` | complete, `As of 2026-10` | core's `redisClient()` (`@ultimat3/core/redis`); one Lua script per operation, sent as `EVALSHA` (40 bytes, not the claim's 2.5 KB) with an `EVAL` fallback on `NOSCRIPT` (`driver-redis-eval.ts`), every key in one `{hash tag}` slot | a queue off the database; no `introspect`, `backfills` or `leases` |
| `memory` | complete | in-process maps | `x dev`, tests |

**`redisJobDriver({ client?, prefix?, clock?, doneTtlMs?, deadTtlMs? })`** passes `@ultimat3/testing`'s
`jobDriverConformance`, the suite the other two pass, and `driver-redis.live.test.ts` runs one
script of operations on it and on the memory driver and compares every answer. Installed with
`jobs: redisJobDriver()` in `apps/<app>/runtime.ts`, imported from its own entry
`@ultimat3/jobs/redis` so the barrel every role boots carries none of it; the client reads `REDIS_URL`.
What it does not carry: `introspect` (so `x jobs show`/`retry`/`cancel` and queue pauses answer
for Postgres only), `backfills`, and `leases` — a job declaring `concurrency` refuses
`jobWorker().start()` (`X_JOB_CONCURRENCY_UNENFORCEABLE`). A `done` row and its steps expire
after `doneTtlMs` (a week; `0` keeps them); a `dead` or `failed` row (an expired one included),
its steps and its set entry after `deadTtlMs` (default `JOBS_DEAD_RETENTION_MS_DEFAULT`, 90 days,
pg's `jobs.deadRetentionMs`; `0` keeps them) `As of 2026-11`. A debounce fence
(`onConflict: 'replace'`) is one `debounce:<key>` that expires with its row: a key debounced once
holds nothing past its row's life. **One clock** `As of 2026-11`: with no `clock` injected, every
lease, retry, settle debt and gauge is measured on the SERVER's (`TIME` in the script), never a
pod's — two pods whose clocks disagree cannot both hold one row, as pg's `now()` guarantees; an
injected `clock` (a test's frozen one) decides them instead. `runAt` stays the enqueuer's, as on
pg. The outbox still
stages in Postgres — the relay publishes committed rows onto it with their ids. The NATS stub
deleted in 25.0.0 stays deleted.

**Redis down refuses, it never waits** `As of 2026-11`. The driver takes core's `redisClient()`,
not `Bun.redis`: no offline queue, so a command while disconnected is refused at once, and a
reconnect loop that never gives up, so a restarted server is back on every pod with no restart.
`Bun.redis` blocked an `enqueue` while it retried (31 s, measured on a stopped server), then
stayed closed after its retries ran out. A refusal for want of a connection (`ERR_REDIS_CONNECTION_CLOSED`) is
`X_DRIVER_UNAVAILABLE` (`driver-redis-refusal.ts`), on `enqueue` and on `claim` alike; nothing was
queued, so the same call is safe to repeat. Catch it where a queued retry was implied. A server's
own error reply passes through unmapped. There is no per-command deadline here — a stuck command
has the request's. A `client` handed in keeps its own behaviour and still gets the mapping.

The pg SQL lives verbatim in `src/driver-pg-*sql.ts` (`SQL_CLAIM`, `SQL_ENQUEUE`, `SQL_NACK`, …)
so an agent debugging a stuck queue can read and run the exact statement. The barrel exports
only what another package runs: `SQL_JOBS_TABLE` (the install), `JOBS_TABLE_STORAGE` (`x_jobs`
at fillfactor 80, the room a lease renewal's HOT update needs) and `JOBS_STORAGE` (that one plus
the autovacuum triggers of `x_outbox`, `x_job_workers` and `x_scheduler_state`, small tables
Postgres' defaults leave mostly dead) — `x db migrate` reports drift off each — 25.0.0 took the rest
off, `SQL_CLAIM` and `SQL_OUTBOX_RELEASE` included (their array-parameter proofs are this package's
`driver-pg-array.live.test.ts`).

**A lease that lapses on a row's final attempt is buried by the claim.** `claim` re-takes a
`running` row whose lease lapsed — the worker died — but one already at `attempt >= maxAttempts`
is settled `dead` in the claim statement itself (`SQL_CLAIM`'s second arm; `isFinalAttempt` on the
memory driver), with `lastError` set to `LEASE_LAPSED_FINAL_ATTEMPT`, counted `dead`, and never
handed out: a job that kills its worker reaches the dead-letter queue after `retry.attempts`
claims instead of taking a worker per visibility timeout, forever. The pass is told through
`ClaimOptions.onExhausted(rows)` — at most once per pass, once per row — and `announceExhausted`
(`claim-exhausted.ts`) is what a claim round does with them: `jobs.claim.exhausted` at `error`, and
the job's `onSettled`, and the worker's claim round does exactly that. The row carries
`maxAttempts` and not the policy, so the CALLER names the jobs declaring `retry.deadLetter: false`
(`ClaimOptions.dropExhausted` — the worker reads them off its registry): those rows are buried
`failed` and announced `dropped`, every other one `dead` / `dead-lettered`. A caller that names
none buries every such row `dead`.

**A claim answers two more things, and every driver's conformance holds both**
(`job-driver-checks-claim.ts`). Each claimed row carries its run's step records
(`ClaimedJob.steps`, oldest first — `[]` on a first attempt), so an attempt replays without a
`steps.list` round trip, and its settle reports the runner's view instead of listing again. A claim
that took NOTHING, asked with `ClaimOptions.onEmpty`, says how long until a row of those queues can
next be taken — `null` when none waits or is held — which is what an idle worker rests on (see
*Idle cost and pickup latency*). A claim that cannot vouch for a run's steps leaves `steps` out, and never
answers `[]` for them: on Postgres, a run taken over from a lapsed lease, whose old worker may have
recorded a step as it was claimed. The worker then lists them once the claim has committed, before the
body, for as long as the lease lasts; a list that keeps failing hands the row back uncounted. A claim you
execute by hand may omit them too: the runner lists.

A driver you write reads a nack's target state through `nackState(options)` — `dead`
(`deadLetter`), `failed` (`fail`, terminal and out of the dead-letter queue), `suspended` (`park`)
or `ready` — so a new branch cannot land in one driver and not another. Its lease store implements
`holders(key)`: the live holders of one key, in slot order.

## Roles

| Role | Entry | Behaviour |
|---|---|---|
| `worker` | `jobWorker({ driver, context, queues, concurrency, maxInFlight })` | per-queue pools under one optional process cap, lease heartbeat, SIGTERM drain: stop claiming → finish in-flight → close. `concurrency` is a number for every queue or a table per queue; a queue it does not name gets core's `JOBS_CONCURRENCY_DEFAULT` (8 — this package's own default was 5 before 25.0.0). `maxInFlight` caps the runs held across EVERY queue (app config `jobs.maxInFlight`; unset: no cap) — [Limits](#the-process-cap-maxinflight) |
| `scheduler` | `jobScheduler({ driver, leader, state })` | one dispatch round at a time, catch-up policy, SIGTERM drain: stop dispatching → finish the round → release the lock |

Both roles register the same **pair** of hooks and bound the `close` half the same way. The
scheduler's abandoned case differs in one respect: a round still enqueueing keeps the lease rather
than handing it back, because promoting a standby onto an occurrence this node is mid-dispatch for
is the double-fire leader election exists to prevent. The lease row expires on its own.

The worker's drain is **two shutdown hooks**, one per phase: `accept` stops claiming and returns
immediately, `close` waits out the in-flight jobs and closes the driver. A running job is counted
with core's `beginWork()`, so the wait for it happens in the drain's own in-flight phase rather than
inside a hook — one hook doing all of it spends the whole drain
budget in `accept`, where every other role's "stop taking work" is still queued behind it.

**The `close` hook's wait is bounded by that same budget**, because nothing can kill a handler that
ignores `ctx.signal`: its row is handed back uncounted at the cut-off above, and another worker may run
it beside that body. A hand-back that has not landed by the deadline is `jobs.worker.drain-abandoned`
(warn): the worker closes the driver and reaches `stopped`, and the row comes back when its lease
lapses — which is what at-least-once already promises. Raise the budget past your slowest job rather than relying on
the wait: `drain: { workerDeadlineMs: 600_000 }` in `app.config.ts`, with a kill timer at least as
long. A `configureLifecycle` call is overwritten by that section at boot. A manual `await worker.stop()` has no budget and waits as long as its jobs take.

`driver` and `context` are the two required keys on `WorkerOptions`; everything else defaults.
`context: () => Ctx` supplies the ambient `Ctx` a job run executes under — the app wires its ALS
and its tenant there, and a worker with no way to build one would run every handler as nobody.

**Pass `state` and `leader` in any real deployment.** The defaults are a `Map` and "always the
leader", and both fail silently: with no durable watermark a redeployed scheduler arms to tomorrow
and never detects the occurrence the pod it replaced dropped (`catchUp` and `maxCatchUp` are inert
— "missed" is relative to a watermark that no longer exists), and with no election a rolling
update runs two leaders.

```ts
import {
  postgresLeaseLeader,
  jobScheduler,
  type JobDriver,
  type PgExecutor,
  postgresSchedulerState,
} from '@ultimat3/jobs';

declare const driver: JobDriver;
declare const executor: PgExecutor;   // see "A `PgExecutor`" below

jobScheduler({
  driver,
  state: postgresSchedulerState(executor),
  leader: postgresLeaseLeader({ executor }),
});
```

`postgresLeaseLeader` and not `postgresLeader`: `pg_try_advisory_lock` is scoped to a Postgres
*session*, and the executor this package is handed is a **pool** — the lock is released the moment
that connection goes back to it, so every node reads itself as leader. The lease is a row with an
expiry and needs no connection affinity. `acquire()` is also the renewal, called every round, which
is how a demoted node finds out.

What a round costs the watermark table: nothing while idle (the leader remembers each watermark),
ONE `watermarks(names)` read on a cold round — a boot or a new leader — and one fenced fire per
occurrence. A hand-written `SchedulerState` without `watermarks` is asked `lastFiredAt` per task.

```ts
import { type AnyJobHandle, task } from '@ultimat3/jobs';

declare const sendDigest: AnyJobHandle;   // the job this cron puts on the queue

export const nightlyDigest = task({
  cron: '0 3 * * *',
  tz: 'UTC',                      // REQUIRED — a cron without a timezone is a bug
  enqueue: () => [[sendDigest, {}]],
});
```

`tz` is required by the type *and* validated against the runtime's IANA database, because a
non-empty string is not a timezone: `tz: 'Bogota'` would resolve every occurrence in UTC and
run five hours off, silently, forever. `0 3 * * *` in a DST zone runs twice or zero times on
the switch day. Catch-up after downtime is explicit: `skip` (default) fires the latest missed
occurrence and drops the older ones, `run-once` fires the earliest missed one, `run-all` fires
every one of them. `maxCatchUp` (default 10) bounds the WALK for `run-all` and `run-once`: one
tick walks at most that many occurrences forward from the last fire. `skip` is not bounded by it —
after a long outage it fires the TRUE latest missed occurrence, found by bisection over the gap
(about 25 cron evaluations for three hours, 35 for a year), and moves the watermark there.

`run-once` fires **once**, not once per tick. Dropping the rest means the watermark passes them
too, so a scheduler back up after a day down enqueues one catch-up and then waits for the next
real occurrence. It used to leave the watermark on the occurrence it had just run, which made an
hourly task fire 24 catch-ups a second apart.

### A `PgExecutor`

`PgExecutor` is one method — `query(text, values)` — and there is ONE builder for it:
`@ultimat3/db`'s `dbExecutor()`, which the boot uses too (`dbExecutor(() => client)`). It resolves
its client per statement — by default the installed one, which inside `withTransaction` is the
transaction's own connection — and that client already speaks `(text, values)` and decodes `jsonb`.
Outside the boot — a test, a script — hand it the client to stay on:

```ts
import { dbExecutor, postgresClient } from '@ultimat3/db';
import type { PgExecutor } from '@ultimat3/jobs';

const client = postgresClient({ url: 'postgres://localhost:5432/app_test' });
export const executor: PgExecutor = dbExecutor(() => client);
```

| Not this | Because |
|---|---|
| `{ executor: Bun.sql }` | `Bun.sql` is a tagged template with no `.query(text, values)`: the first claim is a `TypeError` |
| a hand adapter over raw `Bun.SQL`'s `unsafe(text, values)` | observed `As of 2026-10`: a `$n::jsonb` parameter is encoded twice unless the client is built with `prepare: false`, and a JS array is refused where the statement expects `text[]` (`SQL_CLAIM`'s `unnest($1::text[])`) unless it is written as an array literal. `@ultimat3/db`'s client handles both |

## Idle cost and pickup latency

A queue with nothing to do costs almost nothing, and a job starts when it is committed — whichever process committed it.

| Loop | While there is work | While idle | Claims per idle minute |
|---|---|---|---|
| `worker` | a claim per queue every `pollIntervalMs` (250 ms) | with a proven wake and a driver that announces its enqueues (`JobDriver.wake`: Postgres, memory — not Redis), RESTS until the next row is due — at most `IDLE_REST_MAX_MS` (60 s) — from the second empty pass after work or a wake; otherwise the wait doubles to `idlePollMaxMs`. Each pass is ONE claim over every queue with a free slot | ≤ 1 with a proven wake (was 12), 30 without (was 240 per queue) |
| outbox relay | a claim every `intervalMs` (200 ms) | the same: rests until a held row's lease lapses, at most 60 s, with a proven wake; doubles to `idlePollMaxMs` without | ≤ 1 with a proven wake (was 12), 30 without (was 300) |
| `scheduler` | one round every `tickIntervalMs` (1 s) | a round reads no store and resolves no cron: watermarks are held in memory while it leads, the lease is renewed every `renewEveryMs` (a third of its 60 s TTL — 20 s) | 3 statements, for any number of tasks (was 2T+1 a second: 4,321 a minute at 35 tasks) |

`idlePollMaxMs` defaults to `IDLE_POLL_CEILING_MS` (2 s), and to `WOKEN_IDLE_POLL_CEILING_MS` (5 s) while `wakeIsLive()`. Declared, it is the ceiling either way, the rest included.

The rest. An idle loop's claim (`SQL_CLAIM_IDLE`, `SQL_OUTBOX_CLAIM_IDLE`) answers, when it took nothing, when the next row can be taken — `ClaimOptions.onEmpty` / `OutboxStore.claim(limit, { onEmpty })`. Measured `As of 2026-11-12` on the embedded Postgres under fake timers, every statement counted at the executor, and held there by `idle-hour.job.test.ts`: an idle worker on two queues plus a relay, wake live, issue 180 statements an hour (120 claims, 60 depth reads) where the 31.12.0 sources issued 1,680 (1,440 claims, 240 depth reads). With the registry renewal (180), a scheduler leader's lease (180) and the counter fold (3): 543 an hour, from 2,418.

| What the old 5 s poll caught | Now caught by |
|---|---|
| a row due by the clock (`runAt`, a retry's backoff) that the claim saw waiting | the rest ends at its due time: `min(run_at)` over ready, delayed and suspended rows, one seek of `x_jobs_claim_idx` per open queue |
| a row ANOTHER process queued during the rest, due inside it | its enqueue notifies (`notifyJobReady` announces a row due within `WAKE_DUE_WITHIN_MS` = `IDLE_REST_MAX_MS`, 60 s); the woken pass re-reads the horizon and the worker rests until the row is due. Due further out, the rest ends first |
| a retry or `step.sleep` handed back by a worker that then stops | the stopping worker announces it (`JobDriver.wake`), so the workers resting on an older horizon re-read theirs |
| a second enqueue in the slot a woken worker's notification already used | the woken worker's first empty pass keeps the floor; only the second rests (`IdleBackoff.settled`) |
| a crashed worker's lapsed lease; a dead relay's batch | the rest ends when the lease lapses: `min(visible_at)` over running rows; `min(claimed_at) + lease` over held outbox rows |
| a notification lost with its session | the rest is armed in 2 s slices that re-read `wakeIsLive()`: a lost session falls back to the 2 s poll at once |
| a notification lost while the session stayed up | the 60 s bound |
| a resumed queue | `resumeQueue` announces the queue; a paused queue's rows are never a due time |

A busy loop sends the plain claim: the horizon arm is planned on every call (~0.5 ms), so it is asked for only once a pass has come back empty.

### Loop liveness

A process that answers is not a loop that turns. Each long-running loop holds a `loopHeartbeat(name, { tickMs, periodic? })` while it runs: stamped on every timer fire (a rest slice too), held open by every pass. `staleLoops()` lists the running loops past their bound — `livenessBoundMs(tickMs)` = `LIVENESS_TICK_MULTIPLE` (3) ticks, never under `LIVENESS_FLOOR_MS` (177 s: longer than the pool takes to give up a claim Postgres stopped answering, `longestAnswerMs(POOL_PROFILES.worker)`, and than an idle worker rests; 120 s more behind a pooler). The cli's `/healthz` on `METRICS_PORT` answers 503 on any (`packages/cli/src/runtime-liveness.ts`).

| Loop | Heartbeat | Tick | Wedge it catches |
|---|---|---|---|
| `worker` claim loop (`worker-loop.ts`) | `jobWorker`, periodic | `idlePollMaxMs`, else `WOKEN_IDLE_POLL_CEILING_MS` (5 s) | a claim that never returns (`held`), a timer never re-armed (`silent`) |
| outbox relay (`outbox-relay.ts`) | `outboxRelay`, periodic | `idlePollMaxMs`, else `WOKEN_IDLE_POLL_CEILING_MS` (5 s) | a claim or publish that never returns (`held`), a timer never re-armed (`silent`) |
| scheduler dispatch (`scheduler.ts`) | `jobs.scheduler`, periodic | `tickIntervalMs` (1 s) | a round whose lease or fire never answers (`held`), a timer never re-armed (`silent`) |
| `replicator` (cli `role-replicator.ts`) | `realtime.replicator`, event-driven | 10 s, the feed's status interval | a change whose publish never returns (`held`); a quiet feed is healthy |

A stopped or draining loop is not judged: `stop()` releases its heartbeat.

### The wake

`startQueueWake({ listener, executor })` holds ONE `LISTEN` session per worker pod and turns "another process committed" into the signal the idle loops already hear. The boot starts it for the `worker` role.

```ts
import { postgresClient } from '@ultimat3/db';
import type { PgExecutor } from '@ultimat3/jobs';
import { startQueueWake } from '@ultimat3/jobs';

const client = postgresClient({ url: 'postgres://localhost:5432/app_test' });
const executor: PgExecutor = {
  query: <R>(text: string, values: readonly unknown[]) => client.query<R>({ text, values }),
};
// `client.listen` is the session; the pooled executor sends the probe that proves it.
export const wake = startQueueWake({ listener: client, executor });
```

| Statement | Announces | Stays silent when |
|---|---|---|
| `SQL_ENQUEUE` | `pg_notify('x_jobs_wake', <queue>)` | another row of that queue was created in the same `WAKE_SLOT_MS` (250 ms) slot; the row is due more than `WAKE_DUE_WITHIN_MS` (60 s, the longest rest) out; the idempotency key deduped |
| `SQL_OUTBOX_STAGE` | `pg_notify('x_outbox_wake', '')`, delivered on COMMIT | a committed row is already waiting unclaimed |
| `SQL_SCHEDULER_FIRE` | each queue the occurrence filled, once | the watermark refused the fire |
| `SQL_JOB_REQUEUE`, `SQL_JOB_PROMOTE`, `requeueMany`, `resumeQueue` | the queue | — |

| Rule | Why |
|---|---|
| the payload is the queue name, never an id, an input or a tenant | every session on the channel reads it |
| a notification is throttled in the statement | Postgres serialises the commit of every transaction that issued a `NOTIFY` behind one lock, held through its WAL flush. One per enqueue caps enqueuing commits at one flush at a time |
| a woken loop passes now, then at the floor again | that pass is what finds the row its slot kept silent — so pickup is never worse than the fixed 250 ms poll |
| the wake is PROVEN before the ceiling rises | a probe sent through the pool has to come back on the session (`jobs.wake.live`). One that does not is `jobs.wake.unverified`, once, with the fix |
| a proven wake is proven AGAIN, every `reproveEveryMs` (10 s) | a session that stops delivering with no re-dial (half-open) announces nothing, and a loop would rest up to a minute on it. One notification per channel that wakes no loop; not back within `verifyTimeoutMs` of the SEND, the wake is un-proven (`jobs.wake.lost`, warn) and the loops poll at the 2 s ceiling until one crosses again (`jobs.wake.live`). A pool that has not sent the notification by then is no verdict: a saturated pool cannot be told from a dead session, so the wake stays proven, and the proof is sent again, with its own window, once the pool answers (`queue-wake-reprove.test.ts`) |
| the poll is the guarantee | a notification is lost with the session that would have carried it. The driver re-dials (`jobs.wake.live` again); meanwhile jobs start on the poll |
| a transaction-pooling proxy delivers nothing | PgBouncer `pool_mode = transaction`: the `LISTEN` lands on a connection the proxy takes back. The wake stays unproven and the ceiling stays 2 s — give the `worker` role a direct or session-pooled `DATABASE_URL` |
| the memory driver needs none | one process: `signalEnqueued` is the whole wake |

| A job enqueued by | Starts after — measured, Postgres 17 on loopback, idle worker, `As of 2026-10-01` |
|---|---|
| this process — a direct enqueue, the relay's publish, the scheduler's fire | at once (`signalEnqueued`): median 10 ms, max 19 ms |
| another process, direct | median 8 ms, max 18 ms (was median 1,033 ms, max 1,785 ms: the 2 s poll) |
| another process, through the outbox — from its COMMIT | median 9 ms, max 13 ms (was median 1,275 ms, max 2,008 ms) |
| another process, no wake (proxy, lost session) | within `idlePollMaxMs` — 2 s |
| nobody — a retry or a `step.sleep` this worker handed back | when it falls due: the worker keeps a timer for a row due inside a minute (`JobExecution.resumeAt`), and announces the row (`JobDriver.wake`) if it stops first |
| nobody — a delayed job another process queued | without a proven wake, within `idlePollMaxMs` past its `runAt`. With one: at its `runAt` — its enqueue woke the resting worker if it was due inside the rest |

| Rule | Detail |
|---|---|
| a slot coming free is refilled at once | a full worker asks the queue for nothing, so its loop backs off; the job that finishes kicks one pass |
| a wake on a pass in flight | asks for ONE more pass behind it, never a second loop |
| a wake naming a queue the worker does not serve | ignored |
| a pause is read by the claim itself | `pauseQueue` stops claims at each worker's NEXT claim — no poll to wait for. `resumeQueue` announces the queue |
| a paused task | checked when it is due, so the pause holds for the very next occurrence; a task found paused is looked at again after `PAUSE_RECHECK_MS` (5 s), which is the resume's latency |
| a standby scheduler | asks for the lease every `renewEveryMs`, not every round |
| a queue no registered job names | still polled — a per-call `enqueue({ queue })` may land there — and reported once at boot as `jobs.worker.queue-unregistered`, `default` excepted (where a `job()` naming no queue lands); idle, it adds nothing to the one claim |
| an enqueuer whose clock runs ahead of the database's | its "immediate" jobs are due a moment from now (`run_at` is the enqueuer's clock); up to 1 s ahead they are still announced, past that they start on the poll |

Lower `idlePollMaxMs` to trade idle load for the no-wake bound; there is no flag for the old fixed interval.

## Retries

`{ attempts, backoff: 'exponential' | 'linear' | 'fixed', delay, maxDelay, jitter }`.
`jitter` is core's `JitterMode` (`'full' | 'equal' | 'none'`); `'equal'` is the default so a burst of
failures does not retry in lockstep.
Exhausted jobs are dead-lettered, never dropped: `x jobs retry <id>`. Only a finished job — dead,
cancelled, failed or done — can be requeued: a live one is `X_JOB_NOT_REQUEUEABLE` (requeueing a
running job used to run it twice), and one whose idempotency key a live job now holds is
`X_JOB_DUPLICATE`. `--from-step <name>` drops that step and every step that started after it, however fast
they were and whatever the clock of the worker that ran them said (`As of 33.6`). One that ran beside it in a
`Promise.all` and began in its very millisecond stays; so may a `waitForEvent`, which the event bus stamps.

A run whose steps were undone (`compensates: true`) never replays one of them as if it stood: a
cancelled run goes forward from the first step its cancel undid, and `--from-step` takes every undone
step along whichever one is named (`requeue-steps.ts`). A failed one retried plainly goes on undoing. From
an undo itself (`compensate:<name>`) there is no retry, `X_JOB_NOT_REQUEUEABLE`: it would refund twice.

```
retrySchedule({ attempts: 5, backoff: 'exponential', delay: 1000 })
// => [1000, 2000, 4000, 8000]
```

**A job that declares no `retry` runs under the app's default** (`As of 2026-11`): `jobs.maxAttempts`
and `jobs.backoff` in `app.config.ts`, which the boot installs in every role
(`installDefaultRetry`, on `@ultimat3/jobs/adapter`; the CLI's `startQueue`, the boot every entry
point shares — `x tasks run`, `x jobs` and `x db backfill` included). With neither key set it is
`DEFAULT_RETRY`: 3 attempts, exponential.

| Declared | Attempts | Backoff |
|---|---|---|
| no `retry` — a factory's only (`purge()`, `backfill()`, `rollup()`, …: omitted or `undefined`). `job()` refuses both with `X_JOB_DECLARATION_INVALID`: a plain job states its own | `jobs.maxAttempts` | `jobs.backoff` |
| `retry: { ...DEFAULT_RETRY }` — a policy, spelled out | 3 | `'exponential'` |
| `retry: { attempts: 5 }` | 5 | `jobs.backoff` |
| `retry: { attempts: 5, backoff: 'linear' }` | 5 | `'linear'` |

`job()` itself requires `retry.attempts`, so a plain job's count is always its own. `handle.retry`
is read when used, never frozen at declaration: the handle exists before the config is loaded.

**The error decides too, not only the attempt count** (`As of 2026-08`). `executeJob` reads the
thrown error's retry classification — `@ultimat3/core`'s `registerErrorRetry`, the same table
`--json` and an HTTP client read — and a code nobody classified keeps the attempt-count path
exactly as it had before.

| Thrown | What the queue does |
|---|---|
| a `terminal` code (`X_SCRAPE_AUTH_FAILED`, a validation fault, a permission denial) | dead-lettered on the attempt it happened, `attempt` recorded, remaining attempts unspent — a rotated password retried five times is five more wrong passwords at a site that locks the account after three |
| a `retry-after` code (`X_RATE_LIMITED`, `X_OVERLOADED`) | retried at the time the responder NAMED — `meta.retryAfterSeconds`, clamped by the policy's `maxDelay`, plus core's `jitterStatedDelay` spread unless `jitter: 'none'` — instead of the backoff. Still an attempt, still under the ceiling |
| a `retryable` code (`X_TIMEOUT`, `X_DRAINING`) | the backoff schedule above, unchanged |
| an **unclassified** code, or anything that is not an `UltimateError` | the backoff schedule above, unchanged. Most codes are unclassified and `retryFor` answers `terminal` for all of them, so reading that would have stopped every transient retry in every app |

Classify your app's codes beside the module that declares them — that import IS the registration:

```
registerErrorRetry({ X_INVOICE_REJECTED: 'terminal', X_GATEWAY_BUSY: 'retry-after' });
```

Why a job stopped is on the row and in the log, never inferred: `jobs.attempt.failed` carries
`stop: 'terminal' | 'attempts-exhausted'`, `JobExecution.stopReason` carries the same, and a
terminal dead letter appends its verdict to `lastError` so `x jobs show` explains an attempt 1 of 5.

## Limits

Three layers, and the difference matters:

| Layer | Scope | Where |
|---|---|---|
| `LimitConfig` — `perTenant`, `perQueue`, `global`, `ratePerTenant` | **this process only** | `limits.ts`, three `Map`s in one heap |
| `job.concurrency` | **the fleet**, one job | `JobDriver.leases` over `x_job_leases` |
| `job({ limiter })` — `limiter(name, { rate, concurrency })` | **the fleet**, every job naming it | `JobDriver.leases` over `x_job_leases`, keys `limiter:<name>:rate` / `:concurrency` |

`LimitConfig` is the fast path and is multiplied by your replica count: `perTenant: 2` on twenty
pods is forty concurrent runs, and `ratePerTenant`'s window is in memory, so a rolling restart
grants every tenant a fresh full allowance. Size it as a per-pod budget, never as a partner's
contractual rate.

`job.concurrency` is the one that is fleet-wide, and it is enforced by a row every replica can
see — one per held slot, keyed `job:<name>`, renewed by the same heartbeat that renews the
visibility lease and reclaimed by TTL when a worker is SIGKILLed. A driver with no lease store
cannot hold the cap, so `jobWorker().start()` **refuses to boot**
(`X_JOB_CONCURRENCY_UNENFORCEABLE`) rather than let a documented guarantee do nothing.

Over any cap the claim is handed straight back without burning an attempt — one org's 50k-row
import cannot starve the fleet.

### A named budget: `limiter()`

```ts
// jobs/vendor-limiter.ts — declared ONCE, imported by every job that calls the vendor
import { job, limiter, t } from '@ultimat3/jobs';

export const vendorApi = limiter('vendor-api', { rate: { limit: 10, windowMs: 1_000 }, concurrency: 4 });

declare const vendor: { sync(id: string): Promise<void>; refund(id: string): Promise<void> };
const Invoice = t.object({ orgId: t.uuid, invoiceId: t.string });

export const syncInvoice = job({
  input: Invoice,
  idempotencyKey: ({ invoiceId }) => `sync:${invoiceId}`,
  tenant: ({ orgId }) => orgId,
  retry: { attempts: 5, backoff: 'exponential' },
  limiter: vendorApi, // the same value in every job that calls the vendor
  async run({ input, step }) {
    await step.run('sync', () => vendor.sync(input.invoiceId));
  },
});

export const refundCharge = job({
  input: Invoice,
  idempotencyKey: ({ invoiceId }) => `refund:${invoiceId}`,
  tenant: ({ orgId }) => orgId,
  retry: { attempts: 5, backoff: 'exponential' },
  limiter: vendorApi,
  async run({ input, step }) {
    await step.run('refund', () => vendor.refund(input.invoiceId));
  },
});
```

| Rule | Enforced by |
|---|---|
| `rate`: at most `limit` starts in ANY `windowMs`, fleet-wide — a sliding window, no burst past it | one `x_job_leases` row per start, TTL the window (`limiter-gate.ts`). Given back only when the attempt had ended before the grant came (its deadline, a drain): nothing started |
| `concurrency`: at most this many runs holding the limiter at once, fleet-wide | one row per held slot, renewed while the body runs, released when it ends, reclaimed by TTL after a SIGKILL — the worker's visibility timeout, renewed on its heartbeat interval through `WorkerOptions.schedule` (`limiter-frame.ts`), as `job.concurrency`'s slot is |
| a run over either is **deferred, uncounted** | the gate throws `X_RATE_LIMITED` with `retryAfterSeconds` (when the oldest start lapses; 1 s for a full concurrency cap) — `executeJob`'s `rateLimitDeferralMs`, so a backlog waits and is never dead-lettered for waiting |
| the per-process fast path refuses a concurrency this heap alone already fills, with no round trip | `limits.ts`' `concurrencyLimiter({ perQueue })`, keyed by the limiter's name. Never the rate: a window is time, and the store keeps its own |
| whole numbers ≥ 1, `rate.limit` ≤ `MAX_LIMITER_RATE` (1,000), `concurrency` ≤ `MAX_LIMITER_CONCURRENCY` (1,000) — each grant probes that many slots, and past 2^31 Postgres refuses the probe outright — a name of `[a-z0-9._-]`, one set of numbers per name | `X_JOB_DECLARATION_INVALID` at `limiter()`; a value `limiter()` did not build (identity, not shape) at `job()` |
| a driver with no `leases` | `X_JOB_CONCURRENCY_UNENFORCEABLE` — `jobWorker().start()` refuses to boot (`assertConcurrencyEnforceable`); the gate refuses the run too, for a body run outside a worker. Never a per-process budget |
| the lease store itself fails before the body starts | handed back **uncounted**, after 1 s, then twice as long for each claim that spent no attempt, 60 s at most; the job's own `retry` delay stands where it is longer. A code every retry would meet again fails as an attempt |
| `describe().limiter` | `{ name, rate: { limit, windowMs } \| null, concurrency \| null }`, or `null` for a job that spends none |

The gate wraps the BODY, so a refusal happens before the first `step.run` and replays nothing.
A start is an entry before any step completed or suspended: a resume after
`step.sleep`/`waitForEvent`, or a retry past a completed step, spends no rate (the claim's step
list says so; outside a worker the step store is read). A retry whose steps only `failed` (or a
`once` step only `started`) has done no work, and spends again. A slot lost mid-run (its renewal
answered "not yours") is logged `jobs.limiter.slot-lost`, not cancelled.

### Spending a limiter outside a job: `withLimiter()`

```ts
import { limiter, withLimiter } from '@ultimat3/jobs';

declare const vendor: { quote(input: { readonly sku: string }): Promise<number> };
declare const input: { readonly sku: string };
const vendorApi = limiter('vendor-api', { rate: { limit: 10, windowMs: 1_000 }, concurrency: 4 });

// An action, a route, a step of a job that declares no limiter — the same budget the jobs spend.
const quote = await withLimiter(vendorApi, () => vendor.quote(input), { caller: 'checkout.quote' });
```

| Rule | Why |
|---|---|
| the same gate `job({ limiter })` runs its body in (`limiterGateFor`), over the installed driver's `LeaseStore` | one implementation, one budget: a call and a job count against the same rows |
| every call is a START: it spends the rate, inside a resumed job run too | re-entry belongs to a job run; a call inside one is a fresh vendor call |
| inside code already holding the SAME limiter — its `job({ limiter })` body, an outer `withLimiter` — the held admission is reused: no second slot, no second rate stamp — by ONE nested call at a time; a parallel sibling (`Promise.all`) WAITS its turn on it, in call order, and runs once the one before settles. The holder settles after every borrow it accepted (a `Promise.all` that failed fast still holds the slot for its running sibling); a borrow whose wait would close a cycle across two held limiters is admitted afresh | a second slot would refuse its own holder at `concurrency: 1`, and `X_RATE_LIMITED` defers uncounted: the run would never run nor dead-letter, and a sibling's vendor call re-ran on every retry. Lent to one at a time, a fan-out cannot run N vendor calls under one slot |
| **outside a job, a call that never settles keeps its slot for as long as the process lives**: give the call inside `fn` a deadline of its own (`outbound({ …, deadlineMs })`, `@ultimat3/core/outbound`). Inside a job, `timeout`/`stepTimeout` end the wait and hand the slot back, though the call itself may still be on the wire | nothing but its own end says a vendor call is over, and a client that disconnected does not end it: a slot given back under a live call lets the fleet pass `concurrency` |
| over budget: `X_RATE_LIMITED`, `meta.retryAfterSeconds`, `fn` never ran — no wait on the fleet | the caller decides what "later" means; a job that should wait is a `job({ limiter })` |
| no lease store (or no driver): `X_JOB_CONCURRENCY_UNENFORCEABLE` | a per-process budget is spent once per replica |

### The process cap: `maxInFlight`

`jobWorker({ maxInFlight })` — `jobs.maxInFlight` in `app.config.ts` — is the most runs ONE worker
process holds at once across every queue it serves: Sidekiq's `concurrency`. The per-queue slots
(`concurrency`) still bound each queue under it. Unset, there is no process cap: the sum of the
queue slots is the bound, as before.

| Rule | Detail |
|---|---|
| read BEFORE the claim | a worker at the cap asks the queue for nothing; no row is claimed only to be shed. `LimitConfig.global` is the other kind: it sheds what was already claimed |
| a finish frees one claim at once | the run's `finally` returns its count beside its limiter lease, then kicks a pass — no poll wait |
| no idle slot while a queue has work | a pass splits the room it has over the queues it has not asked yet (`ceil(room / queues left)`); a queue with less work than its share leaves the rest to the queues after it, and a queue that filled its share is asked again while room is left |
| no queue starves | queues are asked in the worker's order **rotated to start after the last queue given a job**, so on a worker at the cap each freed slot goes to the next queue in turn that has work. Three backlogged queues on `maxInFlight: 1` run `a, b, c, a, b, c` — never `a` until it drains. This holds while the loop IDLES at the cap too: once the cap has filled, an idle pass takes the rotated asks instead of the one-statement claim over every queue (which hands out the oldest row of any queue), until a pass finds no work at all. A first fill from empty is that one statement's, in the driver's order |
| drain, heartbeat, lease | unchanged: SIGTERM stops claiming, held runs finish under the deadline, the cut-off hands back what is left |
| refused | `0`, negative, fractional, `NaN`, `Infinity`: `X_INVARIANT` at `jobWorker()`, `X_CONFIG_INVALID` naming `jobs.maxInFlight` at boot |

What a scaler reads, per process: `worker.stats()` → `inFlight` and `maxInFlight` (`null` when
uncapped); the registry row's `concurrency` is the tighter of the cap and the slot sum; and two
unlabelled gauges, `job_worker_in_flight` and `job_worker_capacity`, each the SUM over the live workers in the process (a stopped worker leaves both). Pods needed is
`ceil(queue_demand / job_worker_capacity)`, with the demand deduplicated: `max by (queue) (queue_demand)`. A fleet-wide ceiling is a
different number: `maxInFlight` × replicas, or `job.concurrency` for one job.

**A scaler reading Postgres** (KEDA's `postgresql` trigger) runs the statement below — the rows
`queue_demand` counts per queue (`driver-pg-demand-sql.ts`), in the
package's `scaler-depth-fixture.ts`, proved against a real Postgres (`scaler-depth.job.test.ts`)
and pinned to this block (`scaler-depth-readme.test.ts`); KEDA binds
nothing, so the queues are inlined as `'{a,b}'::text[]`: running jobs plus due,
claimable ones — minus the jobs a **draining** worker still holds. A worker that stops claiming (a
retire, a SIGTERM, `stop()`) announces at once with `draining`, and its registry row keeps
`draining_at` from that first announce (`workers()` → `drainingAt`). Those jobs are finished by
the worker holding them; counted, a deploy scaled the new pods up for the old pods' runs for as
long as the longest of them took. A claimer whose row lapsed, or whose lease on the job lapsed
(`visible_at`; the registry row lives 60 s, a visibility window 30 s), is counted again — the queue
hands the job back. `As of 2026-11-12`.

```sql
select count(*)::int as depth
  from x_jobs j
 where j.queue = any('{banks,banks-long}'::text[])
   and ((j.state = 'running'
         and not (coalesce(j.visible_at > now(), false)
                  and exists (select 1 from x_job_workers w where w.id = j.claimed_by
                              and w.draining_at is not null and w.expires_at > now())))
     or (j.state in ('ready', 'delayed', 'suspended') and j.run_at <= now()
         and not exists (select 1 from x_job_pauses p where p.kind = 'queue' and p.name = j.queue)))
```

### One run per key

A number caps the whole job. `{ key, limit, whenBusy }` caps it **per key** — "at most one run
per account, fleet-wide" is a declared field, not three guards in app code:

```ts
import { job, t } from '@ultimat3/jobs';

export const syncAccount = job({
  input: t.object({ accountId: t.uuid, orgId: t.uuid }),
  tenant: ({ orgId }) => orgId,
  idempotencyKey: ({ accountId }) => `sync:${accountId}`,
  retry: { attempts: 3 },
  concurrency: { key: ({ accountId }) => accountId, limit: 1, whenBusy: 'fail' },
  async run({ input, step, finalAttempt }) {
    await step.run('sync', () => ({ accountId: input.accountId, lastTry: finalAttempt }));
  },
});
```

| Field | Rule |
|---|---|
| `key(input)` | the lease this run counts under. Deterministic from `input` only; a non-empty string of at most `MAX_CONCURRENCY_KEY_LENGTH` (200) characters — an id, never a payload |
| `limit` | max in-flight runs sharing one key. A whole number, 1 or more |
| `whenBusy: 'wait'` (default) | the run stays `ready`, no attempt burned, claimed again once a slot frees |
| `whenBusy: 'fail'` | the run settles **`failed`** with `X_JOB_KEY_BUSY` in `lastError`; its body never runs, nothing retries it, and it is **not** a dead letter. `onSettled` is told (`outcome: 'refused'`). `x jobs retry <id>` re-queues it |
| no `duration` | the bound after which a stuck holder stops blocking its key is the lease TTL — the worker's `visibilityTimeoutMs`, renewed every `heartbeatIntervalMs`. A second number could disagree with it |

| Refused | Where | Code |
|---|---|---|
| a cap of `0`, negative, fractional, `NaN` or `Infinity` — `concurrency: 0` and `limit: 0` alike; a `key` that is not a function; a `whenBusy` outside the two | where the job is declared | `X_JOB_DECLARATION_INVALID` |
| `key(input)` answering `''`, a non-string, or more than 200 characters | at that **enqueue** — the facade and the scheduler both ask | `X_JOB_DECLARATION_INVALID` |
| a driver with no lease store, for any `concurrency` | `jobWorker().start()` | `X_JOB_CONCURRENCY_UNENFORCEABLE` |
| a `LeaseStore` with no `holders(key)` | the build — the member is required | `TS2741` |

What `'fail'` decides, exactly:

| Case | Answer |
|---|---|
| another run holds the key | refused — `failed`, `X_JOB_KEY_BUSY`, `JobOutcome` `refused`, `WorkerStats.refused` |
| the only holder is **this run's own** earlier claim (a retry, a `step.sleep` resume or a redelivery meeting the slot its last claim has not yet released or let lapse) | waits one poll — a run is never failed by its own leftovers. This is what `LeaseStore.holders()` is read for |
| the key was busy at the acquire and free a moment later | waits one poll |
| the holder's worker was SIGKILLed | the key stays busy until the lease TTL passes, then frees with no cleanup call |
| `key(input)` throws at claim, or the stored input no longer parses | that **attempt** fails without the body running and takes the ordinary retry path — never the claim round |

The decision is taken at **every claim**, so a retry or a resumed run claims its key again: under
`'fail'`, a different run that took the key in between refuses it.

The lease row is keyed `job-key:<encoded job name>:<key>` (`jobLeaseKey(name, key)`), apart from
the plain cap's `job:<name>` so no job name can collide with another job's key.

### `finalAttempt`

`run({ finalAttempt })` is `true` when a failure of this attempt is not retried for want of
attempts — `isFinalAttempt(retry, attempt)`, the one comparison the runner dead-letters on, so a
body never re-derives it from `retry.attempts`.

| Not | Because |
|---|---|
| "the body runs at most once more" | a `terminal` error stops an earlier attempt |
| true exactly once per job | an attempt handed back uncounted — `step.sleep`, a drain — is presented again under the same number |

`finalAttempt` is a REQUIRED member of `JobRunArgs`: a test that drives a body by hand —
`handle.run({ input, step, ctx, attempt, finalAttempt, jobId, runId })` — states it, and
`isFinalAttempt(handle.retry, attempt)` is the worker's own answer.

## Leases

A claim buys `visibilityTimeoutMs` of invisibility; the worker renews it every
`heartbeatIntervalMs` (default a third of the window) for as long as the job runs. Every renewal —
the lease, a fleet slot, the worker's registry row — is armed through `schedule`
(`IntervalScheduler`, default a real unrefed interval); `@ultimat3/testing`'s `runJobs` hands one
driven by the frozen clock. Renewal failures are not swallowed:

| Fact | Signal |
|---|---|
| a renewal failed, the window still has room | `jobs.heartbeat.failed` (warn) |
| a whole window passed with none landing | `jobs.lease.lost` (error) + `job_leases_lost_total{queue}` |
| the row refused the renewal and another worker holds it (or it cannot be read) | `jobs.lease.lost` (error, `reason: not-ours`) + the counter |
| the row refused the renewal because it was **cancelled** (`x jobs cancel`, an app's stop) | `jobs.lease.cancelled` (info), the attempt aborted the same way — never counted |

The second one means the queue is free to hand that job to another worker while this one is
still running it — at-least-once turning into twice. Alert on any non-zero rate. The window is
measured from the last renewal that **landed**, on this process's clock, so a driver whose
heartbeat hangs is caught the same as one that rejects.

Neither fires for a job that finished (`As of 2026-08`). `stop()` is terminal for the renewal
already **on the wire**, not only for the next one: a clean completion acks the row out of
`running`, so the fenced UPDATE already in flight comes back `false` — and reported, that was
`jobs.lease.lost` at error plus the counter, a page for a non-event, on every completed job whose
pool was slow enough. The fleet slot's `jobs.worker.slot-lost` had the same shape and the same
fix (`renewal-timer.ts`).

Nor for a job being settled (`As of 2026-10-30`): the heartbeat stops when the worker SENDS the
`ack` / `nack`, not when `executeJob` returns. In between ran the `onSettled` hook and the step
listing, and a renewal there matched no row — `jobs.lease.lost` for a job that had finished, with
the hook's `ctx.signal` aborted under it.

### `withLock(key, fn, { ttl })`

One holder fleet-wide for `fn`, held in the job driver's `LeaseStore` as one slot under
`lock:<key>` — the rows `job.concurrency` already counts, so no table, no Redis, no second
mechanism. Not a primitive: a helper a job or action body calls.

```ts
import { withLock } from '@ultimat3/jobs';

// The app's two halves: the slow read, and a write its store refuses under an older token.
declare function recompute(id: string, options: { signal: AbortSignal }): Promise<number>;
declare function saveTotal(id: string, total: number, token: number): Promise<void>;

export const recount = (id: string): Promise<void> =>
  withLock(
    `invoice:${id}`,
    async ({ token, signal }) => {
      const total = await recompute(id, { signal });
      await saveTotal(id, total, token);
    },
    { ttl: '30s', wait: '5s' },
  );
```

| Option / fact | Meaning |
|---|---|
| `ttl` (required) | how long the key outlives a dead holder; renewed at a third of it while `fn` runs |
| `wait` (default one `ttl`, `0` = one try) | then `X_LOCK_NOT_ACQUIRED` (409, retryable), naming the holder |
| `token` | a NUMBER the lease store assigns per grant (`HeldLease.fence`; Postgres: `x_job_leases.fence` from one sequence), greater than every earlier holder's — never a client clock. Write it beside the data and refuse a smaller one. A store answering no fence is `X_LOCK_STORE_MISSING` |
| a renewal refused, or none landing within `ttl` — decided before each call, one in flight, a late `true` still late | `fn`'s `signal` aborts with `X_LOCK_LOST`, and the call rejects with it even if `fn` resolved — its work was not exclusive. A renew hung on a dead socket is caught by the next tick |
| `store` | default the installed driver's `leases`; none is `X_LOCK_STORE_MISSING` |

## The operator surface

Every operator capability is a member of `JobIntrospection` (`driver.introspect`), implemented by
the pg and the memory driver alike. `x jobs`, `/_x` and a dashboard read nothing else.

| Member | Does | Bound |
|---|---|---|
| `list(filter)` | one page, newest first; `filter.after = jobCursor(lastRow)` for the next, `filter.before = jobCursor(firstRow)` for the previous (the rows nearest the cursor, still newest first; never both). Filters: `queue`, `name`, `state`, `tenantId`, `idPrefix`, `createdFrom`, `createdTo` | `MAX_JOB_PAGE` = 200 rows; `DEFAULT_JOB_PAGE` = 100. A page shorter than its limit is the last. A larger `limit`, or a cursor no page produced, is `X_JOB_PAGE_INVALID` |
| `remove(id)` | delete one job and its steps. A running one is `X_JOB_NOT_REMOVABLE` | — |
| `requeue(id, { fromStep? })` | re-queue ONE finished job (`REQUEUEABLE_STATES`). A live one is `X_JOB_NOT_REQUEUEABLE`, a key a live job holds `X_JOB_DUPLICATE`, an id nobody queued `X_JOB_NOT_FOUND` — on both drivers. `fromStep` drops that step and every later one in the statement that moves the row | — |
| `cancel(id, reason?)` | stop a LIVE job (`LIVE_STATES`: ready, delayed, running, suspended). A done, failed, dead or cancelled row is left exactly as it ended and answers `undefined` — `cancelJob` turns that into `X_JOB_NOT_CANCELLABLE` | — |
| `requeueMany({ state, queue?, name?, tenantId? })` | re-queue finished rows; a row whose key a live job holds stays, and of several finished rows sharing one key the oldest is requeued | `MAX_BULK_ROWS` = 1,000 per call, spent only on rows it can move; answers `{ affected, remaining }`, where `remaining` is what a second call could still move — a held row is not counted, so "call until zero" ends |
| `removeMany({ state, queue?, name?, tenantId? })` | delete rows in any state but `running` | the same |
| `promoteMany({ state, queue?, name?, tenantId? })` | `promote` over a set: every row still waiting on its `runAt` is due now. `state` is `delayed` or `ready` (`PROMOTABLE_STATES`) | the same; `remaining` is the rows still waiting |
| `promote(id)` | a job waiting on its `runAt` — delayed, or backing off — is due now | — |
| `pauseQueue(q)` / `resumeQueue(q)` / `pausedQueues()` | a paused queue is claimed by no worker; enqueues still land | effective at every worker's next claim |
| `pauseTask(t)` / `resumeTask(t)` / `pausedTasks()` | a paused task is not dispatched; on resume its own `catchUp` decides what it missed | — |
| `workers()` | every live worker: id, host, `build` when `jobWorker({ build })` named one, started, queues, slots, in-flight job ids, last heartbeat, `drainingAt` once it drains | rows expire `max(60 s, visibility timeout)` after the last heartbeat, renewed every third of that — narrowly (`renewWorker`: the expiry only) unless the held ids or the drain moved; `MAX_WORKER_IN_FLIGHT` = 100 ids |
| `counters({ job, sinceMs })` / `countersMany({ jobs, sinceMs })` / `counterTotals(sinceMs)` | per-job history: `done`, `retried`, `failed`, `dead`, `durationMs` per bucket. A process batches its settles' counts and writes them every 10 s and on `close()`; a read flushes this process's batch first, a crash loses at most 10 s of counts. `countersMany` (optional, pg and memory ship it) is every listed name's buckets in ONE read, oldest first — what the admin overview asks | `COUNTER_TIERS`: 1-minute buckets for 24 h, 5-minute for 7 d, 1-hour for 30 d — 4,176 rows per job name at most |
| `rollupCounters()` | fold buckets past their tier into the next; the scheduler leader calls it every ten minutes (`COUNTER_ROLLUP_INTERVAL_MS`), hourly after a fold that moved nothing | idempotent |
| `recordProgress(id, { workerId, claim }, progress)` | what `run({ progress })` writes | at most one write per `PROGRESS_INTERVAL_MS` (1 s) per run, plus the last before the settle |
| `taskFires()` | per task, the last occurrence that DISPATCHED: `{ task, occurrenceMs, firedAt }`, by task name. Arming a task or skipping missed occurrences moves the watermark and is not a fire. The NEXT fire is `nextTaskRun(task, from)` — the scheduler's own resolver, no scheduler needed | `MAX_TASK_FIRES` = 1,000 rows |
| `recordTaskFire({ task, occurrenceMs })` | the scheduler's record of a fire that went through `driver.enqueue`; the pg fire writes it in `SQL_SCHEDULER_FIRE` | — |

| Rule | Why |
|---|---|
| the counter moves in the statement that settles the row | a count that can disagree with the rows is worse than none — and no second round trip per job |
| a shed, a suspension and a drained attempt add nothing | they are handed back uncounted; counted, every `step.sleep` would read as a failure |
| `ack` / `nack` / `heartbeat` / `recordProgress` are fenced on the CLAIM | `{ workerId, claim }`: a body whose lease lapsed must not settle, renew or report on the run that replaced it — claimed by another worker, or by the SAME one, whose id did not change. A miss answers `false` and logs `jobs.settle.unowned` |
| a pause is a row the claim reads | never a column on every queued row: pausing a million-row queue takes effect within one poll |
| an occurrence fires in one statement | the watermark and its jobs move together (`SchedulerState.fire`), so a crash between them cannot fire it twice |

`run({ progress })` reports how far a run has got — `progress(done, total, note?)`, as often as
the loop turns.

### `onSettled` — how a run ended

ONE hook, told AT LEAST once per ending — a completion with a value included. There is no `onDead`
and no `onComplete` beside it.

```ts
import { job, t } from '@ultimat3/jobs';

/** The app's own reactions — tenant-scoped writes, which is why the hook runs under the tenant. */
const markSynced = (_accountId: string, _rows: number): Promise<void> => Promise.resolve();
const markBroken = (_accountId: string, _code: string | undefined): Promise<void> =>
  Promise.resolve();

export const syncAccountWatched = job({
  input: t.object({ accountId: t.uuid, orgId: t.uuid }),
  tenant: ({ orgId }) => orgId,
  idempotencyKey: ({ accountId }) => `sync:${accountId}`,
  retry: { attempts: 3 },
  concurrency: { key: ({ accountId }) => accountId, limit: 1, whenBusy: 'fail' },
  async run({ input, progress }) {
    progress(0, 2, `account ${input.accountId}`);
    progress(2, 2);
    return { rows: 2 };
  },
  settleReplay: {
    schema: t.object({ rows: t.number }),
    project: ({ rows }) => ({ rows }),
  },
  async onSettled(settled) {
    if (settled.input === undefined) return;
    // `redriven: true`: its worker died before the hook returned, so this may be the second
    // telling — `markBroken` and `markSynced` are written to be repeated.
    if (settled.outcome !== 'completed') await markBroken(settled.input.accountId, settled.code);
    else {
      // Live: what `run` returned. Re-driven: the selected JSON projection, or `undefined` — narrow first.
      const rows = settled.redriven ? settled.result?.rows : settled.result.rows;
      if (rows !== undefined) await markSynced(settled.input.accountId, rows);
    }
  },
});
```

| The run ended | `outcome` | Carries | Row state when the hook runs |
|---|---|---|---|
| the body returned and the ack landed | `completed` | `input`, `result` — what `run` returned, typed from it | `done` |
| the same, and the worker died before its hook returned — re-driven by the scheduler leader | `completed` | `redriven: true`, `reason: 'lost'`, `input`, `result` — the optional JSON projection from `settleReplay` | `done` |
| any ending below, its worker dead before the hook returned — re-driven | the same `outcome` | the same fields read off the row, plus `redriven: true`, `reason: 'lost'` | the same |
| failed for good, parked in the dead-letter queue | `dead-lettered` | `input` (or `undefined`: the stored payload no longer parses), `error`, `code` | `dead` |
| its lease lapsed on the final attempt and the claim buried it — every worker that took it died | `dead-lettered` | `input`, `error` (`LEASE_LAPSED_FINAL_ATTEMPT`), `code: undefined` — nothing was thrown. Told by the burying worker beside its claim pass — never inside it, so a `'5m'` hook cannot hold the loop past its liveness bound, and a stop waits the telling out — and only while the hook still ends inside the debt's grace — a row past it is left to the re-drive, never told by both at once; the claim records the debt in the burial's write, so a burier that dies first is re-driven | `dead` |
| failed for good on `retry.deadLetter: false` | `dropped` | the same | `failed` |
| `whenBusy: 'fail'` over a busy key — the body never ran | `refused` | the same, `code: 'X_JOB_KEY_BUSY'` | `failed` |

| Not a settlement | Who observes it instead |
|---|---|
| a retry, a `step.sleep` / `waitForEvent`, a drain | nobody: the run has not ended |
| `cancelJob()` / `x jobs cancel` on a queued or running row | the caller of the cancel — the worker's own settle then matches nothing |
| `x jobs retry`, `delete`, `promote`, `drain` | the operator; a retried run settles again, and is told again — the retry clears the old run's debt (`settle_owed`) and its `expiresAt` |
| a settle that did not land — the lease lapsed and the queue re-delivered | the claim that holds the row now |

| Guarantee | Stated plainly |
|---|---|
| when | AFTER the row is settled, by the worker whose settle landed, under the job's declared tenant; `settled.ctx` is that context |
| how often | **at least once** per ending a worker settles, across a crash, a completion included: the settle records the debt in its own write (`x_jobs.settle_owed`) and the optional `settleReplay` projection beside it (`x_jobs.settle_result`, erased once the hook returns) — the claim too, for a row it settles itself (a final-attempt burial, an expiry), named by `ClaimOptions.settleOwed` (`burialPolicy()`); the hook's return pays it, and so does the leader's own telling, however it ends. A debt older than `onSettledTimeout` × 3 (`SETTLE_GRACE_FACTOR`) is a dead worker's: the scheduler leader re-drives it, ≤ 50 a pass, every minute after a find and every 5 min after none, with `redriven: true, reason: 'lost'`. An operator's `x jobs retry` before that re-drive drops the lost hook with the old run: only the ending after it is told. A pass starts no hook it could not finish inside the grace its take bought (`onSettledTimeout` × 2 into the pass) and stops between rows once its node stops leading or drains — a drain hands the lock back first; the rest stay owed for the next pass. Every driver records it; a custom driver without `settleDebt` runs the hook at most once |
| inside one process | `ON_SETTLED_ATTEMPTS` (3) tries, back to back. A hook that threw halfway is run again from the top, so write it idempotent |
| a hook cut off by `onSettledTimeout` | logged `jobs.on-settled.failed` (`again: false`), reported as an `error`, and paid: it may still be at work, and a second telling would run beside it |
| a hook that threw on every try | logged `jobs.on-settled.failed` (`again: true`), reported as `X_JOB_ON_SETTLED_FAILED` at `warning`, and left owed: the leader tells it once more past the grace, `redriven: true`. That failing too is an `error`, and the debt is paid. The row, the outcome, the counters and `JobExecution` are untouched |
| `result` | the live hook and `JobExecution.result` receive the body's original return. With `redriven: true`, the result is the optional `settleReplay` projection. Without a valid stored projection it is `undefined`. When the stored input no longer parses, the scheduler reports and clears the completed debt without calling the hook |
| idempotency | every hook, a value-returning completion's included: any ending may be told twice — a re-drive after a crash, a retried try. Key the write on `jobId` / `runId` (an upsert, an idempotency key on the outbound call) so a second telling changes nothing. What needs the body's own live values is recorded by the BODY, inside a `step.run`; the hook is for a notification, a status column, a usage line |

Declare `settleReplay.project` for the data the scheduler needs to deliver again. Its
`schema` validates the projection before it is stored and validates older projections before
the current hook receives them. The projection must return JSON data or `undefined`.
Convert dates explicitly and exclude credentials and private fields.

## Introspection

`inspectQueues`, `inspectJob` (per-step trace, the redacted `input`, the failure's `stack`, the
last `progress`), `inspectDeadLetters`, `retryFromStep`, `cancelJob`, `removeJob`, `promoteJob`,
`pauseQueue`, `resumeQueue`, `inspectManifest` — all `--json`-shaped, shared by `/_x`, the CLI and the MCP tools.

Every one but `inspectQueues` and `inspectManifest` passes `requireIntrospection(driver)`: the
driver's `introspect`, or `JobIntrospectionUnsupportedError` (`X_JOB_INTROSPECTION_UNSUPPORTED`)
naming it — the redis driver ships none (no pause, registry or counters), the pg and memory drivers
every member. `/_x` reads its operator surface through the same guard.

`inspectJob`'s `input` masks every `.sensitive()` field of the job's own `input:` schema, then every
`redactKeys` key. A job this process has not registered — its declaration deleted or renamed —
answers `input: '[redacted]'` whole: with no schema nothing can say which keys were sensitive.

`cancelJob(driver, id, reason?)` is the answer to a runaway pass. A queued row becomes `cancelled`
immediately; a RUNNING one stops at its next heartbeat, which no longer matches its own row and
aborts the attempt — `steps.ts` then refuses every write. `ack` and `nack` are fenced on
`state = 'running'`, so the worker that was cancelled cannot un-cancel it on the way out.

## A tenant's own job: `jobStatusFor` and `cancelJobFor`

The operator verbs above take an id and no tenant. An END USER's status page or cancel button
takes these two, from an app `query` and `action` under the app's own policy — functions, not a
factory: who may read or cancel is policy, and `jobs`, `action` and `query` share tier 3.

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

| Rule | Why |
|---|---|
| `JobStatus` is `id`, `name`, `state`, `attempt`, `maxAttempts`, `progress`, `runAt`, `createdAt`, `updatedAt` — copied field by field | never `input`, `lastError`, its stack, `traceparent`, `enqueuedBy`, the queue or the claim: a status endpoint is where a payload or a stack would reach an end user |
| another tenant's job, a job queued for NO tenant and a missing id all answer `undefined` | the fence is IN the store (`JobDriver.tenantJobs`: a pg `where id = $1 and tenant_id = $2`, a Redis script, the memory map) — one lookup, one answer, nothing to tell apart |
| `name`, when given, is part of the fence | an export endpoint answers for exports only, never another job of the same org |
| `cancelJobFor` cancels only a LIVE job, under the same fence, and answers it as it now stands | `cancelled`, or the finished state it had; another tenant's job is a no-op answering `undefined` — never `X_JOB_NOT_CANCELLABLE`, which would say it exists |
| an id that is not a lowercase uuid, an empty tenant or an empty `name` answers `undefined` without a lookup; an empty `reason` is no reason (the row keeps its `lastError`) | every driver alike: Postgres never sees a malformed uuid, and a script's `''` never reads as "any name" |
| a hand-rolled driver with no `tenantJobs` | `X_JOB_INTROSPECTION_UNSUPPORTED` — memory, pg and redis all ship one |

The worked recipe is the reference app's `postsExportStatus` query and `cancelPostsExport` action
(`examples/dummy/apps/web/app/posts/export-job.ts`). Every `.job()` enqueue — direct, staged
through the outbox, `enqueueMany`, a task's fire — stamps the tenant the job declares
(`tenant: (input) => input.orgId`); a `tenant: 'none'` job is reachable by no tenant call.

## Metrics

| Series | Kind | Answers |
|---|---|---|
| `queue_depth{queue}` | gauge | how much work is waiting: the backlog alert's series. It reads 0 while a fleet holds every job it has, so nothing scales on it |
| `queue_demand{queue}` | gauge | what serving workers must hold: running on one, or due and claimable. The chart's worker HPA reads it. `JobDriver.demand()`, asked only when `stats()` shows work, required of every driver; Redis has no worker registry, so it counts every running row. A draining worker publishes 0 |
| `jobs_total{queue,outcome}` | counter | is any of it succeeding |
| `jobs_retried_total{job,code}` | counter | which job retries, and on what — `code` is the thrown `X_*`, `uncoded` without one. A retry is counted here and **never** reported to the error tracker; a dead letter (or a drop) is, once, as an `error`. A job whose first failure is worth a human declares `retry: { report: 'every-attempt' }` — its retries reach the tracker too, as `warning`s |
| `queue_oldest_ready_seconds{queue}` | gauge | *"page if the oldest job in `payments` is older than 5 minutes"* |
| `queue_dead_jobs{queue}` | gauge | a dead-letter queue that filled overnight and stopped growing — a counter's rate is flat there |

## Trace and actor

Every `enqueue` / `enqueueMany` opens a `job.<name>.enqueue` **producer** span (a child of the
current span, or a new root) and stamps ITS `traceparent` onto the row; the worker opens the run's
`job.<name>` **consumer** span as a child of that: a checkout trace shows the HTTP span, the action
span, the enqueue and the charge that ran two seconds later as one trace. Both carry
OpenTelemetry's messaging attributes (`messaging.system=ultimate`, `messaging.operation.type`,
`messaging.destination.name` = the queue, `messaging.message.id`) beside `ultimate.job.*`.

On core's instrumentation bus, sampled or not: `job.enqueue` (`{ job, queue, id }`) per enqueued
job, `job.perform` (`{ job, queue, id, attempt, durationMs, error? }`) per attempt that ran — a
failed attempt carries its error. `subscribe('job.perform', …)` from `@ultimat3/core`.

`handle.as(actor, input)` also records `enqueuedBy` — the actor's id. **Attribution, never
authority.** A job body runs with system authority; the framework does not impersonate the
enqueuer, because a job that sleeps three days or dead-letters and is retried next quarter would
act as somebody whose role, org membership or employment has changed since. A job that must act
FOR a user takes that user's id in its input and re-authorises it in the body.

## Errors

| Code | Cause |
|---|---|
| `X_IDEMPOTENCY_REQUIRED` | job defined without an idempotency key (JS callers) |
| `X_STEP_DUPLICATE` | two steps share a name in one run |
| `X_STEP_OUTPUT_UNSERIALIZABLE` | a step returned a value JSON cannot hold |
| `X_STEP_OUTPUT_TOO_LARGE` | a step returned more JSON bytes than its job's `stepOutputMax` (default 256 KiB). Terminal |
| `X_JOB_EVENT_INVALID` | a waited event failed its schema |
| `X_JOB_DUPLICATE` | enqueue collided with a live key under `onConflict: 'error'`; or two different job/task handles registered under one name |
| `X_JOB_TIMEOUT` | job or required `waitForEvent` exceeded its timeout |
| `X_JOB_MAX_ATTEMPTS` | retries exhausted, job dead-lettered |
| `X_OUTBOX_NO_TX` | enqueue outside a transaction with `mode: 'required'` |
| `X_DRIVER_UNAVAILABLE` | no queue driver in this process, no `DATABASE_URL` / executor for the pg driver, or a `step.waitForEvent` on a bus that says it keeps events nowhere but its own heap (`stored: false`) outside development and test |
| `X_ABORTED` | a cancelled attempt tried to write a step — core's code, not a second name for it |
| `X_JOB_LEASE_LOST` | the job was cancelled, or its lease lapsed and the queue re-delivered it, while this worker was still running it |
| `X_JOB_SLOT_LOST` | the fleet `concurrency` slot this run held was taken by another worker — a different row on a different clock from the lease above |
| `X_JOB_NOT_CANCELLABLE` | `cancelJob` reached a job that is not live — done, failed, dead or already cancelled — an id no queue holds, or a driver with no `cancel` |
| `X_JOB_NOT_FOUND` | `requeue` was asked for an id the queue does not hold — one answer on both drivers. Fix: `x jobs list --json` |
| `X_JOB_CONCURRENCY_UNENFORCEABLE` | a registered job declares `concurrency`, plain or keyed, and the driver has no lease store |
| `X_JOB_KEY_BUSY` | a run claimed under `whenBusy: 'fail'` while its key already held `limit` runs. Classified `terminal`. Fix: `x jobs list --name <job> --state running --json` |
| `X_JOB_DECLARATION_INVALID` | `job()` is missing a required field, declares a `concurrency` no worker can honour (plain or keyed), or its `concurrency.key` answered an empty, non-string or over-long key at enqueue |
| `X_JOB_NOT_REMOVABLE` | `remove` / `removeMany` reached a running job. Fix: `x jobs cancel <id> --json` |
| `X_JOB_NOT_PROMOTABLE` | `promote` reached a job not waiting on its run time |
| `X_JOB_PAGE_INVALID` | `list()` was asked for more than `MAX_JOB_PAGE` rows, or handed a cursor no page produced. The cause names which cursor (`after` / `before`). Fix: `x jobs list --limit 200 --json` |
| `X_JOB_ON_SETTLED_FAILED` | a declared `onSettled` threw on every one of its tries; logged and reported, never thrown |
| `X_NOT_IMPLEMENTED` | introspection or the operator surface on a driver with no `introspect` (a hand-rolled one) |

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that. Every other refusal (as of 31.0.0) has no exported class: match its `code`. (`./adapter`) marks the ones a driver author throws, exported from `@ultimat3/jobs/adapter` only.

| Class | Code | Declared in |
|---|---|---|
| `BackfillPendingError` | `X_BACKFILL_PENDING` | `src/backfill-errors.ts` |
| `BackfillRunningError` | `X_BACKFILL_RUNNING` | `src/backfill-errors.ts` |
| `BackfillUnknownError` | `X_BACKFILL_UNKNOWN` | `src/backfill-errors.ts` |
| `ClaimQueuesEmptyError` (`./adapter`) | `X_JOB_CLAIM_QUEUES_EMPTY` | `src/errors.ts` |
| `ConcurrencyUnenforceableError` | `X_JOB_CONCURRENCY_UNENFORCEABLE` | `src/errors-concurrency.ts` |
| `DriverUnavailableError` | `X_DRIVER_UNAVAILABLE` | `src/errors.ts` |
| `JobAbortedError` | `X_ABORTED` | `src/errors.ts` |
| `JobDrainedError` | `X_DRAINING` | `src/errors.ts` |
| `JobDuplicateError` | `X_JOB_DUPLICATE` | `src/errors.ts` |
| `JobKeyBusyError` | `X_JOB_KEY_BUSY` | `src/errors-concurrency.ts` |
| `JobNotCancellableError` | `X_JOB_NOT_CANCELLABLE` | `src/errors.ts` |
| `JobIntrospectionUnsupportedError` | `X_JOB_INTROSPECTION_UNSUPPORTED` | `src/inspect-unsupported.ts` |
| `JobNotFoundError` | `X_JOB_NOT_FOUND` | `src/errors-requeue.ts` |
| `JobNotRequeueableError` (`./adapter`) | `X_JOB_NOT_REQUEUEABLE` | `src/errors-requeue.ts` |
| `JobRowStatusUnknownError` (`./adapter`) | `X_JOB_ROW_STATUS_UNKNOWN` | `src/errors.ts` |
| `JobTenantMismatchError` | `X_JOB_TENANT_MISMATCH` | `src/errors-tenant.ts` |
| `JobTimeoutError` | `X_JOB_TIMEOUT` | `src/errors.ts` |
| `LeaseLostError` | `X_JOB_LEASE_LOST` | `src/errors.ts` |
| `LimiterDeclarationInvalidError` (not exported) | `X_JOB_DECLARATION_INVALID` | `src/limiter-errors.ts` |
| `LimiterRefusedError` (not exported) | `X_RATE_LIMITED` | `src/limiter-errors.ts` |
| `LimiterUnenforceableError` (not exported) | `X_JOB_CONCURRENCY_UNENFORCEABLE` | `src/limiter-errors.ts` |

## Boundary

Tier 3. Imports `@ultimat3/core`, `@ultimat3/schema`, `@ultimat3/entity`,
`@ultimat3/policy`, `@ultimat3/cache`, `@ultimat3/time`. Never HTTP, render or UI.

## Supporting exports

`As of 2026-11-02`.

| Name | What |
|---|---|
| `ON_SETTLED_TIMEOUT_MS` | 30,000: the `onSettled` ceiling across every try unless the job declares `onSettledTimeout` |
| `SETTLE_GRACE_FACTOR` | 3: an `onSettled` debt older than this many `onSettledTimeout`s is a dead worker's, re-driven by the scheduler leader |
| `SETTLE_REDRIVE_INTERVAL_MS` / `SETTLE_REDRIVE_IDLE_INTERVAL_MS` | 60,000 / 300,000: how often the leader asks for lost debts after a pass that found some / none |
| `jobBatch`, `JobBatchOptions`, `JobBatchResult`, `BATCH_LOOK_MAX_MS` | [a batch](#waiting-for-them-jobbatch) |
| `JobTally`, `JobEnding` (types), `JOB_TALLY_ENDINGS` | what became of a set of jobs, `JobDriver.tally`'s answer. Optional on a driver of your own; without it `jobBatch` refuses. Without `JobDriver.holderIds`, optional too, it learns only from the send which jobs were queued already |
| `SettleDebt`, `SettleDebtJob` (types) | the `onSettled` debt a driver records (`JobDriver.settleDebt`) and the job a take reads |
