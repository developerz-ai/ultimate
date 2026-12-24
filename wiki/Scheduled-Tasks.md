# Scheduled tasks

A `task` is a cron trigger that enqueues jobs. It never does work itself.

`As of 2026-08`. Stable API — semver from here ([Upgrading](Upgrading)).

## The canonical shape

```ts
// task (cron)
import { type JobHandle, task } from '@ultimat3/jobs';

declare const sendDigest: JobHandle<{ occurrenceMs: number }>;

export const nightlyDigest = task({
  cron: '0 3 * * *',
  tz: 'UTC',
  // The occurrence, never the wall clock: a catch-up tick runs long after the instant it fires
  // for, and a payload read off `Date.now()` there is silently for the wrong day.
  enqueue: (occurrenceMs) => [[sendDigest, { occurrenceMs }]],
});
```

## A task only enqueues

If it has a handler body, it is a [job](Jobs-And-Workflows), not a task.

| Concern | Where it lives |
|---|---|
| When to fire | `task.cron` + `task.tz` |
| What to enqueue | the `enqueue` field — `(occurrenceMs) => [[jobRef, input], …]` |
| The work | the `job`'s `run` |
| Retries, steps, concurrency, rate limits | the `job` |
| Idempotency | the `job`'s `idempotencyKey` — this is what absorbs a double fire |
| Observability of the run | the job's spans and `x jobs show <id>` |

`enqueue` must be cheap and synchronous-shaped: build inputs, return the list. Fanning out per tenant is a job that enqueues children, not a loop with a DB read inside `enqueue`.

```ts
import { type JobHandle, task } from '@ultimat3/jobs';

declare const fanOutKeyRotation: JobHandle<Record<string, never>>;

export const rotateApiKeys = task({
  cron: '15 2 * * 1',
  tz: 'Europe/Berlin',
  enqueue: () => [[fanOutKeyRotation, {}]],
});
```

## A job on its own cron — `cronJob()`

A job that one task fires, and nothing else enqueues, is ONE declaration: `cronJob()` returns the job handle, and its `.schedule` is the task. A factory over `job()` and `task()`, not a ninth primitive (`PRIMITIVE_FACTORIES`). `As of 2026-11`.

```ts
import { cronJob, t } from '@ultimat3/jobs';

export const sendDigest = cronJob({
  name: 'sendDigest',
  cron: '0 3 * * *',
  tz: 'UTC',
  input: t.object({ runDate: t.string }),
  // The occurrence's instant, never the wall clock — the rule `enqueue` follows above.
  payload: (occurrenceMs) => ({ runDate: new Date(occurrenceMs).toISOString().slice(0, 10) }),
  idempotencyKey: ({ runDate }) => `digest:${runDate}`,
  tenant: 'none',
  retry: { attempts: 3 },
  async run({ input }) {
    return input.runDate;
  },
});

// The task, `sendDigest.schedule`: `.enqueue()`, `.describe()`, `.entries()` like any other.
export const digestTask = sendDigest.schedule;
```

| Field | Rule |
|---|---|
| `name` | **required**, unlike `job()`: the task is `<name>.schedule`, and the scheduler keys a task's last fire and occurrence lock by name |
| `cron`, `tz`, `catchUp`, `maxCatchUp` | the task's, with the task's rules: `tz` required and IANA |
| `input` + `payload` | together or not at all. `payload(occurrenceMs)` builds one occurrence's input. Without `input` the job takes none and each occurrence enqueues `{}` |
| `idempotencyKey` | optional: default `() => name` — one live run at a time, and a manual `.schedule.enqueue()` during one is that run. A tick's key is occurrence-scoped on top, as for every task |
| everything else | `job()`'s fields, unchanged: `tenant`, `retry`, `queue`, `timeout`, `concurrency`, `run`, … |

Hand the job's module to `defineApi({ jobs })`; the task registers with it — it needs no `tasks` entry. A task that fires several jobs, or a job other code also enqueues, stays a `task()` beside its jobs.

**One job per org, from a schedule**: the schedule belongs to no org (`tenant: 'none'`), the org list is read inside `crossTenant()` as a service actor, and each child job is tenant-scoped and runs as its org — the whole pattern, with a test that runs it, is `x docs 'jobs.README#one-job-per-org-from-a-schedule'`. Fire it now in dev with `x tasks run <name>.schedule`.

## The fluent surface

Every projection is a method on the task — `nightlyDigest.enqueue()`, never `runTask(nightlyDigest)` — and every declared field is lifted onto it. A task has no `.def`.

