// What `jobBatch()` refuses. `X_JOB_DECLARATION_INVALID` and no code of its own: each is a job written
// wrong, terminal, and repaired by an edit of its body.

import { UltimateError } from '@ultimat3/core';

const EXAMPLE = "job({ …, run: async () => { await jobBatch('send', sendInvoice, inputs) } })";

/** Called where no run can park for it: outside a job, or inside a step of one. */
export class JobBatchMisplacedError extends UltimateError {
  constructor(input: { batch: string; child: string; step?: string }) {
    const inside = input.step !== undefined;
    super({
      code: 'X_JOB_DECLARATION_INVALID',
      cause: inside
        ? `jobBatch('${input.batch}') was called inside step "${input.step}", and a step cannot park the run it belongs to`
        : `jobBatch('${input.batch}') was called outside a job's run(), so there is no run to park while its jobs work`,
      fix: inside
        ? `await jobBatch('${input.batch}', ${input.child}, inputs)   // on a line of the body's own, beside step.run('${input.step}', …) and not in it`
        : `${EXAMPLE}   // or ${input.child}.enqueueMany(inputs) when nothing waits for them`,
      meta: { batch: input.batch, child: input.child },
    });
  }
}

/** Its inputs, kept on the run's record until all are sent, are past what that record may hold. */
export class JobBatchTooLargeError extends UltimateError {
  constructor(input: { job: string; batch: string; child: string; bytes: number; max: number }) {
    super({
      code: 'X_JOB_DECLARATION_INVALID',
      cause: `the inputs of jobBatch('${input.batch}') in job "${input.job}" are ${String(input.bytes)} bytes of JSON, and the run keeps them on record until every job is sent: ${String(input.max)} at most. None was sent`,
      fix: `await jobBatch('${input.batch}', ${input.child}, rows.map(({ id }) => ({ id })))   // send the id and let ${input.child} read the row`,
      meta: { ...input },
    });
  }
}

/** One of its jobs is the run that waits for them: enqueued under that run's own key. */
export class JobBatchOfItselfError extends UltimateError {
  constructor(input: { job: string; batch: string; jobId: string }) {
    super({
      code: 'X_JOB_DECLARATION_INVALID',
      cause: `jobBatch('${input.batch}') of job "${input.job}" sends the very run that waits for it (${input.jobId}): an input of the batch has that run's idempotency key, so it would wait for itself for good`,
      fix: `idempotencyKey: (input) => \`${input.job}:\${input.part}\`   // a key of its own for each input the batch sends`,
      meta: { job: input.job, batch: input.batch, jobId: input.jobId },
    });
  }
}
