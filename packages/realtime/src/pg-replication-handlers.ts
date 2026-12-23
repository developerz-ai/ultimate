// Single responsibility: what a caller hands one run of the replication stream — where to resume,
// and who is told of each change, each confirm, and each way the run stops being continuous.

import type { ChangeEvent } from './changefeed';

export interface ReplicationStreamHandlers {
  readonly from?: string | undefined;
  onChange(event: ChangeEvent): void | Promise<void>;
  /** Called once when the pump dies on its own; never for a `stop()`. */
  readonly onEnd?: ((reason: string) => void) | undefined;
  /** The stream is continuous no more — its slot was recreated under `from` — so re-read all. */
  readonly onResync?: ((reason: string) => void) | undefined;
  /** Where the stream resumed — every change above it is delivered (`DialedStream.resumed`). */
  readonly onResume?: ((at: string) => void) | undefined;
  /** Each status interval, as the slot is confirmed (`ChangeFeedStartOptions.onConfirm`). */
  readonly onConfirm?: (() => void) | undefined;
}
