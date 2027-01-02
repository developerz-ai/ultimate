// `jobBatch()`: many jobs of one kind, sent and awaited by the job that sent them. No primitive and no
// table of its own: the sending is a step, the wait is a step, and the callback is the next line of the
// body. So each survives a crash as any step does, and what follows a batch is reached once.
//
// Asked of the children's own ROWS (`JobDriver.tally`) and never counted by them: a counter each child
// moves on its way out is one row every worker locks, and an ending that forgets it (a cancel, a lease
// that lapsed on the last attempt, a worker of another release) is a batch that waits for good.

import { finiteOption } from '@ultimat3/core';
import type { DurationInput } from './clock';
import { finiteDurationMs } from './clock';
import type { ClaimedJob, EnqueueRequest, EnqueueResult, JobDriver } from './driver';
import {
  JobBatchMisplacedError,
  JobBatchOfItselfError,
  JobBatchTooLargeError,
} from './errors-batch';
import { StepOutputTooLargeError } from './errors-steps';
import { JobIntrospectionUnsupportedError } from './inspect-unsupported';
import type { JobHandle } from './job';
import type { PlannedEnqueueOptions } from './job-enqueue-many';
import { chunked, sendRequests } from './job-enqueue-many';
import type { JobEnding, JobTally } from './job-tally';
import { jobsFacade } from './outbox';
import { currentStep, jobRunSeams } from './step-scope';
import type { Draft, DraftStep } from './steps-draft';
import type { PollStep } from './steps-poll';

/** The least and the most a batch waits between two looks; in between, a tenth of its age. */
const LOOK_MIN_MS = 1_000;
export const BATCH_LOOK_MAX_MS = 300_000;

/**
 * How long a child with no row counts as still to come on a driver that cannot say (`JobDriver.behind`).
 * One sent under the key of a run that a cancel is undoing has none until that run has ended.
 */
const TO_COME_MS = 86_400_000;

/** The most the list of a batch may be on the run's record, where it stands until all are sent. */
export const BATCH_LIST_MAX_BYTES = 33_554_432;

/** What `jobBatch` needs of the run it is called in; `executeJob` hands it over (`step-scope.ts`). */
export interface BatchSeams {
  readonly job: string;
  readonly claimed: Pick<ClaimedJob, 'id' | 'tenantId' | 'idempotencyKey'>;
  readonly driver: JobDriver;
  /** Neither `poll` nor `draft` claims its name: a batch claims all of its own before it sends. */
  readonly claim: (name: string) => void;
  readonly poll: PollStep;
  readonly draft: DraftStep;
  readonly outputMaxBytes: number;
  /** The job's declared `eventPoll`: the most between two looks, when it is declared. */
  readonly lookMaxMs: number | undefined;
  readonly now: () => number;
}

export interface JobBatchOptions {
  /**
   * Stop waiting after this long, with the rest counted as `unfinished`: they go on. Without one the
   * batch waits until every job has ended, a paused queue included.
   */
  readonly timeout?: DurationInput;
}

/** How a batch stands. Every job of it is counted once: `total` is the sum of the other five. */
export interface JobBatchResult {
  /** Jobs, not inputs: two inputs of one `idempotencyKey` are one job. */
  readonly total: number;
  readonly completed: number;
  /** Failed for good: dead-lettered, dropped, expired, or refused by a busy key. */
  readonly failed: number;
  readonly cancelled: number;
  /** Still at work: only after a `timeout`. */
  readonly unfinished: number;
  /** Ended, and its row deleted since: by `x jobs delete`, or by retention in a batch of weeks. */
  readonly gone: number;
  /** The `failed` and the `cancelled`, in the order they were sent, the first `JOB_TALLY_ENDINGS`. */
  readonly failures: readonly JobEnding[];
}

/** Base64 of 16 bytes an id where every one is a uuid as this package writes it, else the ids whole. */
type PackedIds = string | readonly string[];

/** The step that sent the batch: its jobs' ids, packed, for every look reads them. */
interface Sent {
  readonly at: number;
  readonly total: number;
  readonly ids: PackedIds;
  /** A bit an id: it had no row yet when they had all been sent. As long whatever the bits are. */
  readonly toCome: string;
}

type Shared = Omit<EnqueueRequest, 'id' | 'runId' | 'input' | 'idempotencyKey' | 'tenantId'>;

