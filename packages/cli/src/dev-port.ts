// Which port `x dev` binds: `--port`, else `PORT` from the environment, else 3000. The flag used to
// declare `default: '3000'`, and a default is indistinguishable from a caller's value — so the
// scaffold's own `.env.development` `PORT=` was read by nothing and every app booted on 3000.

import { isPortBound, portInUse } from './dev-lock';
import { PORT_RANGE, readIntFlag } from './flag-number';
import type { ParsedArgs } from './parse';
import { portFromEnv } from './serve-env';

export const DEFAULT_DEV_PORT = 3000;

/** The `metricsPortFor` shape: an explicit value, then the env, then the constant. */
export const devPortFor = (
  args: ParsedArgs,
  env: Readonly<Record<string, string | undefined>>,
): number =>
  readIntFlag(args, {
    name: 'port',
    command: 'dev',
    ...PORT_RANGE,
    example: `x dev --port ${DEFAULT_DEV_PORT}`,
  }) ?? portFromEnv(env);

/** Set on the child a restart boots: the port the child before it served on. */
export const DEV_PORT_ENV = 'ULTIMATE_DEV_PORT';

/**
 * The port a restarted child takes over, or `undefined` for a first one. Never another than the one
 * `asked` for: only 0 asks for any, and a variable inherited from elsewhere must not move `--port`.
 */
export function keptDevPort(
  asked: number,
  env: Readonly<Record<string, string | undefined>>,
): number | undefined {
  const said = Number(env[DEV_PORT_ENV]);
  if (!Number.isInteger(said) || said <= 0) return undefined;
  return asked === 0 || asked === said ? said : undefined;
}

/**
 * How long a restart waits for its port to come back. It is free while the next child boots, and
 * one the kernel once handed out for `--port 0` is one it may lend to any outgoing connection.
 */
export const KEPT_PORT_WAIT_MS = 10_000;
const KEPT_PORT_POLL_MS = 100;

/**
 * Answers `port` once it can be bound: asked right before the bind, never at the start of a boot
 * that takes seconds (#1893). Still held after `waitMs` it is `X_PORT_IN_USE`, naming the holder,
 * where `Bun.serve`'s own throw reached the terminal as `X_CLI_UNEXPECTED`.
 */
export async function claimDevPort(
  port: number,
  hostname: string,
  waitMs: number,
  bound: (port: number, hostname: string) => boolean = isPortBound,
): Promise<number> {
  for (let waited = 0; bound(port, hostname); waited += KEPT_PORT_POLL_MS) {
    if (waited >= waitMs) throw await portInUse({ port, hostname, portBound: bound });
    await Bun.sleep(KEPT_PORT_POLL_MS);
  }
  return port;
}
