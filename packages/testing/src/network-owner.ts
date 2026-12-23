// Who opened the sealed network, and the warning when somebody else walks through: a mock, an
// allowed host or a logged call that an earlier test left. The process has one gate, so each used to
// answer for every later test on the worker, and a file missing its own mock was green beside a
// neighbour that had one. A warning in 33.x; refused on the next major.

// why: Bun ships no path API; the place is told relative to the run's own directory.
import { relative } from 'node:path';
import { currentOwner, leftBy, type TestOwner } from './test-owner';
import { warnTest } from './test-warning';

interface Made {
  readonly owner: TestOwner;
  /** Held unread: a stack is rendered only for a warning. */
  readonly at: Error;
}

const FRAME = /\(?(?:file:\/\/)?(\/[^()]+?):(\d+):\d+\)?$/;

/** The line of the caller's own file: past this package, whose frames only say how it got here. */
function placeOf(at: Error): string {
  for (const line of (at.stack ?? '').split('\n')) {
    const [, path, row] = FRAME.exec(line.trim()) ?? [];
    if (path === undefined || row === undefined) continue;
    if (path.startsWith(import.meta.dir) && !/\.test\.tsx?$/.test(path)) continue;
    return `${relative(process.cwd(), path)}:${row}`;
  }
  return 'a line its stack does not name';
}

export const madeHere = (): Made => ({ owner: currentOwner(), at: new Error('made here') });

/** Who a host opened twice belongs to: a test asking again never narrows what its file opened. */
export const widerOf = (before: Made | undefined): Made =>
  before !== undefined && before.owner.span === undefined && leftBy(before.owner) === undefined
    ? before
    : madeHere();

/** `call` was answered by the mock registered as `match`. */
export function warnForeignMock(made: Made | undefined, match: string, call: string): void {
  const left = leftBy(made?.owner);
  if (left === undefined || made === undefined) return;
  warnTest({
    cause: `${call} was answered by a mock an earlier ${left} left, made at ${placeOf(made.at)}; run alone, this call is X_TEST_NETWORK_SEALED`,
    fix: `mockFetch(${match}, …) in the test that makes the call, or in its file's beforeEach; from the next major a mock ends with its test`,
  });
}

/** A dial to `host` left the seal on somebody else's `allowHost`. */
export function warnForeignHost(made: Made | undefined, host: string): void {
  const left = leftBy(made?.owner);
  if (left === undefined || made === undefined) return;
  warnTest({
    cause: `${host} is open because an earlier ${left} called allowHost at ${placeOf(made.at)}, so this test left the sealed network`,
    fix: `allowHost('${host}') in the test that needs the real host; from the next major it ends with its test`,
  });
}

/** `count` of the calls just read were an earlier FILE's; an earlier test's are the file's own story. */
export function warnForeignLog(owners: readonly (TestOwner | undefined)[]): void {
  const count = owners.filter((owner) => leftBy(owner) === 'test file').length;
  if (count === 0) return;
  warnTest({
    cause: `requestLog() answered ${String(count)} call(s) an earlier test file made, so an assertion on it can pass on requests this file never sent`,
    fix: 'resetNetwork() in a beforeEach',
  });
}

export type { Made };
