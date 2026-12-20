// A hop's `x verify` that never left the machine queue: told apart from output that is unreadable,
// so an agent waits for the queue instead of hunting a parse bug (#1768). And the queue's own
// lines, relayed to the hop's stderr as they arrive: the child's stderr is otherwise captured whole.

import type { CliErrorCode } from './error-codes';
import type { ExecResult, OutputStream } from './exec';
import { LOCAL_CLI_BIN } from './local-cli';
import { quoteArg } from './shell-quote';
import type { GateFinding } from './upgrade-gate';

/** Registered in `error-codes.ts`; checked against it, so a rename there is a type error here. */
export const GATE_QUEUED_CODE = 'X_UPGRADE_GATE_QUEUED' satisfies CliErrorCode;

/** `heavy-ledger.ts`'s waiter line, any of its three forms (`cli.heavy.waiting*`). */
const WAIT_LINE = /^heavy: .+ waits for /;

/** A finished step under `--json` (`verify-progress.ts`'s `stepLine`). */
const STEP_LINE = /^\{"step":/;

/** `heavy-errors.ts`'s `HeavyWaitExpiredError`: the queue gave up on it. */
const WAIT_EXPIRED = 'X_HEAVY_WAIT_EXPIRED';

/** 128 + a signal: the process was killed, not answered. */
const KILLED_FROM = 128;

const lines = (text: string): readonly string[] => text.split('\n').map((line) => line.trim());

/**
 * The queued outcome, for a gate with no JSON document: its last word was a queue wait and it was
 * killed (or the wait expired). Undefined otherwise — `X_UPGRADE_GATE_UNREADABLE` stays the answer
 * for output that is really unreadable.
 */
export function queuedGate(result: ExecResult): GateFinding | undefined {
  const said = lines(result.stderr);
  const at = said.findLastIndex((line) => WAIT_LINE.test(line));
  const last = said[at];
  if (last === undefined) return undefined;
  // A step that finished after the last wait means the gate was admitted: killed later, not queued.
  if (said.slice(at + 1).some((line) => STEP_LINE.test(line))) return undefined;
  const expired = `${result.stdout}\n${result.stderr}`.includes(WAIT_EXPIRED);
  if (result.code < KILLED_FROM && !expired) return undefined;
  const finished = said.filter((line) => STEP_LINE.test(line)).length;
  return {
    code: GATE_QUEUED_CODE,
    cause: `${result.command.slice(2).join(' ')} exited ${String(result.code)} while it waited in the machine queue (${expired ? 'its wait expired' : 'killed before it was admitted'}), so the gate gave no verdict: ${String(finished)} step(s) had finished; its last queue line: ${last}`,
    // The gate as it was asked, `--only` included: never `x upgrade`, which may take the next hop.
    fix: `x heavy status --json   # what holds the queue; once it drains, re-run this gate as it was: bun ${LOCAL_CLI_BIN.replaceAll('\\', '/')} ${quoteArg(result.command.slice(2))}`,
  };
}

/**
 * An `onOutput` observer that hands each whole queue line on the child's stderr to `say`: a hop
 * whose gate is queued says so while it waits, instead of minutes of silence.
 */
export function heavyRelay(
  say: (line: string) => void,
): (stream: OutputStream, text: string) => void {
  let partial = '';
  return (stream, text) => {
    if (stream !== 'stderr') return;
    const parts = `${partial}${text}`.split('\n');
    partial = parts.pop() ?? '';
    for (const line of parts) if (WAIT_LINE.test(line.trim())) say(line.trim());
  };
}
