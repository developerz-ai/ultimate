// The argument list a launched browser gets: the caller's own, then the exit, or the host list when
// there is none. The exit is the session's — the driver's `proxy` or the run's `egress` — so it is
// appended LAST and a caller switch that would decide the route instead is refused, never ranked.

import type { HostRule } from '@ultimat3/core';
import { launchArgsInvalid } from './error-throws-session';
import { HOST_MAP_SWITCHES, hostResolverRules } from './host-resolver-rules';

/**
 * Every switch Chrome reads a proxy decision from. Matched on the switch NAME, case-folded and
 * with either prefix POSIX Chrome accepts (`--` and `-`), so a value that merely mentions a proxy
 * (`--user-agent=proxy-server-test`) is not refused.
 */
const ROUTE_SWITCHES = new Set([
  'proxy-server',
  'proxy-bypass-list',
  'proxy-pac-url',
  'proxy-auto-detect',
  'no-proxy-server',
]);

/** Removes Chrome's implicit loopback bypass, so loopback goes through the exit like any host. */
const PROXY_LOOPBACK_TOO = '--proxy-bypass-list=<-loopback>';

const switchName = (arg: string): string | undefined => {
  const match = /^--?([^=]+)/.exec(arg);
  return match?.[1]?.toLowerCase();
};

/**
 * Refused with `X_SCRAPE_LAUNCH_ARGS_INVALID` before anything starts: a browser launched on a
 * second route is a session that reports one exit and leaves the worker by another.
 */
export function launchArgs(
  callerArgs: unknown,
  proxyArg: string | undefined,
  allowHosts: readonly HostRule[],
): string[] {
  if (callerArgs !== undefined) {
    if (!Array.isArray(callerArgs) || !callerArgs.every((arg) => typeof arg === 'string')) {
      throw launchArgsInvalid('is not an array of strings', false);
    }
    for (const arg of callerArgs as readonly string[]) {
      const name = switchName(arg);
      if (name !== undefined && ROUTE_SWITCHES.has(name)) {
        throw launchArgsInvalid(
          `sets --${name}, which decides the route this session leaves by`,
          true,
        );
      }
    }
  }
  const args = [...((callerArgs as readonly string[] | undefined) ?? [])];
  // `<-loopback>` beside every exit: Chrome ≥ 72 sends localhost, `*.localhost` and loopback
  // literals around `--proxy-server` by default, so a page reached the worker's own loopback
  // services DIRECT while the session reported an exit — and the browser leg's DNS screen stands
  // down for a proxied session. Subtracting the implicit rule sends them through the exit too.
  if (proxyArg !== undefined) {
    args.push(`--proxy-server=${proxyArg}`, PROXY_LOOPBACK_TOO);
    // The exit resolves the names, and its own has to resolve here: no resolver rules.
    return args;
  }
  const mapped = args.some((arg) => HOST_MAP_SWITCHES.has(switchName(arg) ?? ''));
  const rules = mapped ? '' : hostResolverRules(allowHosts);
  if (rules !== '') args.push(`--host-resolver-rules=${rules}`);
  return args;
}
