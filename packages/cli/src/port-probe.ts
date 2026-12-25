// Can this process bind that port? One implementation, because two commands ask it and they must
// not disagree: `x doctor` reports it as a finding, and `startSync` asks it after a bind failure to
// name the real cause instead of rendering a caught `Error` into a refusal.

import { stringField } from '@ultimat3/core';

/**
 * Whether somebody has `port` on that one address (`dev-loopback.ts` asks it of both of `localhost`'s).
 * Only a taken port counts: a machine without IPv6 refuses `::1` too, and nobody holds it there.
 */
export const takenOn = (hostname: string, port: number): boolean => {
  try {
    Bun.serve({ hostname, port, fetch: () => new Response('') }).stop(true);
    return false;
  } catch (error) {
    return stringField(error, 'code') === 'EADDRINUSE';
  }
};

/**
 * Binds and immediately releases. `Bun.serve({ port: 0 })` ALWAYS succeeds — the kernel picks —
 * so 0 is answered `true` without opening anything: a probe that cannot fail is worse than none,
 * and `x dev --port 0` genuinely has no port to be in use.
 */
export async function portFree(port: number): Promise<boolean> {
  if (port === 0) return true;
  // By name: a bind with no hostname is IPv4 alone, and `x dev` listens on `localhost`, which is
  // `::1` on many machines — another one's port was "free".
  if (takenOn('::1', port)) return false;
  try {
    const server = Bun.serve({ port, fetch: () => new Response('') });
    await server.stop(true);
    return true;
  } catch {
    // Deliberately swallowed and never rendered: the caught value is `Bun.serve`'s own
    // `Failed to start server. Is port N in use?`, and interpolating it into a `cause:` is exactly
    // what `scripts/catch-render.ts` refuses. The ANSWER is the boolean; the caller owns the words.
    return false;
  }
}
