// The `job` primitive: durable background work. The shape is the contract's shape exactly.
//
// `idempotencyKey` is NON-OPTIONAL in the type. Queues deliver at least once — network
// partitions, visibility-timeout expiry and outbox relays all replay — so "did this already
// run?" is a question every job must answer. Making it optional means the answer is usually
// "nobody thought about it", and the bug (two charges, two welcome emails, two provisioned
// orgs) surfaces in production under load, never in a test. Requiring it by construction
// deletes that class of bug: there is no way to define a job that cannot be deduped.

import { assert, finiteCount } from '@ultimat3/core';
import { type JsonValue, parse } from '@ultimat3/schema';
import { finiteDurationMs } from './clock';
import { resolveConcurrency } from './concurrency';
import type { JobDescriptor } from './describe';
import { describeJob } from './describe';
import type { EnqueueResult } from './driver';
import { DEFAULT_QUEUE } from './driver';
import { IdempotencyRequiredError, JobNameTakenError } from './errors';
import { JobConcurrencyInvalidError } from './errors-concurrency';
import { JobDeclarationInvalidError, missingJobFields } from './errors-declaration';
import type { EnqueueManyOptions } from './job-enqueue-many';
import { instrumentedEnqueue } from './job-instrument';
import { awaitsRegistration, wasRegistered } from './job-unregistered';
import { isLimiter } from './limiter';
import { limiterGateFor } from './limiter-gate';
import { NO_TENANT, tenantKeyFrom } from './limits';
import type { EnqueueOptions } from './outbox';
import { jobsFacade } from './outbox';
import { resolvedRetry } from './retry-default';
import { assertRetryJitter } from './retry-jitter';
import type { JobSettled } from './settled';
import { ON_SETTLED_TIMEOUT_MS } from './settled';
import { inBody } from './step-scope';
import { assertJobTenant, jobTenantFor } from './tenant';

export type { AnyJobHandle, JobActor, JobDefinition, JobHandle, JobRunArgs } from './job-types';

import type {
  AnyJobHandle,
  FactoryJobDefinition,
  JobActor,
  JobDefinition,
  JobHandle,
  JobRunArgs,
} from './job-types';

/**
 * The registry, and its name-sorted list cached until the next write. Every claim reads the list
 * (`dropExhausted`), and a sort per claim bought nothing: the registry changes at boot. Every
 * write goes through these three, so no path can change the map and keep a stale list.
 */
class JobRegistry extends Map<string, AnyJobHandle> {
  #sorted: readonly AnyJobHandle[] | undefined;

  override set(name: string, handle: AnyJobHandle): this {
    this.#sorted = undefined;
    return super.set(name, handle);
  }

  override delete(name: string): boolean {
    this.#sorted = undefined;
    return super.delete(name);
  }

  override clear(): void {
    this.#sorted = undefined;
    super.clear();
  }

  sorted(): readonly AnyJobHandle[] {
    this.#sorted ??= Object.freeze([...this.values()].sort((a, b) => byName(a.name, b.name)));
    return this.#sorted;
  }
}

const registry = new JobRegistry();
/** Process-monotonic — `resetJobs()` deliberately leaves it alone. */
let anonymous = 0;

/**
 * Proof `job()` built this handle, plus whether its definition named itself and which export
 * name registration stamped on it. Private, and deliberately not a registry lookup: the registry
 * is what `registerJob` rewrites, so a guard that read it would reject exactly the handles
 * registration exists to rename.
 */
interface JobOrigin {
  readonly declaredName: boolean;
  /** The export name already stamped, once one has been. `undefined` while still provisional. */
  readonly exportName?: string;
}

const origin = new WeakMap<object, JobOrigin>();

export function job<I, R = unknown, Replay = never>(
  definition: JobDefinition<I, R, Replay>,
): JobHandle<I> {
  return declareJob(definition, false);
}

/**
 * `job()` for a factory over it (`purge()`, `backfill()`, …): `retry: undefined` is "declares
 * none", the app's default read when `handle.retry` is. Internal — not on the barrel.
 */
export function factoryJob<I, R = unknown, Replay = never>(
  definition: FactoryJobDefinition<I, R, Replay>,
): JobHandle<I> {
  return declareJob(definition, true);
}