| Member | Is | Rule |
|---|---|---|
| `nightlyDigest.entries(occurrenceMs?)` | the `[[jobRef, input], …]` pairs this task fires — the handle's read of the declared `enqueue` field | built **for that occurrence**, not for "now" — a catch-up dispatch runs long after the instant it fires for, and a payload derived from the wall clock there is silently for the wrong day. Defaults to now, the honest answer for the two callers that have no occurrence: a manual `enqueue()` and `describe()` |
| `.enqueue(options?)` | fire the declared entries immediately | the backfill and "run it again" path — no scheduler, no leader, no tick. Goes through the **same facade `<job>.enqueue` uses**, so it joins the caller's transaction on the same terms. Returns one `{ job, result }` per entry |
| `.describe()` | the manifest row | `kind`, `name`, `cron`, `tz`, `catchUp`, `maxCatchUp`, `jobs` — the job names, in declaration order, because a task's entries are a sequence and not a set |
| `.kind` `.name` `.cron` `.tz` `.catchUp` `.maxCatchUp` | the declaration, lifted | readable, and already resolved: `kind` is `'task'`, `catchUp` defaults to `'skip'`, `maxCatchUp` to `10` |

A task reaches its jobs only through its own entries, and those entries carry job **handles**, never job names. So the scheduler dispatches with `<job>.idempotencyKeyFor(input)` and `<job>.retry.attempts` read off the handle — a task never restates a job's retry policy and never resolves a job by string.

Manual `enqueue()` and a scheduled tick differ in exactly one place: the key. A tick's is occurrence-scoped, `<task>:<occurrenceMs>:<the job's own key>`, so two schedulers or a retried tick cannot double-fire that occurrence. `enqueue()` uses the job's plain key, because a manual run has no occurrence to scope to — and scoping it to whichever occurrence it happened to land in is the one thing that would make a backfill dedupe against a real tick.

## Fields

| Field | Required | Rule |
|---|---|---|
| `cron` | yes | standard 5-field expression. No seconds field, no `@hourly` aliases — one way to write it. Two day fields: with neither beginning with `*`, either matches (`0 9 1 * mon`: the 1st and every Monday); beside one that does, a step included, both must (`0 9 */2 * 1-5`: every other day, weekdays only) — `As of 2026-12` |
| `tz` | yes | explicit IANA zone (`'UTC'`, `'Europe/Berlin'`, `'America/New_York'`). Omitting it is a compile error |
| `enqueue` | yes | `(occurrenceMs) => [[jobRef, input], …]`. Zero or more pairs; an empty list is a valid no-op tick. Read back through the handle as `entries()`, never as `.enqueue` — that name on the handle is the *fire* method |
| `catchUp` | no — default `'skip'` | what to do when the scheduler was down across one or more occurrences. `'skip'` collapses them into one dispatch for the **latest** missed occurrence and drops the older ones, `'run-once'` fires a single catch-up for the **earliest** missed one, `'run-all'` fires one per missed occurrence |
| `maxCatchUp` | no — default `10` | how many occurrences one round of `'run-all'` fires; the rest wait for the next round. `'skip'` and `'run-once'` fire ONE occurrence whatever the gap — the latest missed and the earliest — so neither is capped by it |
| `name` | no | the export name, stamped by `defineApi({ tasks: [scheduledTasks] })`. A module nobody hands over keeps `anonymous-task-<n>`; a definition carrying its own `name:` keeps that |

Nothing else. There is no `timeout`, no `retry`, no `concurrency` on a task — those belong to the job it enqueues. No `queue` either: the queue is the job's, and a per-call override rides on the fire, as `<task>.enqueue({ queue })`.

## `tz` is required for a reason

| Without explicit tz | Consequence |
|---|---|
| Server-local time | the schedule silently moves when the container's `TZ` changes or a region differs |
| Fixed offset (`+02:00`) | drifts by an hour twice a year against "3am local" |
| DST spring-forward gap | a `2:30` local tick has no instant — it fires moved forward by the jump, at `3:30`, once |
| DST fall-back overlap | a `1:30` local tick occurs twice — a fixed time (`30 1 * * *`) fires **once**, on the first occurrence; an interval (`*/5 * * * *`, `0 * * * *` — minute or hour field `*` or `*/n`) runs through both passes, because the repeated hour is real elapsed time |

**`tz` is checked against the runtime's own IANA database, not merely for non-emptiness** `As of 2026-08`. The declaration asks `Intl.DateTimeFormat` to resolve the zone, and `Intl` carries the runtime's copy of the tz database — the only check that can tell `America/Bogota` from `Bogota`. So a non-empty string is not a timezone:

```
X_INVARIANT: task "nightlyDigest" has tz "Bogota", which is not a zone in the IANA tz database
fix: use the full zone id on task("nightlyDigest"), e.g. tz: 'America/Bogota' — list the valid
     ones with: bun -e "console.log(Intl.supportedValuesOf('timeZone').join('\n'))"
