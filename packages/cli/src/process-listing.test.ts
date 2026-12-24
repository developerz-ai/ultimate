// The process table a killer reads: only where `/proc` numbers processes the way `kill` does.

import { expect, test } from 'bun:test';
import { procfsProcesses } from './process-listing';

const HAS_PROCFS = await Bun.file('/proc/self/environ').exists();

test.skipIf(!HAS_PROCFS)('this process is in the listing, under the pid it has', async () => {
  const listed = await procfsProcesses('NO_SUCH_MARKER=');
  expect(listed?.some((one) => one.pid === process.pid)).toBe(true);
});

// `unshare --pid` without a /proc of its own: a gate there killed two processes that were not its.
test.skipIf(!HAS_PROCFS)(
  'a /proc of another pid namespace lists nobody, and is an answer',
  async () => {
    expect(await procfsProcesses('NO_SUCH_MARKER=', async () => process.pid + 1)).toEqual([]);
  },
);
