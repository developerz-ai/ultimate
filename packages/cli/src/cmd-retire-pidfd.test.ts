// The kernel handle `x retire` signals through, on real children: a signal reaches the process it
// was opened on, and once that process is gone the handle says so rather than reach whatever
// process takes the number next.

import { describe, expect, test } from 'bun:test';
import { pinProcess } from './cmd-retire-pidfd';

const pidfd = test.skipIf(process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch));

describe('unit · x retire’s process handle', () => {
  pidfd('a signal through the handle reaches the process it was opened on', async () => {
    const child = Bun.spawn(['sleep', '30']);
    const pinned = await pinProcess(child.pid);
    expect(pinned).toBeDefined();
    try {
      expect(pinned?.send(0)).toBe('sent');
      expect(pinned?.send(15)).toBe('sent');
      await child.exited;
      expect(child.signalCode).toBe('SIGTERM');
    } finally {
      pinned?.close();
    }
  });

  pidfd('once its process has exited and been reaped, the handle answers gone', async () => {
    const child = Bun.spawn(['sleep', '30']);
    const pinned = await pinProcess(child.pid);
    try {
      child.kill('SIGKILL');
      await child.exited;
      // The number is free now; the handle still names the process that held it, never the next.
      expect(pinned?.send(0)).toBe('gone');
    } finally {
      pinned?.close();
    }
  });

  pidfd('no process holds the pid: no handle', async () => {
    const child = Bun.spawn(['true']);
    await child.exited;
    expect(await pinProcess(child.pid)).toBeUndefined();
  });

  test.skipIf(process.platform === 'linux')('another OS gives no handle', async () => {
    expect(await pinProcess(process.pid)).toBeUndefined();
  });
});