interface Listing {
  readonly id: string;
  readonly key: string;
  readonly tenant?: string | undefined;
  readonly input?: unknown;
  /** Queued already, as `id`, by another caller or by the attempt before: nothing is sent for it. */
  readonly held?: true | undefined;
}

/**
 * What is to be sent, whole, before any of it is: the requests, their common part said once. A worker of
 * 33.5 may read one of this release in a roll: it sends a `held` one under its `id`, as it always did.
 */
interface Listed {
  readonly shared: Shared | undefined;
  /** By id, those the queue has answered for. Never sent again: over and deleted, an id is nobody's. */
  readonly queued: readonly string[];
  /** The rest. */
  readonly jobs: readonly Listing[];
}

const ID_BYTES = 16;

/** One the packing gives back letter for letter. */
const PACKS = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * 16 bytes an id and not 36 characters: 10,000 fit the default ceiling of a step's output. A driver may
 * give its jobs ids of another form: packed, those were lost, and the batch was over before its jobs.
 */
const pack = (ids: readonly string[]): PackedIds =>
  ids.every((id) => PACKS.test(id))
    ? Buffer.from(ids.join('').replaceAll('-', ''), 'hex').toString('base64')
    : ids;

function unpack(packed: PackedIds): readonly string[] {
  if (typeof packed !== 'string') return packed;
  const hex = Buffer.from(packed, 'base64').toString('hex');
  const ids: string[] = [];
  for (let at = 0; at < hex.length; at += ID_BYTES * 2) {
    const id = hex.slice(at, at + ID_BYTES * 2);
    ids.push(
      `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`,
    );
  }
  return ids;
}

/** `ids`, in their order, marked where `marked` has them. */
function bitsOf(ids: readonly string[], marked: ReadonlySet<string>): string {
  const bits = Buffer.alloc(Math.ceil(ids.length / 8));
  for (const [at, id] of ids.entries()) {
    if (marked.has(id)) bits[at >> 3] = (bits[at >> 3] ?? 0) | (1 << (at & 7));
  }
  return bits.toString('base64');
}

function markedOf(ids: readonly string[], packed: string): ReadonlySet<string> {
  const bits = Buffer.from(packed, 'base64');
  return new Set(ids.filter((_, at) => ((bits[at >> 3] ?? 0) & (1 << (at & 7))) !== 0));
}

type TallyOf = (ids: readonly string[]) => Promise<JobTally>;

const sentOf = (ids: readonly string[], toCome: readonly string[], at: number): Sent => ({
  at,
  total: ids.length,
  ids: pack(ids),
  toCome: bitsOf(ids, new Set(toCome)),
});

const requestsOf = ({ shared, jobs }: Listed): readonly EnqueueRequest[] =>
  shared === undefined
    ? []
    : jobs.map(({ id, key, tenant, input }) => ({
        ...shared,
        ...{ id, runId: id, idempotencyKey: key, input },
        ...(tenant === undefined ? {} : { tenantId: tenant }),
      }));

/**
 * The list of the batch: one job a key, for the second of two would be sent again once the first had
 * finished. Every refusal is made here or by `assertFits`, with nothing sent: a run that died of one
 * later left its jobs at work and nobody waiting for them.
 */
function listOf(
  { job, claimed }: BatchSeams,
  batch: string,
  requests: readonly EnqueueRequest[],
): Listed {
  const byKey = new Map<string, Listing>();
  let shared: Shared | undefined;
  for (const { id = '', runId: _, input, idempotencyKey: key, tenantId, ...rest } of requests) {
    shared ??= rest;
    if (rest.name === job && key === claimed.idempotencyKey && tenantId === claimed.tenantId) {
      throw new JobBatchOfItselfError({ job, batch, jobId: claimed.id });
    }
    const place = JSON.stringify([tenantId ?? null, key]);
    if (!byKey.has(place)) byKey.set(place, { id, key, tenant: tenantId, input });
  }
  const jobs = [...byKey.values()];
  // As a replay will read it: what the queue holds is JSON too, so both attempts send one thing.
  const text = JSON.stringify({ shared, queued: [], jobs });
  const size = Buffer.byteLength(text);
  if (size > BATCH_LIST_MAX_BYTES) {
    const child = shared?.name ?? job;
    throw new JobBatchTooLargeError({ job, batch, child, bytes: size, max: BATCH_LIST_MAX_BYTES });
  }
  return JSON.parse(text) as Listed;
}