```

It fails at declaration, not at the first tick. The alternative is what an abbreviation used to do: resolve every occurrence in UTC and run the cron five hours off, silently, forever.

Store UTC, schedule against an explicit zone, format at the edge. See [Timezones and dates](Timezones-And-Dates).

## The `scheduler` role

Fixed **1**. Cron dispatch only.

| Property | Behavior |
|---|---|
| Leader election | an **expiring lease row** in `x_scheduler_leader` (`postgresLeaseLeader`), never `pg_try_advisory_lock` — that grant belongs to the **session**, not to the process: it outlives every transaction, survives or dies by the pool's reset policy on release, and either way no node can renew it or prove it still holds one. A stranded lock nobody can release and a lock silently dropped mid-round are both wrong for election. Whoever holds an unexpired row dispatches |
| Renewal | `acquire()` **is** the renewal, sent every `ttlMs / 3` (20s) — tick 1s, lease TTL `DEFAULT_LEADER_TTL_MS` = 60s. A node that stops renewing loses the lease by expiry, with nothing to clean up: a killed leader's standby takes over up to ~80s later (the 60s lease, then its next ask), a drained one's within 20s (the drain deletes the row; the standby's next ask takes it). As of 2026-11-12 |
| Second instance | a warm standby, not a duplicate. It calls `acquire()` every `renewEveryMs` (20s), the cadence the leader renews on, not every round; while another node holds an unexpired row it acquires nothing and dispatches nothing, and its first ask after that row expires takes the row and makes it the leader |
| Leadership lost | logged once as `jobs.scheduler.leadership-lost`; the node keeps polling and takes over on its first ask (every 20s) after the holder's lease expires. **The process does not exit**, and neither does a `replicator` container that loses its lock: it stands by unready and re-asks. Only `x dev --role replicator` refuses (`X_REPLICATOR_SLOT_HELD`) |
| `/readyz` on the standby | on the metrics port only: `ROLE=scheduler` binds `METRICS_PORT` (default 9090) and no HTTP server. Liveness is `/healthz` there, 503 once the dispatch loop stops turning — the probe [`docs/ops/01-kubernetes.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/ops/01-kubernetes.md) declares. Nothing routes request traffic to a scheduler in the first place |
| Missed tick (leader down, node paused, clock jump) | **fires late rather than being skipped** |
| Double fire during handover | on Postgres the jobs and the watermark move in one statement: the second fire queues nothing. On another queue each job carries an id made of the task, the occurrence and its own name, tenant and key, and the second fire is answered with the first one's row, finished or not (`As of 2026-12`, [Jobs](Jobs-And-Workflows)) |
| Drain on SIGTERM | registered at the `accept` phase: stop dispatching, wait out the dispatch round in flight, then delete the lease row — the standby promotes on its next round rather than waiting out the TTL, and never onto an occurrence this node is still enqueueing for |
| Two dispatch rounds at once | impossible in one process. The timer re-arms on the round it finished, and any other caller joins that round instead of opening a second one over the same last-tick state |
| Durable state | none in the process. Last-tick state is a Postgres row |

That chain is the whole safety argument: **at-least-once dispatch + required job idempotency = effectively-once work.** A scheduler that guarantees exactly-once dispatch does not exist; one that guarantees never-silently-skipped does.

Role table and drain sequence: [Deployment](Deployment).

## Introspection

