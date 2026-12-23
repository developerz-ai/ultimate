// Everything a simulated run did, in the order it LANDED at the store: what the invariants judge and
// what two drivers are compared by. Ids are minted per run, so each is named by when it was first
// seen (`row1`, `run3`) and the same program reads the same on every driver.

import type { JobState } from './driver';
import type { SimFault } from './sim-program-fixture';

interface Row {
  readonly id: string;
}

export type SimEvent =
  | (Row & {
      readonly is: 'enqueued';
      readonly job: number;
      readonly key: string;
      /** Which enqueue this is, 1 for the first: the version its input carries. */
      readonly v: number;
      readonly runId: string;
      readonly deduped: boolean;
      readonly replace: boolean;
      readonly runAt: number;
      readonly expiresAt: number | undefined;
    })
  /** An enqueue staged in a transaction, and how that transaction ended. */
  | (Row & { readonly is: 'staged'; readonly v: number; readonly committed: boolean })
  | (Row & {
      readonly is: 'claimed';
      readonly worker: string;
      readonly runId: string;
      readonly claim: number;
      readonly attempt: number;
      readonly v: number;
      /** When this claim's lease lapses, unless it is renewed. */
      readonly until: number;
    })
  /** A renewal that landed. */
  | (Row & { readonly is: 'renewed'; readonly claim: number; readonly until: number })
  /** Ended by a claim, never handed out: expired, or its lease lapsed on the last attempt. */
  | (Row & {
      readonly is: 'buried';
      readonly runId: string;
      readonly state: JobState;
      readonly error: string | undefined;
      readonly v: number;
    })
  | (Row & {
      readonly is: 'settled';
      readonly worker: string;
      readonly claim: number;
      /** `false`: the fence refused it, the row belongs to another claim or has ended. */
      readonly landed: boolean;
      readonly state: JobState;
      readonly error: string | undefined;
    })
  | (Row & { readonly is: 'cancelled'; readonly state: JobState | undefined })
  /** `x jobs retry` took an ended row back: attempts over, the same run, no expiry. */
  | (Row & { readonly is: 'retried' })
  | {
      readonly is: 'step';
      readonly runId: string;
      readonly claim: number | undefined;
      readonly name: string;
      readonly status: string;
      readonly landed: boolean;
    }
  | {
      readonly is: 'slot';
      readonly did: 'acquired' | 'renewed' | 'released';
      readonly key: string;
      readonly slot: number;
      readonly holder: string;
      /** The run it is held for: `worker:row` under a job's cap, the run under a limiter. */
      readonly who: string;
      readonly until: number;
    }
  | (Row & {
      readonly is: 'entered';
      readonly body: number;
      readonly worker: string;
      readonly runId: string;
      readonly claim: number;
      readonly attempt: number;
      readonly job: number;
      readonly key: string;
      readonly v: number;
    })
  | { readonly is: 'aborted' | 'left'; readonly body: number }
  /** A step's body, or its compensator's, was called: the side effect. */
  | {
      readonly is: 'performed' | 'undone';
      readonly body: number;
      readonly runId: string;
      readonly claim: number;
      readonly step: string;
      readonly ok: boolean;
      /** The body's signal had already aborted when it was called. */
      readonly late: boolean;
    }
  /** A cancel cut between two of its statements: nobody was answered, and it may be half done. */
  | (Row & { readonly is: 'cut' })
  /** A step's body gave its answer: the effect is real, whatever becomes of its record. */
  | {
      readonly is: 'returned';
      readonly runId: string;
      readonly claim: number;
      readonly step: string;
    }
  | { readonly is: 'replayed'; readonly body: number; readonly step: string; readonly v: number }
  | (Row & { readonly is: 'told'; readonly outcome: string; readonly redriven: boolean })
  | { readonly is: 'died'; readonly worker: string }
  | { readonly is: 'fault'; readonly fault: SimFault; readonly on: string };

export type SimRecorded = SimEvent & { readonly at: number };

/** One event kind's shape, by its `is`. */
export type SimEventOf<K extends SimEvent['is']> = Extract<SimRecorded, { readonly is: K }>;

export interface SimEnding {
  readonly id: string;
  /** `undefined`: the store answers no row under this id. */
  readonly state: JobState | undefined;
  readonly attempt: number | undefined;
}

export interface SimHistory {
  readonly events: readonly SimRecorded[];
  /** Every call as it landed, with its answer, ids named: equal on every driver, or a finding. */
  readonly trace: readonly string[];
  readonly endings: readonly SimEnding[];
  /** Why the run was cut short: it never went quiet. `undefined` when it did. */
  readonly stuck: string | undefined;
  /** A failure no fault explains, raised by the code under test. */
  readonly unexpected: readonly string[];
  /** Committed outbox rows nothing had published when the run went quiet. */
  readonly unpublished: number;
}

export interface SimNames {
  row(id: string): string;
  run(id: string): string;
}

export function simNames(): SimNames {
  const named = (prefix: string) => {
    const seen = new Map<string, string>();
    return (id: string): string => {
      const known = seen.get(id) ?? `${prefix}${seen.size + 1}`;
      seen.set(id, known);
      return known;
    };
  };
  return { row: named('row'), run: named('run') };
}