/** The jobs that are to end: two keys may have led to one row. */
const idsOf = ({ queued, jobs }: Listed): readonly string[] => [
  ...new Set([...queued, ...jobs.map((one) => one.id)]),
];

/** Asked once the holders are known, whose ids may be longer than ours. */
function assertFits({ job, outputMaxBytes, now }: BatchSeams, batch: string, listed: Listed): void {
  const bytes = Buffer.byteLength(JSON.stringify(sentOf(idsOf(listed), [], now())));
  if (bytes <= outputMaxBytes) return;
  const step = `${batch}:enqueue`;
  throw new StepOutputTooLargeError({ job, step, bytes, maxBytes: outputMaxBytes });
}

/**
 * Send, in one step. The list goes on the step's record before the first job goes out, each with its
 * id, and every later attempt sends that list: `inputs` is not asked again, for by then it may leave
 * out what was sent.
 *
 * A job another caller has queued under one of the keys is looked up before the list is put down, and
 * stands in it by ITS id, `held`. Known only from the send's answer, it was forgotten by a send that failed
 * later on: that job finished, its key was free, and the retry sent the input again. Sent under that id
 * all the same, the input ran again where the job's row was gone by then.
 *
 * What a statement sends leaves the list for its ids in that very statement, so a retry sends the rest
 * and no crash comes in between. Where one of its jobs met a row all the same, queued since the look or, on
 * Postgres, of a run a cancel is undoing, its id is known from the answer and put down after it. A crash
 * right there, and on a driver that puts no step along (`StepAlong`), leaves the look of the retry to find
 * each by its id.
 */
async function send<I>(
  seams: BatchSeams,
  tally: TallyOf,
  name: string,
  child: JobHandle<I>,
  given: readonly I[] | (() => Promise<readonly I[]> | readonly I[]),
  draft: Draft<Listed>,
): Promise<Sent> {
  const { driver } = seams;
  const plan = async (): Promise<Listed> => {
    let listed: Listed = { shared: undefined, queued: [], jobs: [] };
    const options: PlannedEnqueueOptions = {
      // A row staged in a transaction is not there until it commits, and this step ends before that.
      outbox: false,
      // Nothing goes out from there: the list is sent below, by its first attempt as by any other.
      planned: async (requests) => {
        listed = listOf(seams, name, requests);
        return [];
      },
    };
    await jobsFacade().enqueueMany(
      child,
      typeof given === 'function' ? await given() : given,
      options,
    );
    return listed;
  };
  let listed = draft.kept ?? (await plan());
  const jobs: Listing[] = [];
  let found = 0;
  for (const some of chunked(listed.jobs)) {
    const asked = some.filter((one) => one.held !== true);
    const ids = (await driver.holderIds?.(requestsOf({ ...listed, jobs: asked }))) ?? [];
    const holders = new Map(asked.map((one, at) => [one, ids[at]]));
    for (const one of some) {
      const id = holders.get(one);
      if (id !== undefined) found += 1;
      jobs.push(id === undefined ? one : { ...one, id, held: true });
    }
  }
  listed = { ...listed, jobs };
  if (draft.kept === undefined) assertFits(seams, name, listed);
  if (draft.kept === undefined || found > 0) await draft.keep(listed);
  for (const some of chunked(jobs)) {
    const toSend = some.filter((one) => one.held !== true);
    const sent = (idOf: (one: Listing) => string): Listed => ({
      ...listed,
      queued: [...listed.queued, ...some.map(idOf)],
      jobs: listed.jobs.slice(some.length),
    });
    const next = sent((one) => one.id);
    let answers: readonly EnqueueResult[] = [];
    const recorded =
      toSend.length === 0 ||
      (await draft.keepWith(next, async (step, by) => {
        let put = false;
        const recorded = (): void => {
          put = true;
        };
        const along = by === undefined ? undefined : { step, by, recorded };
        answers = await sendRequests(driver, requestsOf({ ...listed, jobs: toSend }), along);
        return put;
      }));
    const ids = new Map(toSend.map((one, at) => [one, answers[at]?.id]));
    listed = recorded ? next : sent((one) => ids.get(one) ?? one.id);
    if (!recorded) await draft.keep(listed);
  }
  const ids = idsOf(listed);
  const { missing } = await tally(ids);
  return sentOf(ids, missing, seams.now());
}