| Command / tool | Output |
|---|---|
| `x tasks list --json` | the descriptor — `name`, `cron`, `tz`, `catchUp`, `maxCatchUp`, `jobs` — plus the resolved **`next`** occurrence, rendered in the task's own `tz`, and its `nextMs` epoch instant; and the **`last`** fire (`last`, `lastMs`, `lastFiredAtMs` — `null` before the first), read from the queue, which `x tasks` opens when a task is declared. All derived, never declared fields |
| `x tasks show <name> --json` | the same, plus the cron in words (`describe`) and the next N occurrences (`--count`, default 5) |
| `x tasks run <name> --json` | fires the task now: each job its occurrence enqueues goes onto the app's queue (`TaskHandle.enqueue()`, the run-now path; the scheduler's watermark is untouched, so the next scheduled occurrence still fires). Beside an `x dev` on the embedded database it refuses with the stop–run–restart fix; where the environment resolves `production` it needs `--production` (or `ULTIMATE_TASK_RUN=<name>` in a container), else `X_TASK_RUN_PRODUCTION`. `x g cron-job` prints it as its next step. `As of 2026-11-19` |
| `/admin/jobs/tasks` | the jobs dashboard every `defineAdmin()` serves: schedule, zone, last fire, next fire (`nextTaskRun`), paused; pause, resume and run now behind `job:manage` → [Admin dashboard](Admin-Dashboard#the-jobs-dashboard) |
| MCP `admin.x_job_tasks.list`, `admin.action.job.task.run-now` | the same screen and actions as admin MCP tools, same authz: listing needs `job:read`, run-now `job:manage` — which `x new`'s `admin` role does **not** hold (it holds `job:read`); grant it in `apps/web/shared/roles.ts` to see the tool |
| `/_x` dev panel | the jobs tab: the dev process's tasks beside its queues and runs |
| `x.manifest.json` | generated `tasks` section — the build-time source of truth |
| `<task>.describe()` | in process: `kind`, `name`, `cron`, `tz`, `catchUp`, `maxCatchUp`, and the job names it enqueues |
| `<task>.entries(occurrenceMs?)` | in process: the exact pairs that occurrence fires, inputs included — which `describe()` drops |

```
$ x tasks list --json
{"ok":true,"command":"tasks","summary":"1 task(s)","findings":[],"data":[
  {"kind":"task","name":"nightlyDigest","cron":"0 3 * * *","tz":"UTC","catchUp":"skip",
   "maxCatchUp":10,"jobs":["sendDigest"],
   "nextMs":1786503600000,"next":"2026-08-12T03:00:00Z"}]}
```

`next` carries the task's own zone offset, never a machine-local one: the same `0 3 * * *` in `America/New_York` reads `2026-03-06T03:00:00-05:00` before the spring-forward and `2026-03-09T03:00:00-04:00` after it.

## Testing

A task is tested without a scheduler: `task.entries(occurrenceMs)` is what a tick would enqueue. `clock.advance` fires no cron, `As of 2026-11` — the `runJobs` fixture runs no scheduler. A test of a whole dispatch round builds `jobScheduler({ driver, clock, tasks })` and calls `tick()`.

```ts
import { type JobHandle, task } from '@ultimat3/jobs';
import { expect, unitTest } from '@ultimat3/testing';

declare const sendDigest: JobHandle<{ occurrenceMs: number }>;

const nightlyDigest = task({
  cron: '0 3 * * *',
  tz: 'UTC',
  enqueue: (occurrenceMs) => [[sendDigest, { occurrenceMs }]],
});

unitTest('nightlyDigest enqueues one digest for the occurrence it fires for', () => {
  const occurrenceMs = Date.parse('2026-03-04T03:00:00.000Z');
  expect(nightlyDigest.describe()).toMatchObject({ cron: '0 3 * * *', tz: 'UTC' });
  expect(nightlyDigest.entries(occurrenceMs)).toEqual([[sendDigest, { occurrenceMs }]]);
});
```

| Asserted | Why |
|---|---|
| Occurrences over a window | walk `nextTaskRun(task, from)`: the cron expression means what you think in the declared `tz` |
| Idempotency absorbs a replayed tick | `runJobs.enqueue` the same entry twice; `runJobs.depth(job)` must not change |
| DST boundary | `nextTaskRun` across a spring-forward and a fall-back in the task's zone |
| `entries(occurrenceMs)` returns the right inputs | the pairs, not the work |

Runner: `x test unit` for the entries, `x test job` for the job they enqueue. See [Testing](Testing).

## Errors

| Code | Cause | Fix |
|---|---|---|
| `X_IDEMPOTENCY_REQUIRED` | a task enqueues a job with no idempotency key — a double fire would duplicate work | add `idempotencyKey` to the job |
| `X_FORBIDDEN` | the task's system actor lacks a permission the enqueued action requires | grant it explicitly; a task never bypasses [policies](Policies-And-Authz) |
| `X_DRAINING` | a tick landed while the leader was releasing its lock | none — the standby promotes and the tick fires late |

Full index: [Error codes](Error-Codes).

## Rules

- A task never contains a handler body. If it does work, it is a `job`.
- `tz` is always explicit and always IANA.
- Every job a task enqueues must be idempotent — that is what makes leader handover safe.
- Never rely on a task firing at an exact instant. Rely on it firing.
- Never use a task as a poller for something an [action](Actions) could publish. Cron is a fallback, not an event bus.
- One task per schedule. Two schedules for one job is two tasks, not a conditional inside `enqueue`.