function declareJob<I, R, Replay>(
  definition: FactoryJobDefinition<I, R, Replay>,
  factory: boolean,
): JobHandle<I> {
  anonymous += 1;
  const name = definition.name ?? `anonymous-job-${anonymous}`;

  // Runtime backstops for generated code and JS callers; TS already forbids omitting any of them.
  // Collected, never one at a time — see `JobDeclarationInvalidError`. The two fields with a code
  // of their own keep it when they are the only thing missing: shipped codes keep their meaning.
  const missing = missingJobFields(definition, factory);
  if (missing.length === 1 && missing[0] === 'idempotencyKey') {
    throw new IdempotencyRequiredError({ job: name, positional: definition.name === undefined });
  }
  if (missing.length > 0 && !(missing.length === 1 && missing[0] === 'tenant')) {
    throw new JobDeclarationInvalidError({ job: name, missing });
  }
  assertJobTenant(name, definition.tenant);
  // A COUNT, so whole and finite as well as at least 1: `>= 1` alone admitted `Infinity` and
  // `1.5`, which the memory driver ran and Postgres refused at the first enqueue (`$7::int`).
  // Zero is not "never retries" — that is `attempts: 1` — it is a job that never executes at all.
  if (definition.retry !== undefined) {
    finiteCount(`job "${name}"`, 'retry.attempts', definition.retry.attempts, 1);
    assertRetryJitter(name, definition.retry.jitter);
  }
  // `concurrency: 0` is not "no cap" — it is a fleet slot table that grants nothing, and the job
  // is permanently unrunnable with no log line. Refused where it is written, plain or keyed.
  const concurrency = resolveConcurrency(name, definition.concurrency);
  // A look-alike from generated code or JS reaches no gate, so the budget would be spent by nobody.
  if (definition.limiter !== undefined && !isLimiter(definition.limiter)) {
    throw new JobConcurrencyInvalidError({
      job: name,
      field: 'limiter',
      declared: definition.limiter,
      why: 'which limiter() did not build',
      edit: "limiter: stripeLimiter — the value limiter('stripe', { rate, concurrency }) returned, imported",
    });
  }

  const stepTimeoutMs =
    definition.stepTimeout === undefined
      ? undefined
      : finiteDurationMs(definition.stepTimeout, `job "${name}"`, 'stepTimeout');
  const onSettledTimeoutMs =
    definition.onSettledTimeout === undefined
      ? ON_SETTLED_TIMEOUT_MS
      : finiteDurationMs(definition.onSettledTimeout, `job "${name}"`, 'onSettledTimeout');
  assert(
    onSettledTimeoutMs > 0,
    `job "${name}" declares onSettledTimeout ${String(definition.onSettledTimeout)}, which is no ceiling at all`,
    `set a finite positive onSettledTimeout on job("${name}") — "30s" or 30_000 — or omit the field for the default`,
  );
  const stepOutputMaxBytes =
    definition.stepOutputMax === undefined
      ? undefined
      : finiteCount(`job "${name}"`, 'stepOutputMax', definition.stepOutputMax, 1);
  // A whole count of at least one: `0` refuses every enqueue, `NaN` and `Infinity` none — the
  // opposite of a ceiling each way, so refused where it is written.
  const maxPending =
    definition.maxPending === undefined
      ? undefined
      : finiteCount(`job "${name}"`, 'maxPending', definition.maxPending, 1);
  const eventPollMs =
    definition.eventPoll === undefined
      ? undefined
      : finiteDurationMs(definition.eventPoll, `job "${name}"`, 'eventPoll');
  // `withStepTimeout` reads `<= 0` as "no ceiling at all" and a poll of zero is a suspension that
  // resumes immediately, forever. Both are an author who asked for a limit and got the opposite,
  // so they are refused where they are written — the same answer `concurrency: 0` gets.
  //
  // FINITE, not merely positive: `> 0` admits `Infinity`, which is the same defect spelled the
  // other way. `eventPoll: Infinity` parks a waiting step and schedules the poll that would wake
  // it for never; `stepTimeout: Infinity` is a ceiling no step can reach. `NaN` fails `> 0` on its
  // own, and is covered here so the predicate says what it means rather than passing by accident.
  assert(
    stepTimeoutMs === undefined || (Number.isFinite(stepTimeoutMs) && stepTimeoutMs > 0),
    `job "${name}" declares stepTimeout ${String(definition.stepTimeout)}, which is no ceiling at all`,
    `set a finite positive stepTimeout on job("${name}") — "30s" or 30_000 — or omit the field for no per-step ceiling`,
  );
  assert(
    eventPollMs === undefined || (Number.isFinite(eventPollMs) && eventPollMs > 0),
    `job "${name}" declares eventPoll ${String(definition.eventPoll)}, which parks a waiting step for no time at all`,
    `set a finite positive eventPoll on job("${name}") — "5s" or 5_000 — or omit the field for the 30s default`,
  );

  const settleReplay = definition.settleReplay;
  const handle: JobHandle<I> = {
    kind: 'job',
    name,
    queue: definition.queue ?? DEFAULT_QUEUE,
    // A getter: the app's default is installed by the boot, after this handle was built.
    get retry() {
      return resolvedRetry(definition.retry);
    },
    concurrency: concurrency.limit,
    whenBusy: concurrency.whenBusy,
    limiter: definition.limiter,
    maxPending,
    timeoutMs:
      definition.timeout === undefined
        ? undefined
        : finiteDurationMs(definition.timeout, `job "${name}"`, 'timeout'),
    stepTimeoutMs,
    onSettledTimeoutMs,
    eventPollMs,
    stepOutputMaxBytes,
    compensates: definition.compensates === true,
    input: definition.input,
    parse(raw: unknown): I {
      return parse(definition.input, raw) as I;
    },
    idempotencyKeyFor(input: I): string {
      const key = definition.idempotencyKey(input);
      assert(
        typeof key === 'string' && key.length > 0,
        `job "${name}" idempotencyKey returned an empty string`,
        `return a non-empty stable key from job("${name}").idempotencyKey — an empty key makes every enqueue look like a duplicate of every other`,
      );
      return key;
    },
    tenantFor(input: I): string | undefined {
      return jobTenantFor(name, definition.tenant, input);
    },
    // `handle.name`, never the captured `name`: `registerJob` rebinds it in place.
    concurrencyKeyFor(input: I): string | undefined {
      return concurrency.keyFor(handle.name, input);
    },
    // A declared `limiter` gates the BODY, so its refusal takes `executeJob`'s uncounted
    // `X_RATE_LIMITED` deferral; `handle.name`, read per run, because registration renames.
    run(args: JobRunArgs<I>): Promise<unknown> {
      const declared = definition.limiter;
      const body = (): Promise<unknown> => inBody(() => definition.run(args));
      if (declared === undefined) return body();
      return limiterGateFor(declared).run(handle.name, args.runId, body);
    },
    declaresOnSettled: typeof definition.onSettled === 'function',
    ...(settleReplay === undefined
      ? {}
      : {
          settleReplay: {
            schema: settleReplay.schema,
            project: (result: unknown) => settleReplay.project(result as R),
          },
        }),
    onSettled(settled: JobSettled<unknown, unknown, JsonValue>): Promise<void> {
      // The runner supplies the job's own parsed input, live result, or stored projection.
      return definition.onSettled?.(settled as JobSettled<I, R, Replay>) ?? Promise.resolve();
    },
    // Under the producer span, so the row's `traceparent` is the enqueue's own (`job-instrument.ts`).
    enqueue(input: I, options?: EnqueueOptions): Promise<EnqueueResult> {
      return instrumentedEnqueue(handle.name, options?.queue ?? handle.queue, () =>
        jobsFacade().enqueue(handle, input, options),
      );
    },
    enqueueMany(inputs: readonly I[], options?: EnqueueManyOptions) {
      return instrumentedEnqueue(handle.name, options?.queue ?? handle.queue, () =>
        jobsFacade().enqueueMany(handle, inputs, options),
      );
    },
    as(actor: JobActor | null, input: I, options: EnqueueOptions = {}): Promise<EnqueueResult> {
      const tenantId = options.tenantId ?? tenantFor(actor);
      // `NO_TENANT` is the limiter's own bucket for an absent tenant, so leaving the column
      // empty is the same limit and one less fake org id on the row.
      //
      // `enqueuedBy` is the actor's id and NOTHING ELSE crosses: the body runs with system
      // authority, so this is an audit column, not a principal. See `JobActor.id` for why the
      // framework chose attribution over impersonation.
      const enqueuedBy = options.enqueuedBy ?? actor?.id;
      return handle.enqueue(input, {
        ...options,
        ...(tenantId === NO_TENANT ? {} : { tenantId }),
        ...(enqueuedBy === undefined ? {} : { enqueuedBy }),
      });
    },
    // Reads `handle`, never the captured `name`: `nameJobs()` rebinds the property in place.
    describe(): JobDescriptor {
      return describeJob(handle);
    },
  };

  origin.set(handle, { declaredName: definition.name !== undefined });
  if (definition.name === undefined) awaitsRegistration(handle, declareJob);
  // Refused here, not at `registerJob`: a second `job({ name: 'send-digest' })` would otherwise
  // overwrite the seated handle and silently take over delivery of every row already queued
  // under that key. The anonymous names cannot collide — the counter above only ever grows.
  if (registry.has(name)) throw new JobNameTakenError({ kind: 'job', name });
  registry.set(name, handle as AnyJobHandle);
  return handle;
}

