// `portFree` against real listeners: whoever has the port on ONE address of `localhost` has it, for
// the two commands that ask — `x doctor`, and the sync role naming why its bind failed.

import { describe, expect, test } from 'bun:test';
import { portFree } from './port-probe';
import { syncBindRefusal } from './role-sync';

/** Every address a stranger, or another `x dev`, may be listening on. */
const HOLDERS = ['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'] as const;

describe('portFree', () => {
  test.each(HOLDERS)('a port somebody has on %s is not free', async (hostname) => {
    const holder = Bun.serve({ hostname, port: 0, fetch: () => new Response() });
    try {
      expect(await portFree(holder.port ?? 0)).toBe(false);
    } finally {
      await holder.stop(true);
    }
  });

  test('0 is the kernel`s to pick, never a port in use', async () => {
    expect(await portFree(0)).toBe(true);
  });

  test('the sync role`s taken port is named wherever its holder listens', async () => {
    const holder = Bun.serve({ hostname: '::1', port: 0, fetch: () => new Response() });
    try {
      const port = holder.port ?? 0;
      expect(await syncBindRefusal(port - 1, port)).toBeUltimateError('X_PORT_IN_USE');
    } finally {
      await holder.stop(true);
    }
  });
});
