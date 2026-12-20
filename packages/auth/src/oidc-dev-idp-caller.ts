// Whether the development issuer's authorize leg may answer this request: it consents for WHOEVER
// asks, so only this machine may (#1783). Under `x dev --host` a LAN device signed in as any member.
// The address comes from the mount (`handle(request, { ip })`): this package cannot read a socket.

import { peerAddressClass, renderFixShellArg } from '@ultimat3/core';
import { AuthError } from './errors';
import type { AuthRouteCaller } from './oauth-route';

/**
 * The headers a relay writes and a browser never sends: any one means "not direct". The same three
 * `@ultimat3/http`'s `RELAY_HEADERS` names — that package is this tier, so it cannot be imported.
 */
const RELAY_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip'] as const;

const isLoopbackName = (hostname: string): boolean => {
  const name = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    name === 'localhost' || name.endsWith('.localhost') || peerAddressClass(name) === 'loopback'
  );
};

/**
 * Why `request` is not this machine's, or undefined when it is: a relay header, a caller address
 * that is not loopback (`ip: null` is this process calling itself), or a Host that is neither
 * loopback nor the configured origin's — a DNS-rebound name. A mount that passes no caller still
 * has the Host and relay checks; the address check needs the caller.
 */
function notThisMachine(
  request: Request,
  origin: URL,
  caller: AuthRouteCaller | undefined,
): string | undefined {
  const relay = RELAY_HEADERS.find((name) => request.headers.has(name));
  if (relay !== undefined) return `it carries a ${relay} header, so a relay speaks for its caller`;
  if (caller !== undefined && caller.ip !== null && peerAddressClass(caller.ip) !== 'loopback') {
    return 'its caller is not a loopback address';
  }
  const host = request.headers.get('host') ?? new URL(request.url).host;
  const hostname = URL.parse(`http://${host}`)?.hostname ?? '';
  if (isLoopbackName(hostname) || hostname === origin.hostname) return undefined;
  return 'its Host is neither loopback nor the origin the issuer was built with';
}

/** The refusal the authorize leg answers with, or undefined to go on and consent. */
export function devIdpCallerRefusal(
  request: Request,
  origin: string,
  caller: AuthRouteCaller | undefined,
): Response | undefined {
  const reason = notThisMachine(request, new URL(origin), caller);
  if (reason === undefined) return undefined;
  const error = new AuthError({
    code: 'X_FORBIDDEN',
    cause: `the development issuer signs anyone in without a password, so it answers only a request to and from this machine, and this one is not: ${reason}`,
    fix: `curl -sS -o /dev/null -w "%{http_code}" ${renderFixShellArg(`${origin}/`, '<origin>/')}   # sign in from the machine the app runs on, at the origin the issuer was built with; a device on the network signs in against a real issuer, not oidcDevIdp()`,
  });
  return Response.json(error.toJSON(), {
    status: 403,
    headers: { 'cache-control': 'no-store' },
  });
}