/** `orgId` is optional-with-undefined on an actor and optional-only on `tenantKeyFrom`. */
function tenantFor(actor: JobActor | null): string {
  const orgId = actor?.orgId;
  return tenantKeyFrom(orgId === undefined ? undefined : { orgId });
}

/**
 * Structural, not nominal: an object counts as a job handle only if `job()` built it, because
 * only then does a retry policy, an idempotency key and a queue exist behind it. A look-alike
 * carrying `kind: 'job'` never reaches the registry, the queue or the manifest.
 */
export function isJobHandle(value: unknown): value is AnyJobHandle {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'job' &&
    origin.has(value)
  );
}

/**
 * Register `target` under `name`, stamping the name onto the handle the module exported rather
 * than seating a differently-named copy: `import { notifySubscribers }` is the handle
 * `enqueue()` routes through after boot, with nothing to remember.
 *
 * A definition that supplied its own `name` keeps it. A job name is the durable queue key that
 * queued, retrying and dead-lettered rows already carry, so renaming an export must never move
 * where they are delivered.
 */
export function registerJob<H extends AnyJobHandle>(name: string, target: H): H {
  const source = origin.get(target);
  const key = source?.declaredName === true ? target.name : name;
  const seated = registry.get(key);
  // Re-registering the SAME handle under the SAME name is one registration seen twice, not a
  // collision: `defineApi` hands over a feature module at boot and the framework's module scan
  // reaches the same declaration file directly. Only a DIFFERENT job under a taken name is the
  // ambiguity `X_JOB_DUPLICATE` exists to refuse.
  if (seated !== undefined) {
    if (seated !== (target as AnyJobHandle))
      throw new JobNameTakenError({ kind: 'job', name: key });
    return target;
  }
  // One handle, two export names — `export { notify as first, notify as second }`. The rebind
  // below is in place, so the second alias would move the durable queue key to whichever name
  // the module happened to export last, and queued rows would stop being delivered.
  if (source?.exportName !== undefined && source.exportName !== key)
    throw new JobNameTakenError({ kind: 'job', name: key });
  registry.delete(target.name);
  // The caller holds a reference to this exact object, so rebind its name in place.
  Object.defineProperty(target, 'name', { value: key, configurable: true });
  if (source !== undefined) origin.set(target, { ...source, exportName: key });
  wasRegistered(target);
  registry.set(key, target as AnyJobHandle);
  return target;
}