const standing = (tally: JobTally, sent: Sent, behind: ReadonlySet<string>): JobBatchResult => {
  const toCome = tally.missing.filter((id) => behind.has(id)).length;
  return {
    total: sent.total,
    completed: tally.done,
    failed: tally.failed,
    cancelled: tally.cancelled,
    unfinished: tally.live + toCome,
    gone: tally.missing.length - toCome,
    failures: tally.endings,
  };
};

/**
 * Send one `child` job per input, park this run until they have all ended, and answer how. Call it in
 * a job's body, as a step is called: `name` is unique in the run and stable across deploys.
 *
 * ```ts
 * const sent = await jobBatch('invoices', sendInvoice, () => openInvoices(input.month));
 * if (sent.failed > 0) await step.run('tell', () => tellAccounting(sent));
 * ```
 *
 * `inputs` as a function is called once: the list is on record before the first job is sent, and a
 * crash goes on with that list. At most `MAX_ENQUEUE_BATCH`. A cancel or a failure of this run leaves
 * its children running. `x jobs retry <id> --from-step <name>:enqueue` lists and sends anew;
 * `--from-step <name>` waits again for the jobs it had sent.
 */
export async function jobBatch<I>(
  name: string,
  child: JobHandle<I>,
  inputs: readonly I[] | (() => Promise<readonly I[]> | readonly I[]),
  options: JobBatchOptions = {},
): Promise<JobBatchResult> {
  const seams = jobRunSeams<BatchSeams>();
  const step = currentStep();
  if (seams === undefined || step !== undefined) {
    throw new JobBatchMisplacedError({
      ...{ batch: name, child: child.name },
      ...(step === undefined ? {} : { step }),
    });
  }
  const { driver } = seams;
  // Before anything is sent: a batch nobody can ask after is a fan-out with no end.
  if (driver.tally === undefined) throw JobIntrospectionUnsupportedError.tally(driver.name);
  const tally: TallyOf = driver.tally.bind(driver);
  const timeoutMs =
    options.timeout === undefined
      ? Number.POSITIVE_INFINITY
      : finiteDurationMs(options.timeout, `jobBatch('${name}')`, 'timeout');

  // Before anything is sent: met later on, a name another step has left the jobs at work and the run dead.
  for (const step of [`${name}:enqueue`, name]) seams.claim(step);

  const sent = await seams.draft(`${name}:enqueue`, (draft: Draft<Listed>) =>
    send(seams, tally, name, child, inputs, draft),
  );
  const ids = unpack(sent.ids);
  const awaited = markedOf(ids, sent.toCome);
  const stillBehind = async (unseen: readonly string[], at: number) => {
    if (driver.behind !== undefined) return new Set(await driver.behind(child.name, unseen));
    return new Set(at - sent.at < TO_COME_MS ? unseen : []);
  };
  const look = async (at: number): Promise<JobBatchResult> => {
    const seen = await tally(ids);
    // Once all of them have a row there is nothing left to come, and that is most looks by far.
    const unseen = seen.missing.filter((id) => awaited.has(id));
    if (unseen.length === 0) return standing(seen, sent, new Set());
    // Asked again behind it: one that starts in between has a row by the time its row is asked for.
    const behind = await stillBehind(unseen, at);
    return standing(await tally(ids), sent, behind);
  };
  // Declared for the waits of the job, it may be longer than a batch goes without a look.
  const lookMaxMs = Math.min(
    finiteOption('jobBatch', 'eventPollMs', seams.lookMaxMs ?? BATCH_LOOK_MAX_MS),
    BATCH_LOOK_MAX_MS,
  );

  return seams.poll(name, async (at) => {
    const now = await look(at);
    const age = Math.max(0, at - sent.at);
    if (now.unfinished === 0 || age >= timeoutMs) return { answer: now };
    const next = Math.min(Math.max(LOOK_MIN_MS, age / 10), lookMaxMs, timeoutMs - age);
    return { againAt: at + Math.ceil(next) };
  });
}