/**
 * Called by generated code with `{ onboardOrg, sendDigest }` so queue rows carry the export
 * name rather than a positional id. `registerJobs(module)` is the call app code makes; this is
 * the same rules over an explicit record — a declared `name` wins, and a second handle under a
 * taken name is `X_JOB_DUPLICATE`.
 */
export function nameJobs(record: Readonly<Record<string, AnyJobHandle>>): void {
  for (const [exportName, handle] of Object.entries(record)) registerJob(exportName, handle);
}

export function getJob(name: string): AnyJobHandle | undefined {
  return registry.get(name);
}

/**
 * Code-unit compare, never `localeCompare`. This list is projected into `x.manifest.json`, which
 * both tracked apps COMMIT and `x verify`'s drift step diffs byte for byte — and `localeCompare`
 * with no locale argument answers from the runtime's ICU default and collation version, so the
 * same source could sort two ways on two machines. `@ultimat3/http`'s `describeRoutes` states the
 * same rule; the comparator is restated rather than imported because `http` is not below this
 * package on the tier table.
 */
const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function registeredJobs(): readonly AnyJobHandle[] {
  return registry.sorted();
}

/**
 * Clears the registry and NOT the counter, for `resetTasks`'s reason: an `anonymous-job-<n>`
 * re-minted after a reset shares its name with a handle an earlier test file still holds.
 */
export function resetJobs(): void {
  registry.clear();
}

/**
 * Put the registry back to exactly `handles` — `restoreTasks`' twin. `job()` registers at module
 * scope, once per `bun test` process, so a test whose premise is "only these jobs" (`x exercise`
 * over a fixture) empties the registry and hands every inherited handle back after it.
 */
export function restoreJobs(handles: readonly AnyJobHandle[]): void {
  registry.clear();
  for (const handle of handles) registry.set(handle.name, handle);
}

/**
 * Registered jobs as the manifest, the `/_x` jobs panel and the MCP dev server need them.
 * Name-sorted because `x.manifest.json` is committed and diffed — an iteration-order-dependent
 * list would show up as a spurious change on every build. Each row is the handle's own
 * `describe()`, so the list and the single job can never disagree.
 */
export function describeJobs(): readonly JobDescriptor[] {
  return registeredJobs().map((handle) => handle.describe());
}
